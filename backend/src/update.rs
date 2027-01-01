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
static ROLLBACK_CACHE: OnceLock<tokio::sync::RwLock<Option<(i64, Vec<RollbackCandidate>)>>> =
    OnceLock::new();
static HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
const ROLLBACK_CACHE_TTL_SECS: i64 = 300;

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

fn no_store_json<T: Serialize>(info: T) -> Response {
    (
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(info),
    )
        .into_response()
}

fn is_cache_fresh(info: &UpdateInfo, now: i64, include_prereleases: bool) -> bool {
    if info.include_prereleases != include_prereleases {
        return false;
    }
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
    pub current_is_prerelease: bool,
    pub latest_version: Option<String>,
    pub latest_is_prerelease: bool,
    pub include_prereleases: bool,
    pub update_available: bool,
    pub release_url: Option<String>,
    pub release_name: Option<String>,
    pub published_at: Option<String>,
    pub checked_at: i64,
    pub error: Option<String>,
    #[serde(skip)]
    pub etag: Option<String>,
}

fn empty_update_info(
    current: String,
    include_prereleases: bool,
    now: i64,
    error: Option<String>,
    etag: Option<String>,
) -> UpdateInfo {
    let current_is_prerelease = is_prerelease_version(&current);
    UpdateInfo {
        current_version: current,
        current_is_prerelease,
        latest_version: None,
        latest_is_prerelease: false,
        include_prereleases,
        update_available: false,
        release_url: None,
        release_name: None,
        published_at: None,
        checked_at: now,
        error,
        etag,
    }
}

