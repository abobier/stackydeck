use crate::state::AppState;
use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use bollard::container::{
    Config as ContainerConfig, CreateContainerOptions, RemoveContainerOptions,
};
use bollard::image::CreateImageOptions;
use bollard::models::HostConfig;
use chrono::Utc;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

const CACHE_TTL_SECS: i64 = 60; // 60s cache (matches GitHub max-age=60; auto checks use ETag / 304)
const ERROR_CACHE_TTL_SECS: i64 = 60; // 60s cooldown on errors
const UPDATER_CONTAINER_NAME: &str = "stackydeck-updater";
const DEFAULT_IMAGE: &str = "ghcr.io/abobier/stackydeck:latest";
const DEFAULT_WORK_DIR: &str = "/opt/stackydeck";
const DEFAULT_PROJECT: &str = "stackydeck";
const DEFAULT_SERVICE: &str = "stackydeck";

static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static CHECK_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

fn shared_http_client() -> Result<&'static reqwest::Client, String> {
    match HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .pool_max_idle_per_host(0) // Release idle TLS/socket buffers immediately
            .user_agent("stackydeck")
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))
    }) {
        Ok(c) => Ok(c),
        Err(e) => Err(e.clone()),
    }
}

fn no_store_json(info: UpdateInfo) -> Response {
    (
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(info),
    )
        .into_response()
}

fn is_cache_fresh(info: &UpdateInfo, now: i64) -> bool {
    let ttl = if info.error.is_some() {
        ERROR_CACHE_TTL_SECS
    } else {
        CACHE_TTL_SECS
    };
    now.saturating_sub(info.checked_at) < ttl
}

struct UpdateGuard {
    disarm: bool,
}

impl Drop for UpdateGuard {
    fn drop(&mut self) {
        if !self.disarm {
            UPDATE_IN_PROGRESS.store(false, Ordering::SeqCst);
        }
    }
}

pub(crate) fn split_image_ref(image: &str) -> (&str, &str) {
    let trimmed = image.trim();
    let after_slash = match trimmed.rfind('/') {
        Some(idx) => idx + 1,
        None => 0,
    };
    if let Some(colon_rel) = trimmed[after_slash..].rfind(':') {
        let colon = after_slash + colon_rel;
        let repo = &trimmed[..colon];
        let tag = &trimmed[colon + 1..];
        if !tag.is_empty() {
            return (repo, tag);
        }
    }
    (trimmed, "latest")
}