#[derive(Deserialize)]
pub struct UpdateQuery {
    pub force: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RollbackCandidate {
    pub version: String,
    pub tag_name: String,
    pub is_prerelease: bool,
    pub release_url: String,
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RollbackVersionsResponse {
    pub current_version: String,
    pub current_is_prerelease: bool,
    pub minor_line: Option<String>,
    pub versions: Vec<RollbackCandidate>,
    pub error: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct ApplyUpdatePayload {
    pub target_version: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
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

pub fn is_prerelease_version(version: &str) -> bool {
    let trimmed = version.trim();
    if trimmed.contains('-') {
        return true;
    }
    matches!(parse_semver(trimmed), Some((_, _, patch)) if patch > 0)
}

fn is_valid_docker_tag(tag: &str) -> bool {
    !tag.is_empty()
        && tag.len() <= 128
        && tag
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
}

fn select_latest_release(
    releases: Vec<GitHubRelease>,
    include_prereleases: bool,
) -> Option<GitHubRelease> {
    releases
        .into_iter()
        .filter(|rel| {
            !rel.draft
                && (include_prereleases
                    || (!rel.prerelease && !has_semver_prerelease_suffix(&rel.tag_name)))
        })
        .filter(|rel| parse_semver(&rel.tag_name).is_some())
        .max_by(|a, b| {
            let va = parse_semver(&a.tag_name).unwrap_or((0, 0, 0));
            let vb = parse_semver(&b.tag_name).unwrap_or((0, 0, 0));
            va.cmp(&vb).then_with(|| {
                let a_stable = !a.prerelease && !has_semver_prerelease_suffix(&a.tag_name);
                let b_stable = !b.prerelease && !has_semver_prerelease_suffix(&b.tag_name);
                a_stable.cmp(&b_stable)
            })
        })
}

fn release_to_update_info(
    current: &str,
    rel: GitHubRelease,
    include_prereleases: bool,
    now: i64,
    etag: Option<String>,
) -> UpdateInfo {
    if rel.draft
        || (!include_prereleases && (rel.prerelease || has_semver_prerelease_suffix(&rel.tag_name)))
    {
        return empty_update_info(current.to_string(), include_prereleases, now, None, etag);
    }

    let clean_latest = rel
        .tag_name
        .trim()
        .trim_start_matches(|c| c == 'v' || c == 'V')
        .to_string();
    let latest_is_prerelease = rel.prerelease || is_prerelease_version(&rel.tag_name);
    let available = is_newer_version(current, &rel.tag_name);
    UpdateInfo {
        current_version: current.to_string(),
        current_is_prerelease: is_prerelease_version(current),
        latest_version: Some(clean_latest),
        latest_is_prerelease,
        include_prereleases,
        update_available: available,
        release_url: Some(rel.html_url),
        release_name: rel.name,
        published_at: rel.published_at,
        checked_at: now,
        error: None,
        etag,
    }
}

fn resolve_target_update_image(
    current_image: &str,
    cached: Option<&UpdateInfo>,
    include_prereleases: bool,
) -> String {
    let (repo, _cur_tag) = split_image_ref(current_image);
    if let Some(info) = cached {
        if info.update_available {
            if info.latest_is_prerelease {
                if include_prereleases {
                    if let Some(ver) = info.latest_version.as_deref() {
                        let clean = ver.trim().trim_start_matches(|c| c == 'v' || c == 'V');
                        if is_valid_docker_tag(clean) {
                            return format!("{repo}:{clean}");
                        }
                    }
                }
            } else {
                return format!("{repo}:latest");
            }
        }
    }
    if include_prereleases {
        format!("{repo}:prerelease")
    } else {
        current_image.to_string()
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

fn filter_same_minor_rollback_candidates(
    current: &str,
    releases: Vec<GitHubRelease>,
) -> Vec<RollbackCandidate> {
    let Some((cur_maj, cur_min, cur_patch)) = parse_semver(current) else {
        return Vec::new();
    };
    if cur_patch == 0 {
        return Vec::new();
    }
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<(u64, RollbackCandidate)> = Vec::new();
    for rel in releases {
        if rel.draft {
            continue;
        }
        let Some((maj, min, patch)) = parse_semver(&rel.tag_name) else {
            continue;
        };
        if maj != cur_maj || min != cur_min || patch >= cur_patch {
            continue;
        }
        let clean = rel
            .tag_name
            .trim()
            .trim_start_matches(|c| c == 'v' || c == 'V')
            .to_string();
        if !is_valid_docker_tag(&clean) || !seen.insert(clean.clone()) {
            continue;
        }
        let is_prerelease = rel.prerelease || is_prerelease_version(&rel.tag_name);
        out.push((
            patch,
            RollbackCandidate {
                version: clean,
                tag_name: rel.tag_name,
                is_prerelease,
                release_url: rel.html_url,
                published_at: rel.published_at,
            },
        ));
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out.into_iter().map(|(_, c)| c).collect()
}

pub fn validate_rollback_target(current: &str, target_raw: &str) -> Result<String, String> {
    let clean = target_raw
        .trim()
        .trim_start_matches(|c| c == 'v' || c == 'V')
        .to_string();
    if !is_valid_docker_tag(&clean) {
        return Err("Invalid target version tag.".to_string());
    }
    let Some((cur_maj, cur_min, cur_patch)) = parse_semver(current) else {
        return Err("Current version could not be parsed.".to_string());
    };
    let Some((tgt_maj, tgt_min, tgt_patch)) = parse_semver(&clean) else {
        return Err("Target version must be a valid SemVer tag (e.g. 0.10.2).".to_string());
    };
    if tgt_maj != cur_maj || tgt_min != cur_min {
        return Err(format!(
            "Rollback is restricted to the same minor line ({cur_maj}.{cur_min}.x)."
        ));
    }
    if tgt_patch >= cur_patch {
        return Err(format!(
            "Target version v{clean} must be older than current version v{current}."
        ));
    }
    Ok(clean)
}

pub async fn list_rollback_versions(
    State(state): State<AppState>,
    Query(query): Query<UpdateQuery>,
) -> Response {
    let force = query.force.unwrap_or(false);
    let current = state.config.app_version.clone();
    let current_is_prerelease = is_prerelease_version(&current);
    let parsed = parse_semver(&current);
    let minor_line = parsed.map(|(maj, min, _)| format!("{maj}.{min}"));

    if matches!(parsed, None | Some((_, _, 0))) {
        return no_store_json(RollbackVersionsResponse {
            current_version: current,
            current_is_prerelease,
            minor_line,
            versions: Vec::new(),
            error: None,
        });
    }

    let now = Utc::now().timestamp();
    let cache = ROLLBACK_CACHE.get_or_init(|| tokio::sync::RwLock::new(None));
    if !force {
        if let Some((ts, versions)) = cache.read().await.clone() {
            if now - ts < ROLLBACK_CACHE_TTL_SECS {
                return no_store_json(RollbackVersionsResponse {
                    current_version: current,
                    current_is_prerelease,
                    minor_line,
                    versions,
                    error: None,
                });
            }
        }
    }

    let client = match shared_http_client() {
        Ok(c) => c,
        Err(msg) => {
            return no_store_json(RollbackVersionsResponse {
                current_version: current,
                current_is_prerelease,
                minor_line,
                versions: Vec::new(),
                error: Some(msg),
            });
        }
    };

    let repo = state.config.github_repo.clone();
    let url = format!("https://api.github.com/repos/{repo}/releases?per_page=30");
    match client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", format!("stackydeck/{current}"))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.json::<Vec<GitHubRelease>>().await {
            Ok(list) => {
                let versions = filter_same_minor_rollback_candidates(&current, list);
                *cache.write().await = Some((now, versions.clone()));
                no_store_json(RollbackVersionsResponse {
                    current_version: current,
                    current_is_prerelease,
                    minor_line,
                    versions,
                    error: None,
                })
            }
            Err(e) => no_store_json(RollbackVersionsResponse {
                current_version: current,
                current_is_prerelease,
                minor_line,
                versions: Vec::new(),
                error: Some(format!("Failed to parse GitHub releases: {e}")),
            }),
        },
        Ok(resp) => no_store_json(RollbackVersionsResponse {
            current_version: current,
            current_is_prerelease,
            minor_line,
            versions: Vec::new(),
            error: Some(format!("GitHub API returned HTTP {}", resp.status())),
        }),
        Err(e) => no_store_json(RollbackVersionsResponse {
            current_version: current,
            current_is_prerelease,
            minor_line,
            versions: Vec::new(),
            error: Some(format!("Failed to fetch previous versions: {e}")),
        }),
    }
}

pub async fn check_update(
    State(state): State<AppState>,
    Query(query): Query<UpdateQuery>,
) -> Response {
    let force = query.force.unwrap_or(false);
    let include_prereleases = crate::settings::effective_include_prereleases(&state);
    let now = Utc::now().timestamp();

    // Fast path: return cached result with zero allocations/network I/O
    if !force {
        if let Some(cached) = state.update_cache.read().await.clone() {
            if is_cache_fresh(&cached, now, include_prereleases) {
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
            if is_cache_fresh(&cached, now, include_prereleases) {
                return no_store_json(cached);
            }
        }
    }

    let current = state.config.app_version.clone();
    let repo = state.config.github_repo.clone();
    let url = if include_prereleases {
        format!("https://api.github.com/repos/{repo}/releases?per_page=15")
    } else {
        format!("https://api.github.com/repos/{repo}/releases/latest")
    };

    let client = match shared_http_client() {
        Ok(c) => c,
        Err(msg) => {
            tracing::warn!("Update check HTTP client init failed: {msg}");
            let err_info = empty_update_info(current, include_prereleases, now, Some(msg), None);
            *state.update_cache.write().await = Some(err_info.clone());
            return no_store_json(err_info);
        }
    };

    let mut req = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", format!("stackydeck/{current}"));
    // Bypass ETag on manual refresh (?force=true) or channel switch so the user gets a fresh live check
    if !force {
        if let Some(prev) = previous.as_ref().filter(|p| p.include_prereleases == include_prereleases) {
            if let Some(etag) = prev.etag.as_deref() {
                req = req.header("If-None-Match", etag);
            }
        }
    }

    let info = match req.send().await {
        Ok(resp) if resp.status() == reqwest::StatusCode::NOT_MODIFIED => {
            if let Some(mut prev) = previous.filter(|p| p.include_prereleases == include_prereleases) {
                prev.current_version = current.clone();
                prev.current_is_prerelease = is_prerelease_version(&current);
                prev.update_available = prev
                    .latest_version
                    .as_deref()
                    .map(|l| is_newer_version(&current, l))
                    .unwrap_or(false);
                prev.checked_at = now;
                prev.error = None;
                prev
            } else {
                empty_update_info(current, include_prereleases, now, None, None)
            }
        }
        Ok(resp) if resp.status() == reqwest::StatusCode::NOT_FOUND => {
            let etag = resp
                .headers()
                .get(reqwest::header::ETAG)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            empty_update_info(current, include_prereleases, now, None, etag)
        }
        Ok(resp) if resp.status().is_success() => {
            let etag = resp
                .headers()
                .get(reqwest::header::ETAG)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            if include_prereleases {
                match resp.json::<Vec<GitHubRelease>>().await {
                    Ok(list) => match select_latest_release(list, true) {
                        Some(rel) => release_to_update_info(&current, rel, true, now, etag),
                        None => empty_update_info(current, true, now, None, etag),
                    },
                    Err(e) => {
                        tracing::warn!("Update check JSON parse failed: {e}");
                        empty_update_info(
                            current,
                            true,
                            now,
                            Some(format!("Failed to parse GitHub releases: {e}")),
                            None,
                        )
                    }
                }
            } else {
                match resp.json::<GitHubRelease>().await {
                    Ok(rel) => release_to_update_info(&current, rel, false, now, etag),
                    Err(e) => {
                        tracing::warn!("Update check JSON parse failed: {e}");
                        empty_update_info(
                            current,
                            false,
                            now,
                            Some(format!("Failed to parse GitHub release: {e}")),
                            None,
                        )
                    }
                }
            }
        }
        Ok(resp) => {
            let status = resp.status();
            tracing::warn!("Update check GitHub API returned HTTP {status}");
            empty_update_info(
                current,
                include_prereleases,
                now,
                Some(format!("GitHub API returned HTTP {status}")),
                None,
            )
        }
        Err(e) => {
            tracing::warn!("Update check request failed: {e}");
            empty_update_info(
                current,
                include_prereleases,
                now,
                Some(format!("Update check failed: {e}")),
                None,
            )
        }
    };

    // Cache both successes and errors (60s cooldown) to avoid wasting CPU/RAM
    {
        let mut guard = state.update_cache.write().await;
        *guard = Some(info.clone());
    }

    no_store_json(info)
}

pub async fn apply_update(
    State(state): State<AppState>,
    payload: Option<Json<ApplyUpdatePayload>>,
) -> Response {
    let requested_target = payload
        .and_then(|Json(p)| p.target_version)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let validated_rollback_version = match requested_target.as_deref() {
        Some(target_raw) => match validate_rollback_target(&state.config.app_version, target_raw) {
            Ok(ver) => Some(ver),
            Err(msg) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": msg })),
                )
                    .into_response();
            }
        },
        None => None,
    };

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

    let include_prereleases = crate::settings::effective_include_prereleases(&state);
    let cached_info = state.update_cache.read().await.clone();
    let target_image = if let Some(ref rollback_ver) = validated_rollback_version {
        let (repo, _) = split_image_ref(&image);
        format!("{repo}:{rollback_ver}")
    } else {
        resolve_target_update_image(&image, cached_info.as_ref(), include_prereleases)
    };

    if !validate_updater_param(&target_image) || !is_pullable_registry_image(&target_image) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!(
                    "Cannot auto-update local image '{target_image}'. Run ./install.sh --update on the VPS instead."
                )
            })),
        )
            .into_response();
    }

    let (repo, tag) = split_image_ref(&target_image);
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
                            "error": format!("Failed to pull {target_image}: {err}")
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
                        "error": format!("Failed to pull {target_image}: {e}")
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
        image: Some(target_image.clone()),
        cmd: Some(vec![
            "/bin/sh".into(),
            "-c".into(),
            "sleep 2 && cd \"$WORK_DIR\" && if [ -f .env ]; then if grep -q '^STACKYDECK_IMAGE=' .env; then sed -i \"s|^STACKYDECK_IMAGE=.*|STACKYDECK_IMAGE=${TARGET_IMAGE}|\" .env; else printf '\\nSTACKYDECK_IMAGE=%s\\n' \"$TARGET_IMAGE\" >> .env; fi; chmod 600 .env 2>/dev/null || true; fi && STACKYDECK_IMAGE=\"$TARGET_IMAGE\" /usr/local/bin/docker-compose -p \"$COMPOSE_PROJECT\" up -d --no-build --no-deps \"$COMPOSE_SERVICE\"".into(),
        ]),
        env: Some(vec![
            format!("WORK_DIR={work_dir}"),
            format!("COMPOSE_PROJECT={project}"),
            format!("COMPOSE_SERVICE={service}"),
            format!("TARGET_IMAGE={target_image}"),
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
        "Self-update updater started for project={project} service={service} image={target_image}"
    );
    guard.disarm = true;

    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "restarting": true,
            "image": target_image,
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
            current_is_prerelease: true,
            latest_version: Some("0.2.3".to_string()),
            latest_is_prerelease: true,
            include_prereleases: false,
            update_available: true,
            release_url: None,
            release_name: None,
            published_at: None,
            checked_at: 1_000,
            error: None,
            etag: Some("\"abc\"".to_string()),
        };
        assert!(is_cache_fresh(&ok_info, 1_000 + CACHE_TTL_SECS - 1, false));
        assert!(!is_cache_fresh(&ok_info, 1_000 + CACHE_TTL_SECS - 1, true));
        assert!(!is_cache_fresh(&ok_info, 1_000 + CACHE_TTL_SECS, false));

        let err_info = UpdateInfo {
            error: Some("timeout".to_string()),
            ..ok_info
        };
        assert!(is_cache_fresh(&err_info, 1_000 + ERROR_CACHE_TTL_SECS - 1, false));
        assert!(!is_cache_fresh(&err_info, 1_000 + ERROR_CACHE_TTL_SECS, false));
    }

    #[test]
    fn builds_shared_http_client() {
        assert!(shared_http_client().is_ok());
    }

    #[test]
    fn detects_prerelease_versions() {
        assert!(!is_prerelease_version("0.7.0"));
        assert!(!is_prerelease_version("v1.0.0"));
        assert!(!is_prerelease_version("v2.3.0"));
        assert!(is_prerelease_version("0.7.1"));
        assert!(is_prerelease_version("v0.7.1"));
        assert!(is_prerelease_version("v0.8.0-rc1"));
        assert!(is_prerelease_version("1.0.0-beta.2"));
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
        let info_pre = release_to_update_info("0.7.0", pre.clone(), false, 1_000, None);
        assert!(!info_pre.update_available);
        assert_eq!(info_pre.latest_version, None);

        let info_pre_optin = release_to_update_info("0.7.0", pre, true, 1_000, None);
        assert!(info_pre_optin.update_available);
        assert_eq!(info_pre_optin.latest_version.as_deref(), Some("0.7.1"));
        assert!(info_pre_optin.latest_is_prerelease);
        assert!(!info_pre_optin.current_is_prerelease);

        let draft = GitHubRelease {
            tag_name: "v0.7.0".to_string(),
            html_url: "https://github.com/abobier/stackydeck/releases/tag/v0.7.0".to_string(),
            name: Some("v0.7.0".to_string()),
            published_at: None,
            prerelease: false,
            draft: true,
        };
        let info_draft = release_to_update_info("0.6.1", draft, true, 1_000, None);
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
        let info_rc = release_to_update_info("0.6.1", rc, false, 1_000, None);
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
        let info_stable = release_to_update_info("0.6.1", stable, false, 1_000, None);
        assert!(info_stable.update_available);
        assert_eq!(info_stable.latest_version.as_deref(), Some("0.7.0"));
        assert!(!info_stable.latest_is_prerelease);
        assert!(info_stable.current_is_prerelease);
    }

    #[test]
    fn selects_latest_release_per_channel() {
        let releases = vec![
            GitHubRelease {
                tag_name: "v0.7.0".to_string(),
                html_url: String::new(),
                name: None,
                published_at: None,
                prerelease: false,
                draft: false,
            },
            GitHubRelease {
                tag_name: "v0.7.2".to_string(),
                html_url: String::new(),
                name: None,
                published_at: None,
                prerelease: true,
                draft: false,
            },
            GitHubRelease {
                tag_name: "v0.8.0".to_string(),
                html_url: String::new(),
                name: None,
                published_at: None,
                prerelease: false,
                draft: true,
            },
        ];

        assert_eq!(
            select_latest_release(releases.clone(), false).map(|r| r.tag_name),
            Some("v0.7.0".to_string())
        );
        assert_eq!(
            select_latest_release(releases, true).map(|r| r.tag_name),
            Some("v0.7.2".to_string())
        );
    }

    #[test]
    fn resolves_target_update_image_for_channels() {
        let pre_info = UpdateInfo {
            current_version: "0.7.0".to_string(),
            current_is_prerelease: false,
            latest_version: Some("0.7.1".to_string()),
            latest_is_prerelease: true,
            include_prereleases: true,
            update_available: true,
            release_url: None,
            release_name: None,
            published_at: None,
            checked_at: 1_000,
            error: None,
            etag: None,
        };
        assert_eq!(
            resolve_target_update_image(
                "ghcr.io/abobier/stackydeck:latest",
                Some(&pre_info),
                true
            ),
            "ghcr.io/abobier/stackydeck:0.7.1"
        );

        let stable_info = UpdateInfo {
            current_version: "0.7.1".to_string(),
            current_is_prerelease: true,
            latest_version: Some("0.8.0".to_string()),
            latest_is_prerelease: false,
            include_prereleases: true,
            update_available: true,
            release_url: None,
            release_name: None,
            published_at: None,
            checked_at: 1_000,
            error: None,
            etag: None,
        };
        assert_eq!(
            resolve_target_update_image(
                "ghcr.io/abobier/stackydeck:0.7.1",
                Some(&stable_info),
                true
            ),
            "ghcr.io/abobier/stackydeck:latest"
        );
        assert_eq!(
            resolve_target_update_image(
                "ghcr.io/abobier/stackydeck:0.7.1",
                Some(&stable_info),
                false
            ),
            "ghcr.io/abobier/stackydeck:latest"
        );
        assert_eq!(
            resolve_target_update_image("ghcr.io/abobier/stackydeck:latest", None, false),
            "ghcr.io/abobier/stackydeck:latest"
        );
    }

    #[test]
    fn filters_same_minor_rollback_candidates_sorted_desc() {
        let mk = |tag: &str, prerelease: bool, draft: bool| GitHubRelease {
            tag_name: tag.to_string(),
            html_url: format!("https://github.com/abobier/stackydeck/releases/tag/{tag}"),
            name: Some(tag.to_string()),
            published_at: None,
            prerelease,
            draft,
        };
        let releases = vec![
            mk("v0.10.4", true, false),
            mk("v0.10.3", true, false),
            mk("v0.10.1", true, false),
            mk("v0.10.2", true, false),
            mk("v0.10.2", true, false), // duplicate
            mk("v0.10.0", false, false),
            mk("v0.10.0", false, true), // draft
            mk("v0.9.15", true, false), // different minor
            mk("v1.10.0", false, false), // different major
        ];
        let got = filter_same_minor_rollback_candidates("0.10.3", releases);
        let vers: Vec<&str> = got.iter().map(|c| c.version.as_str()).collect();
        assert_eq!(vers, vec!["0.10.2", "0.10.1", "0.10.0"]);
        assert!(got[0].is_prerelease);
        assert!(got[1].is_prerelease);
        assert!(!got[2].is_prerelease);
        assert!(filter_same_minor_rollback_candidates("0.10.0", vec![mk("v0.9.15", true, false)]).is_empty());
    }

    #[test]
    fn validates_rollback_target_within_same_minor() {
        assert_eq!(
            validate_rollback_target("0.10.3", "v0.10.2").unwrap(),
            "0.10.2"
        );
        assert_eq!(
            validate_rollback_target("0.10.3", "0.10.0").unwrap(),
            "0.10.0"
        );
        assert!(validate_rollback_target("0.10.3", "0.10.3").is_err());
        assert!(validate_rollback_target("0.10.3", "0.10.4").is_err());
        assert!(validate_rollback_target("0.10.3", "0.9.15").is_err());
        assert!(validate_rollback_target("0.10.3", "1.10.0").is_err());
        assert!(validate_rollback_target("0.10.3", "bad tag!").is_err());
    }
}