fn is_pullable_registry_image(image: &str) -> bool {
    let trimmed = image.trim();
    !trimmed.is_empty()
        && trimmed.contains('/')
        && !trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn validate_updater_param(val: &str) -> bool {
    !val.is_empty() && !val.chars().any(|c| c.is_control())
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub release_url: Option<String>,
    pub release_name: Option<String>,
    pub published_at: Option<String>,
    pub checked_at: i64,
    pub error: Option<String>,
    #[serde(skip)]
    pub etag: Option<String>,
}

#[derive(Deserialize)]
pub struct UpdateQuery {
    pub force: Option<bool>,
}

#[derive(Deserialize)]
struct GitHubRelease {
    tag_name: String,
    html_url: String,
    name: Option<String>,
    published_at: Option<String>,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    draft: bool,
}

fn has_semver_prerelease_suffix(tag: &str) -> bool {
    tag.trim().contains('-')
}

fn release_to_update_info(
    current: &str,
    rel: GitHubRelease,
    now: i64,
    etag: Option<String>,
) -> UpdateInfo {
    if rel.prerelease || rel.draft || has_semver_prerelease_suffix(&rel.tag_name) {
        return UpdateInfo {
            current_version: current.to_string(),
            latest_version: None,
            update_available: false,
            release_url: None,
            release_name: None,
            published_at: None,
            checked_at: now,
            error: None,
            etag,
        };
    }

    let clean_latest = rel
        .tag_name
        .trim()
        .trim_start_matches(|c| c == 'v' || c == 'V')
        .to_string();
    let available = is_newer_version(current, &rel.tag_name);
    UpdateInfo {
        current_version: current.to_string(),
        latest_version: Some(clean_latest),
        update_available: available,
        release_url: Some(rel.html_url),
        release_name: rel.name,
        published_at: rel.published_at,
        checked_at: now,
        error: None,
        etag,
    }
}

fn parse_semver(v: &str) -> Option<(u64, u64, u64)> {
    let trimmed = v.trim().trim_start_matches(|c| c == 'v' || c == 'V');
    let core = trimmed.split(&['-', '+'][..]).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

pub async fn check_update(
    State(state): State<AppState>,
    Query(query): Query<UpdateQuery>,
) -> Response {
    let force = query.force.unwrap_or(false);
    let now = Utc::now().timestamp();

    // Fast path: return cached result with zero allocations/network I/O
    if !force {
        if let Some(cached) = state.update_cache.read().await.clone() {
            if is_cache_fresh(&cached, now) {
                return no_store_json(cached);
            }
        }
    }

    // Single-flight lock so concurrent Dashboard loads share a single GitHub request
    let _check_guard = CHECK_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;

    let now = Utc::now().timestamp();
    let previous = state.update_cache.read().await.clone();
    if !force {
        if let Some(cached) = previous.clone() {
            if is_cache_fresh(&cached, now) {
                return no_store_json(cached);
            }
        }
    }

    let current = state.config.app_version.clone();
    let repo = state.config.github_repo.clone();
    let url = format!("https://api.github.com/repos/{repo}/releases/latest");

    let client = match shared_http_client() {
        Ok(c) => c,
        Err(msg) => {
            tracing::warn!("Update check HTTP client init failed: {msg}");
            let err_info = UpdateInfo {
                current_version: current,
                latest_version: None,
                update_available: false,
                release_url: None,
                release_name: None,
                published_at: None,
                checked_at: now,
                error: Some(msg),
                etag: None,
            };
            *state.update_cache.write().await = Some(err_info.clone());
            return no_store_json(err_info);
        }
    };

    let mut req = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", format!("stackydeck/{current}"));
    // Bypass ETag on manual refresh (?force=true) so the user always gets a fresh live check
    if !force {
        if let Some(etag) = previous.as_ref().and_then(|p| p.etag.as_deref()) {
            req = req.header("If-None-Match", etag);
        }
    }

    let info = match req.send().await {
        Ok(resp) if resp.status() == reqwest::StatusCode::NOT_MODIFIED => {
            if let Some(mut prev) = previous {
                prev.current_version = current.clone();
                prev.update_available = prev
                    .latest_version
                    .as_deref()
                    .map(|l| is_newer_version(&current, l))
                    .unwrap_or(false);
                prev.checked_at = now;
                prev.error = None;
                prev
            } else {
                UpdateInfo {
                    current_version: current,
                    latest_version: None,
                    update_available: false,
                    release_url: None,
                    release_name: None,
                    published_at: None,
                    checked_at: now,
                    error: None,
                    etag: None,
                }
            }
        }
        Ok(resp) if resp.status() == reqwest::StatusCode::NOT_FOUND => {
            let etag = resp
                .headers()
                .get(reqwest::header::ETAG)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            UpdateInfo {
                current_version: current,
                latest_version: None,
                update_available: false,
                release_url: None,
                release_name: None,
                published_at: None,
                checked_at: now,
                error: None,
                etag,
            }
        }
        Ok(resp) if resp.status().is_success() => {
            let etag = resp
                .headers()
                .get(reqwest::header::ETAG)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            match resp.json::<GitHubRelease>().await {
                Ok(rel) => release_to_update_info(&current, rel, now, etag),
                Err(e) => {
                    tracing::warn!("Update check JSON parse failed: {e}");
                    UpdateInfo {
                        current_version: current,
                        latest_version: None,
                        update_available: false,
                        release_url: None,
                        release_name: None,
                        published_at: None,
                        checked_at: now,
                        error: Some(format!("Failed to parse GitHub release: {e}")),
                        etag: None,
                    }
                }
            }
        }
        Ok(resp) => {
            let status = resp.status();
            tracing::warn!("Update check GitHub API returned HTTP {status}");
            UpdateInfo {
                current_version: current,
                latest_version: None,
                update_available: false,
                release_url: None,
                release_name: None,
                published_at: None,
                checked_at: now,
                error: Some(format!("GitHub API returned HTTP {status}")),
                etag: None,
            }
        }
        Err(e) => {
            tracing::warn!("Update check request failed: {e}");
            UpdateInfo {
                current_version: current,
                latest_version: None,
                update_available: false,
                release_url: None,
                release_name: None,
                published_at: None,
                checked_at: now,
                error: Some(format!("Update check failed: {e}")),
                etag: None,
            }
        }
    };

    // Cache both successes and errors (60s cooldown) to avoid wasting CPU/RAM
    {
        let mut guard = state.update_cache.write().await;
        *guard = Some(info.clone());
    }

    no_store_json(info)
}

pub async fn apply_update(State(state): State<AppState>) -> Response {
    if UPDATE_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "An update is already in progress." })),
        )
            .into_response();
    }
    let mut guard = UpdateGuard { disarm: false };

    let Some(docker) = state.docker.as_ref() else {
        return (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": "Docker daemon unavailable." })),
        )
            .into_response();
    };

    let inspect = match docker.inspect_container("stackydeck", None).await {
        Ok(i) => i,
        Err(first_err) => match std::env::var("HOSTNAME") {
            Ok(host) if !host.trim().is_empty() => {
                match docker.inspect_container(host.trim(), None).await {
                    Ok(i) => i,
                    Err(e) => {
                        return (
                            StatusCode::BAD_GATEWAY,
                            Json(serde_json::json!({
                                "error": format!("Failed to inspect StackyDeck container: {e}")
                            })),
                        )
                            .into_response();
                    }
                }
            }
            _ => {
                return (
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({
                        "error": format!("Failed to inspect StackyDeck container: {first_err}")
                    })),
                )
                    .into_response();
            }
        },
    };

    let cfg = inspect.config.as_ref();
    let labels = cfg.and_then(|c| c.labels.as_ref());

    let work_dir = labels
        .and_then(|l| l.get("com.docker.compose.project.working_dir"))
        .map(String::as_str)
        .unwrap_or(DEFAULT_WORK_DIR)
        .to_string();
    let project = labels
        .and_then(|l| l.get("com.docker.compose.project"))
        .map(String::as_str)
        .unwrap_or(DEFAULT_PROJECT)
        .to_string();
    let service = labels
        .and_then(|l| l.get("com.docker.compose.service"))
        .map(String::as_str)
        .unwrap_or(DEFAULT_SERVICE)
        .to_string();
    let image = cfg
        .and_then(|c| c.image.as_deref())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(DEFAULT_IMAGE)
        .trim()
        .to_string();

    if !validate_updater_param(&work_dir)
        || !validate_updater_param(&project)
        || !validate_updater_param(&service)
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "Invalid Docker Compose metadata detected on StackyDeck container."
            })),
        )
            .into_response();
    }

    if !is_pullable_registry_image(&image) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!(
                    "Cannot auto-update local image '{image}'. Run ./install.sh --update on the VPS instead."
                )
            })),
        )
            .into_response();
    }

    let (repo, tag) = split_image_ref(&image);
    tracing::info!("Self-update: pulling image {repo}:{tag}...");
    let mut stream = docker.create_image(
        Some(CreateImageOptions {
            from_image: repo,
            tag,
            ..Default::default()
        }),
        None,
        None,
    );

    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(info) => {
                if let Some(err) = info.error {
                    tracing::error!("Self-update image pull error: {err}");
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(serde_json::json!({
                            "error": format!("Failed to pull {image}: {err}")
                        })),
                    )
                        .into_response();
                }
            }
            Err(e) => {
                tracing::error!("Self-update image pull failed: {e}");
                return (
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({
                        "error": format!("Failed to pull {image}: {e}")
                    })),
                )
                    .into_response();
            }
        }
    }

    // Clear cached release check so the new container starts fresh
    {
        let mut cache = state.update_cache.write().await;
        *cache = None;
    }

    // Remove any leftover updater container from a previous run
    let _ = docker
        .remove_container(
            UPDATER_CONTAINER_NAME,
            Some(RemoveContainerOptions {
                force: true,
                ..Default::default()
            }),
        )
        .await;

    let updater_cfg = ContainerConfig {
        image: Some(image.clone()),
        cmd: Some(vec![
            "/bin/sh".into(),
            "-c".into(),
            "sleep 2 && cd \"$WORK_DIR\" && /usr/local/bin/docker-compose -p \"$COMPOSE_PROJECT\" up -d --no-build --no-deps \"$COMPOSE_SERVICE\"".into(),
        ]),
        env: Some(vec![
            format!("WORK_DIR={work_dir}"),
            format!("COMPOSE_PROJECT={project}"),
            format!("COMPOSE_SERVICE={service}"),
        ]),
        host_config: Some(HostConfig {
            binds: Some(vec![
                "/var/run/docker.sock:/var/run/docker.sock".into(),
                format!("{work_dir}:{work_dir}"),
            ]),
            auto_remove: Some(true),
            ..Default::default()
        }),
        ..Default::default()
    };

    if let Err(e) = docker
        .create_container(
            Some(CreateContainerOptions {
                name: UPDATER_CONTAINER_NAME,
                platform: None,
            }),
            updater_cfg,
        )
        .await
    {
        tracing::error!("Self-update failed to create updater container: {e}");
        return (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "error": format!("Failed to create updater container: {e}")
            })),
        )
            .into_response();
    }

    if let Err(e) = docker
        .start_container::<String>(UPDATER_CONTAINER_NAME, None)
        .await
    {
        tracing::error!("Self-update failed to start updater container: {e}");
        let _ = docker
            .remove_container(
                UPDATER_CONTAINER_NAME,
                Some(RemoveContainerOptions {
                    force: true,
                    ..Default::default()
                }),
            )
            .await;
        return (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "error": format!("Failed to start updater container: {e}")
            })),
        )
            .into_response();
    }

    tracing::info!(
        "Self-update updater started for project={project} service={service} image={image}"
    );
    guard.disarm = true;

    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "restarting": true,
            "image": image,
        })),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_tags_correctly() {
        assert!(is_newer_version("0.1.0", "v0.1.1"));
        assert!(!is_newer_version("0.1.0", "v0.1.0"));
        assert!(is_newer_version("0.1.0", "v0.10.0"));
        assert!(!is_newer_version("1.0.0", "v0.9.9"));
        assert!(!is_newer_version("v0.2.0-rc1", "0.2.0"));
    }

    #[test]
    fn splits_image_references_safely() {
        assert_eq!(
            split_image_ref("ghcr.io/abobier/stackydeck:latest"),
            ("ghcr.io/abobier/stackydeck", "latest")
        );
        assert_eq!(
            split_image_ref("ghcr.io/abobier/stackydeck:0.2.0"),
            ("ghcr.io/abobier/stackydeck", "0.2.0")
        );
        assert_eq!(
            split_image_ref("ghcr.io/abobier/stackydeck"),
            ("ghcr.io/abobier/stackydeck", "latest")
        );
        assert_eq!(
            split_image_ref("localhost:5000/org/stackydeck:1.2"),
            ("localhost:5000/org/stackydeck", "1.2")
        );
        assert_eq!(
            split_image_ref("localhost:5000/org/stackydeck"),
            ("localhost:5000/org/stackydeck", "latest")
        );
    }

    #[test]
    fn validates_registry_images_and_params() {
        assert!(is_pullable_registry_image("ghcr.io/abobier/stackydeck:latest"));
        assert!(!is_pullable_registry_image("stackydeck:local"));
        assert!(!is_pullable_registry_image(""));
        assert!(!is_pullable_registry_image("ghcr.io/abobier/vps deck:latest"));

        assert!(validate_updater_param("/opt/stackydeck"));
        assert!(validate_updater_param("stackydeck"));
        assert!(!validate_updater_param(""));
        assert!(!validate_updater_param("/opt/stackydeck\nrm -rf /"));
    }

    #[test]
    fn enforces_success_and_error_cache_ttls() {
        let ok_info = UpdateInfo {
            current_version: "0.2.2".to_string(),
            latest_version: Some("0.2.3".to_string()),
            update_available: true,
            release_url: None,
            release_name: None,
            published_at: None,
            checked_at: 1_000,
            error: None,
            etag: Some("\"abc\"".to_string()),
        };
        assert!(is_cache_fresh(&ok_info, 1_000 + CACHE_TTL_SECS - 1));
        assert!(!is_cache_fresh(&ok_info, 1_000 + CACHE_TTL_SECS));

        let err_info = UpdateInfo {
            error: Some("timeout".to_string()),
            ..ok_info
        };
        assert!(is_cache_fresh(&err_info, 1_000 + ERROR_CACHE_TTL_SECS - 1));
        assert!(!is_cache_fresh(&err_info, 1_000 + ERROR_CACHE_TTL_SECS));
    }

    #[test]
    fn builds_shared_http_client() {
        assert!(shared_http_client().is_ok());
    }

    #[test]
    fn ignores_prerelease_and_draft_github_releases() {
        let pre = GitHubRelease {
            tag_name: "v0.7.1".to_string(),
            html_url: "https://github.com/abobier/stackydeck/releases/tag/v0.7.1".to_string(),
            name: Some("v0.7.1".to_string()),
            published_at: None,
            prerelease: true,
            draft: false,
        };
        let info_pre = release_to_update_info("0.6.1", pre, 1_000, None);
        assert!(!info_pre.update_available);
        assert_eq!(info_pre.latest_version, None);

        let draft = GitHubRelease {
            tag_name: "v0.7.0".to_string(),
            html_url: "https://github.com/abobier/stackydeck/releases/tag/v0.7.0".to_string(),
            name: Some("v0.7.0".to_string()),
            published_at: None,
            prerelease: false,
            draft: true,
        };
        let info_draft = release_to_update_info("0.6.1", draft, 1_000, None);
        assert!(!info_draft.update_available);
        assert_eq!(info_draft.latest_version, None);

        let rc = GitHubRelease {
            tag_name: "v0.7.0-rc1".to_string(),
            html_url: "https://github.com/abobier/stackydeck/releases/tag/v0.7.0-rc1".to_string(),
            name: Some("v0.7.0-rc1".to_string()),
            published_at: None,
            prerelease: false,
            draft: false,
        };
        let info_rc = release_to_update_info("0.6.1", rc, 1_000, None);
        assert!(!info_rc.update_available);
        assert_eq!(info_rc.latest_version, None);

        let stable = GitHubRelease {
            tag_name: "v0.7.0".to_string(),
            html_url: "https://github.com/abobier/stackydeck/releases/tag/v0.7.0".to_string(),
            name: Some("v0.7.0".to_string()),
            published_at: None,
            prerelease: false,
            draft: false,
        };
        let info_stable = release_to_update_info("0.6.1", stable, 1_000, None);
        assert!(info_stable.update_available);
        assert_eq!(info_stable.latest_version.as_deref(), Some("0.7.0"));
    }
}
