use crate::state::AppState;
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, Query, State,
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use bollard::container::{
    ListContainersOptions, LogsOptions, MemoryStatsStats, PruneContainersOptions,
    RemoveContainerOptions, RestartContainerOptions, StatsOptions, StopContainerOptions,
};
use bollard::exec::{CreateExecOptions, ResizeExecOptions, StartExecOptions, StartExecResults};
use bollard::image::{
    CreateImageOptions, ListImagesOptions, PruneImagesOptions, RemoveImageOptions,
};
use bollard::network::PruneNetworksOptions;
use bollard::volume::PruneVolumesOptions;
use futures_util::future::join_all;
use futures_util::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

static BULK_UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static PRUNE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static UPDATING_CONTAINERS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static CONTAINER_UPDATES_CACHE: OnceLock<Mutex<Option<(Instant, ContainerUpdatesResponse)>>> =
    OnceLock::new();

const CONTAINER_UPDATES_CACHE_TTL_SECS: u64 = 600;
const REGISTRY_INSPECT_TIMEOUT_SECS: u64 = 8;
const REGISTRY_INSPECT_CONCURRENCY: usize = 4;

struct FlagGuard(&'static AtomicBool);

impl Drop for FlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

struct ContainerUpdateGuard(String);

impl Drop for ContainerUpdateGuard {
    fn drop(&mut self) {
        if let Ok(mut set) = UPDATING_CONTAINERS
            .get_or_init(|| Mutex::new(HashSet::new()))
            .lock()
        {
            set.remove(&self.0);
        }
    }
}

fn updates_cache_lock() -> &'static Mutex<Option<(Instant, ContainerUpdatesResponse)>> {
    CONTAINER_UPDATES_CACHE.get_or_init(|| Mutex::new(None))
}

fn invalidate_container_updates_cache() {
    if let Ok(mut guard) = updates_cache_lock().lock() {
        *guard = None;
    }
}

#[derive(Deserialize, Default, Debug, Clone)]
pub struct UpdateAllPayload {
    pub include_stopped_stacks: Option<bool>,
}

#[derive(Deserialize, Default, Debug, Clone)]
pub struct PrunePayload {
    pub containers: Option<bool>,
    pub images: Option<bool>,
    pub all_unused_images: Option<bool>,
    pub volumes: Option<bool>,
    pub networks: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NormalizedPruneOptions {
    containers: bool,
    images: bool,
    all_unused_images: bool,
    volumes: bool,
    networks: bool,
}

fn normalize_prune_options(payload: &PrunePayload) -> Result<NormalizedPruneOptions, String> {
    let opts = NormalizedPruneOptions {
        containers: payload.containers.unwrap_or(true),
        images: payload.images.unwrap_or(true),
        all_unused_images: payload.all_unused_images.unwrap_or(true),
        volumes: payload.volumes.unwrap_or(false),
        networks: payload.networks.unwrap_or(false),
    };
    if !opts.containers && !opts.images && !opts.volumes && !opts.networks {
        return Err("Select at least one resource type to prune.".to_string());
    }
    Ok(opts)
}

fn format_prune_command(opts: &NormalizedPruneOptions) -> String {
    let mut parts: Vec<&str> = Vec::new();
    if opts.containers {
        parts.push("docker container prune -f");
    }
    if opts.images {
        if opts.all_unused_images {
            parts.push("docker image prune -a -f");
        } else {
            parts.push("docker image prune -f");
        }
    }
    if opts.volumes {
        parts.push("docker volume prune -a -f");
    }
    if opts.networks {
        parts.push("docker network prune -f");
    }
    parts.join(" && ")
}

fn normalize_image_repo(repo: &str) -> String {
    let mut s = repo.trim().to_ascii_lowercase();
    for prefix in ["index.docker.io/", "docker.io/"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.to_string();
            break;
        }
    }
    if let Some(rest) = s.strip_prefix("library/") {
        s = rest.to_string();
    }
    s
}

fn extract_image_repo(spec: &str) -> Option<String> {
    let trimmed = spec.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
        || trimmed.starts_with("sha256:")
        || trimmed == "<none>:<none>"
        || trimmed == "<none>"
        || trimmed.contains("${")
    {
        return None;
    }
    let without_digest = trimmed.split('@').next().unwrap_or(trimmed);
    let last_slash = without_digest.rfind('/');
    let last_colon = without_digest.rfind(':');
    let without_tag = match (last_slash, last_colon) {
        (Some(slash), Some(colon)) if colon > slash => &without_digest[..colon],
        (None, Some(colon)) => &without_digest[..colon],
        _ => without_digest,
    };
    let normalized = normalize_image_repo(without_tag);
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

fn extract_compose_image_repos(compose_yaml: &str) -> HashSet<String> {
    let mut repos = HashSet::new();
    let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(compose_yaml) else {
        return repos;
    };
    let Some(services) = doc.get("services").and_then(|s| s.as_mapping()) else {
        return repos;
    };
    for svc in services.values() {
        if let Some(img) = svc.get("image").and_then(|v| v.as_str()) {
            if let Some(repo) = extract_image_repo(img) {
                repos.insert(repo);
            }
        }
    }
    repos
}

fn format_stack_prune_command(stack: &str, opts: &NormalizedPruneOptions) -> String {
    let mut parts: Vec<String> = Vec::new();
    if opts.containers {
        parts.push(format!(
            "docker container prune -f --filter label=com.docker.compose.project={stack}"
        ));
    }
    if opts.images {
        if opts.all_unused_images {
            parts.push(format!("docker image prune -a -f # stack:{stack}"));
        } else {
            parts.push(format!("docker image prune -f # stack:{stack}"));
        }
    }
    if opts.volumes {
        parts.push(format!(
            "docker volume prune -a -f --filter label=com.docker.compose.project={stack}"
        ));
    }
    if opts.networks {
        parts.push(format!(
            "docker network prune -f --filter label=com.docker.compose.project={stack}"
        ));
    }
    parts.join(" && ")
}

fn format_bytes_human(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let mut value = bytes as f64;
    let mut unit_idx = 0usize;
    while value >= 1024.0 && unit_idx < UNITS.len() - 1 {
        value /= 1024.0;
        unit_idx += 1;
    }
    format!("{value:.2} {}", UNITS[unit_idx])
}

fn is_pullable_container_image(image: &str) -> bool {
    let trimmed = image.trim();
    !trimmed.is_empty()
        && !trimmed.starts_with("sha256:")
        && !trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn is_checkable_registry_image(image: &str) -> bool {
    is_pullable_container_image(image) && !image.contains("@sha256:")
}

fn is_valid_compose_service_name(service: &str) -> bool {
    let s = service.trim();
    !s.is_empty()
        && s.len() <= 128
        && !s.starts_with('-')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

fn has_explicit_image_tag(image: &str) -> bool {
    let after_slash = image.rfind('/').map(|i| i + 1).unwrap_or(0);
    image[after_slash..].contains(':')
}

fn extract_repo_digest(repo_digest: &str) -> Option<String> {
    let (_, digest) = repo_digest.split_once('@')?;
    let trimmed = digest.trim();
    if trimmed.starts_with("sha256:") && trimmed.len() > 7 {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn extract_distribution_digest(val: &serde_json::Value) -> Option<String> {
    let candidates = [
        val.get("Descriptor").and_then(|d| d.get("digest")),
        val.get("descriptor").and_then(|d| d.get("digest")),
        val.get("Digest"),
        val.get("digest"),
    ];
    for item in candidates.into_iter().flatten() {
        if let Some(s) = item.as_str() {
            let trimmed = s.trim();
            if trimmed.starts_with("sha256:") && trimmed.len() > 7 {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

#[derive(Deserialize)]
pub struct ContainerUpdatesQuery {
    pub force: Option<bool>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct ContainerUpdateStatus {
    pub container_id: String,
    pub image: String,
    pub status: String, // "update_available" | "up_to_date" | "unknown"
    pub update_available: bool,
    pub local_digest: Option<String>,
    pub remote_digest: Option<String>,
    pub error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct ContainerUpdatesResponse {
    pub checked_at: i64,
    pub updates_available: usize,
    pub items: HashMap<String, ContainerUpdateStatus>,
}

fn evaluate_container_update_status(
    container_id: String,
    image: String,
    container_image_id: &str,
    local_tag_image_id: Option<&str>,
    local_digests: &[String],
    remote_result: Option<&Result<String, String>>,
) -> ContainerUpdateStatus {
    if let Some(tag_id) = local_tag_image_id {
        if !container_image_id.is_empty() && !tag_id.is_empty() && tag_id != container_image_id {
            return ContainerUpdateStatus {
                container_id,
                image,
                status: "update_available".to_string(),
                update_available: true,
                local_digest: local_digests.first().cloned(),
                remote_digest: remote_result.and_then(|r| r.as_ref().ok().cloned()),
                error: None,
            };
        }
    }

    if local_digests.is_empty() {
        return ContainerUpdateStatus {
            container_id,
            image,
            status: "unknown".to_string(),
            update_available: false,
            local_digest: None,
            remote_digest: None,
            error: remote_result.and_then(|r| r.as_ref().err().cloned()),
        };
    }

    match remote_result {
        Some(Ok(remote_digest)) => {
            if local_digests.iter().any(|d| d == remote_digest) {
                ContainerUpdateStatus {
                    container_id,
                    image,
                    status: "up_to_date".to_string(),
                    update_available: false,
                    local_digest: Some(remote_digest.clone()),
                    remote_digest: Some(remote_digest.clone()),
                    error: None,
                }
            } else {
                ContainerUpdateStatus {
                    container_id,
                    image,
                    status: "update_available".to_string(),
                    update_available: true,
                    local_digest: local_digests.first().cloned(),
                    remote_digest: Some(remote_digest.clone()),
                    error: None,
                }
            }
        }
        Some(Err(err)) => ContainerUpdateStatus {
            container_id,
            image,
            status: "unknown".to_string(),
            update_available: false,
            local_digest: local_digests.first().cloned(),
            remote_digest: None,
            error: Some(err.clone()),
        },
        None => ContainerUpdateStatus {
            container_id,
            image,
            status: "unknown".to_string(),
            update_available: false,
            local_digest: local_digests.first().cloned(),
            remote_digest: None,
            error: None,
        },
    }
}

fn push_capped_lines(lines: &mut Vec<String>, items: &[String], max_items: usize) {
    for item in items.iter().take(max_items) {
        lines.push(format!("  - {item}"));
    }
    if items.len() > max_items {
        lines.push(format!("  ... and {} more", items.len() - max_items));
    }
}

#[derive(Serialize, Clone)]
pub struct ContainerPort {
    pub ip: Option<String>,
    pub private_port: u16,
    pub public_port: Option<u16>,
    pub proto: String,
}

#[derive(Serialize, Clone)]
pub struct ContainerStatsSummary {
    pub cpu_percent: f64,
    pub mem_used_bytes: u64,
    pub mem_limit_bytes: u64,
    pub mem_percent: f64,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
}

#[derive(Serialize, Clone)]
pub struct ContainerInfo {
    pub id: String,
    pub short_id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub status: String,
    pub created: i64,
    pub stack: Option<String>,
    pub service: Option<String>,
    pub ports: Vec<ContainerPort>,
    pub networks: Vec<String>,
    pub stats: Option<ContainerStatsSummary>,
    pub is_system: bool,
}

#[derive(Deserialize)]
pub struct ListQuery {
    pub stats: Option<bool>,
}

#[derive(Deserialize)]
pub struct RemoveQuery {
    pub force: Option<bool>,
}

#[derive(Deserialize)]
pub struct LogsQuery {
    pub tail: Option<String>,
}

#[derive(Deserialize)]
pub struct ExecQuery {
    pub shell: Option<String>,
}

#[derive(Deserialize)]
struct ResizeMsg {
    #[serde(rename = "type")]
    kind: String,
    cols: u16,
    rows: u16,
}

fn docker_error(msg: impl Into<String>) -> Response {
    (
        StatusCode::BAD_GATEWAY,
        Json(serde_json::json!({ "error": msg.into() })),
    )
        .into_response()
}

pub fn is_system_container(
    name: &str,
    stack: Option<&str>,
    config: &crate::config::Config,
) -> bool {
    let clean = name.trim_start_matches('/');
    clean == "stackydeck"
        || clean == "stackydeck-updater"
        || clean == crate::authelia::AUTHELIA_CONTAINER_NAME
        || clean == config.nginx_container
        || clean == config.certbot_container
        || stack == Some("stackydeck")
}

async fn check_not_system_container(
    docker: &bollard::Docker,
    id: &str,
    config: &crate::config::Config,
) -> Result<(), Response> {
    if let Ok(inspect) = docker.inspect_container(id, None).await {
        let name = inspect.name.as_deref().unwrap_or("");
        let stack = inspect
            .config
            .as_ref()
            .and_then(|c| c.labels.as_ref())
            .and_then(|l| l.get("com.docker.compose.project"))
            .map(String::as_str);
        if is_system_container(name, stack, config) {
            let clean = name.trim_start_matches('/');
            return Err((
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "error": format!(
                        "Container '{clean}' is a protected StackyDeck system container and cannot be modified, stopped, or deleted."
                    )
                })),
            )
                .into_response());
        }
    }
    Ok(())
}

pub async fn list_containers(
    State(state): State<AppState>,
    Query(query): Query<ListQuery>,
) -> Response {
    let Some(docker) = state.docker.as_ref() else {
        return docker_error("Docker daemon unavailable.");
    };

    let containers = match docker
        .list_containers(Some(ListContainersOptions::<String> {
            all: true,
            ..Default::default()
        }))
        .await
    {
        Ok(c) => c,
        Err(e) => return docker_error(format!("Docker error: {e}")),
    };

    let include_stats = query.stats.unwrap_or(false);

    let mut stats_map: HashMap<String, ContainerStatsSummary> = HashMap::new();
    if include_stats {
        let running_ids: Vec<String> = containers
            .iter()
            .filter(|c| c.state.as_deref() == Some("running"))
            .filter_map(|c| c.id.clone())
            .collect();

        let futs = running_ids.into_iter().map(|id| {
            let docker = docker.clone();
            async move {
                let mut stream = docker.stats(
                    &id,
                    Some(StatsOptions {
                        stream: false,
                        one_shot: false,
                    }),
                );
                if let Some(Ok(s)) = stream.next().await {
                    let cpu_delta = s
                        .cpu_stats
                        .cpu_usage
                        .total_usage
                        .saturating_sub(s.precpu_stats.cpu_usage.total_usage)
                        as f64;
                    let sys_delta = s
                        .cpu_stats
                        .system_cpu_usage
                        .unwrap_or(0)
                        .saturating_sub(s.precpu_stats.system_cpu_usage.unwrap_or(0))
                        as f64;
                    let online_cpus = s
                        .cpu_stats
                        .online_cpus
                        .map(|n| n as f64)
                        .or_else(|| {
                            s.cpu_stats
                                .cpu_usage
                                .percpu_usage
                                .as_ref()
                                .map(|v| v.len() as f64)
                        })
                        .unwrap_or(1.0)
                        .max(1.0);

                    let cpu_percent = if sys_delta > 0.0 && cpu_delta > 0.0 {
                        ((cpu_delta / sys_delta) * online_cpus * 100.0 * 10.0).round() / 10.0
                    } else {
                        0.0
                    };

                    let raw_usage = s.memory_stats.usage.unwrap_or(0);
                    let cache = match s.memory_stats.stats {
                        Some(MemoryStatsStats::V2(v2)) => v2.inactive_file,
                        Some(MemoryStatsStats::V1(v1)) => v1.cache,
                        None => 0,
                    };
                    let mem_used = raw_usage.saturating_sub(cache);
                    let mem_limit = s.memory_stats.limit.unwrap_or(0);
                    let mem_percent = if mem_limit > 0 {
                        ((mem_used as f64 / mem_limit as f64) * 100.0 * 10.0).round() / 10.0
                    } else {
                        0.0
                    };

                    let (mut rx, mut tx) = (0u64, 0u64);
                    if let Some(nets) = s.networks {
                        for net in nets.values() {
                            rx = rx.saturating_add(net.rx_bytes);
                            tx = tx.saturating_add(net.tx_bytes);
                        }
                    }

                    return Some((
                        id,
                        ContainerStatsSummary {
                            cpu_percent,
                            mem_used_bytes: mem_used,
                            mem_limit_bytes: mem_limit,
                            mem_percent,
                            net_rx_bytes: rx,
                            net_tx_bytes: tx,
                        },
                    ));
                }
                None
            }
        });

        for item in join_all(futs).await.into_iter().flatten() {
            stats_map.insert(item.0, item.1);
        }
    }

    let mut out: Vec<ContainerInfo> = containers
        .into_iter()
        .map(|c| {
            let id = c.id.unwrap_or_default();
            let short_id: String = id.chars().take(12).collect();
            let name = c
                .names
                .as_ref()
                .and_then(|v| v.first())
                .map(|n| n.trim_start_matches('/').to_string())
                .unwrap_or_else(|| short_id.clone());
            let stack = c
                .labels
                .as_ref()
                .and_then(|l| l.get("com.docker.compose.project"))
                .cloned();
            let service = c
                .labels
                .as_ref()
                .and_then(|l| l.get("com.docker.compose.service"))
                .cloned();
            let ports = c
                .ports
                .unwrap_or_default()
                .into_iter()
                .map(|p| ContainerPort {
                    ip: p.ip,
                    private_port: p.private_port,
                    public_port: p.public_port,
                    proto: p
                        .typ
                        .map(|t| t.to_string())
                        .unwrap_or_else(|| "tcp".to_string()),
                })
                .collect();
            let networks = c
                .network_settings
                .and_then(|ns| ns.networks)
                .map(|m| m.into_keys().collect())
                .unwrap_or_default();
            let stats = stats_map.remove(&id);
            let is_system = is_system_container(&name, stack.as_deref(), &state.config);

            ContainerInfo {
                id,
                short_id,
                name,
                image: c.image.unwrap_or_default(),
                state: c.state.unwrap_or_default(),
                status: c.status.unwrap_or_default(),
                created: c.created.unwrap_or(0),
                stack,
                service,
                ports,
                networks,
                stats,
                is_system,
            }
        })
        .collect();

    out.sort_by(|a, b| a.name.cmp(&b.name));
    Json(out).into_response()
}

pub async fn start_container(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let Some(docker) = state.docker.as_ref() else {
        return docker_error("Docker daemon unavailable.");
    };
    if let Err(resp) = check_not_system_container(docker, &id, &state.config).await {
        return resp;
    }
    match docker.start_container::<String>(&id, None).await {
        Ok(_) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => docker_error(format!("Failed to start container: {e}")),
    }
}

pub async fn stop_container(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let Some(docker) = state.docker.as_ref() else {
        return docker_error("Docker daemon unavailable.");
    };
    if let Err(resp) = check_not_system_container(docker, &id, &state.config).await {
        return resp;
    }
    match docker
        .stop_container(&id, Some(StopContainerOptions { t: 10 }))
        .await
    {
        Ok(_) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => docker_error(format!("Failed to stop container: {e}")),
    }
}

pub async fn restart_container(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let Some(docker) = state.docker.as_ref() else {
        return docker_error("Docker daemon unavailable.");
    };
    if let Err(resp) = check_not_system_container(docker, &id, &state.config).await {
        return resp;
    }
    match docker
        .restart_container(&id, Some(RestartContainerOptions { t: 10 }))
        .await
    {
        Ok(_) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => docker_error(format!("Failed to restart container: {e}")),
    }
}

pub async fn remove_container(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<RemoveQuery>,
) -> Response {
    let Some(docker) = state.docker.as_ref() else {
        return docker_error("Docker daemon unavailable.");
    };
    if let Err(resp) = check_not_system_container(docker, &id, &state.config).await {
        return resp;
    }
    match docker
        .remove_container(
            &id,
            Some(RemoveContainerOptions {
                force: query.force.unwrap_or(false),
                ..Default::default()
            }),
        )
        .await
    {
        Ok(_) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => docker_error(format!("Failed to remove container: {e}")),
    }
}

pub async fn update_all_containers(
    State(state): State<AppState>,
    payload: Option<Json<UpdateAllPayload>>,
) -> Response {
    if BULK_UPDATE_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": "A bulk container update is already in progress."
            })),
        )
            .into_response();
    }
    let _guard = FlagGuard(&BULK_UPDATE_IN_PROGRESS);

    let Some(docker) = state.docker.as_ref() else {
        return docker_error("Docker daemon unavailable.");
    };

    let include_stopped = payload
        .map(|Json(p)| p.include_stopped_stacks.unwrap_or(false))
        .unwrap_or(false);

    let command_preview = if include_stopped {
        "docker compose pull && docker compose up -d --remove-orphans (all stacks, including stopped) + standalone pull & restart"
    } else {
        "docker compose pull && docker compose up -d --remove-orphans (running stacks) + standalone pull & restart"
    };

    let containers = match docker
        .list_containers(Some(ListContainersOptions::<String> {
            all: true,
            ..Default::default()
        }))
        .await
    {
        Ok(c) => c,
        Err(e) => return docker_error(format!("Docker error: {e}")),
    };

    let mut stack_running_counts: HashMap<String, usize> = HashMap::new();
    for c in &containers {
        if c.state.as_deref() == Some("running") {
            if let Some(project) = c
                .labels
                .as_ref()
                .and_then(|l| l.get("com.docker.compose.project"))
            {
                *stack_running_counts.entry(project.clone()).or_insert(0) += 1;
            }
        }
    }

    let mut stack_dirs: Vec<(String, std::path::PathBuf)> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(crate::settings::effective_stacks_dir(&state)) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()).map(String::from) else {
                continue;
            };
            if !crate::stacks::stack_name_regex().is_match(&name)
                || crate::stacks::is_system_stack(&name)
            {
                continue;
            }
            if crate::stacks::find_compose_file(&path).is_some() {
                stack_dirs.push((name, path));
            }
        }
    }
    stack_dirs.sort_by(|a, b| a.0.cmp(&b.0));

    let managed_stacks: HashSet<String> = stack_dirs.iter().map(|(n, _)| n.clone()).collect();

    let mut lines: Vec<String> = Vec::new();
    let mut updated_stacks: Vec<String> = Vec::new();
    let mut skipped_stacks: Vec<String> = Vec::new();
    let mut updated_standalone: Vec<String> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    for (name, dir) in &stack_dirs {
        let running = stack_running_counts.get(name).copied().unwrap_or(0);
        if running == 0 && !include_stopped {
            skipped_stacks.push(name.clone());
            lines.push(format!("[stack:{name}] Skipped (not running)"));
            continue;
        }

        lines.push(format!("=== Stack: {name} ==="));
        match crate::stacks::run_compose_cmd(&state, dir, name, &["pull"]).await {
            Ok(out) => {
                if !out.trim().is_empty() {
                    lines.push(out);
                }
            }
            Err(err) => {
                let msg = format!("[stack:{name}] pull failed: {err}");
                lines.push(format!("ERROR: {msg}"));
                errors.push(msg);
                continue;
            }
        }

        match crate::stacks::run_compose_cmd(&state, dir, name, &["up", "-d", "--remove-orphans"])
            .await
        {
            Ok(out) => {
                if !out.trim().is_empty() {
                    lines.push(out);
                }
                updated_stacks.push(name.clone());
                lines.push(format!("[stack:{name}] Updated and restarted."));
            }
            Err(err) => {
                let msg = format!("[stack:{name}] up failed: {err}");
                lines.push(format!("ERROR: {msg}"));
                errors.push(msg);
            }
        }
    }

    let mut standalone_targets: Vec<(String, String, String)> = Vec::new();
    for c in containers {
        if c.state.as_deref() != Some("running") {
            continue;
        }
        let id = c.id.unwrap_or_default();
        if id.is_empty() {
            continue;
        }
        let short_id: String = id.chars().take(12).collect();
        let name = c
            .names
            .as_ref()
            .and_then(|v| v.first())
            .map(|n| n.trim_start_matches('/').to_string())
            .unwrap_or_else(|| short_id.clone());
        let stack = c
            .labels
            .as_ref()
            .and_then(|l| l.get("com.docker.compose.project"))
            .cloned();

        if is_system_container(&name, stack.as_deref(), &state.config) {
            continue;
        }
        if stack
            .as_ref()
            .map(|s| managed_stacks.contains(s))
            .unwrap_or(false)
        {
            continue;
        }
        standalone_targets.push((id, name, c.image.unwrap_or_default()));
    }
    standalone_targets.sort_by(|a, b| a.1.cmp(&b.1));

    for (id, name, image) in standalone_targets {
        lines.push(format!("=== Container: {name} ({image}) ==="));
        if is_pullable_container_image(&image) {
            let (repo, tag) = crate::update::split_image_ref(&image);
            let mut stream = docker.create_image(
                Some(CreateImageOptions {
                    from_image: repo,
                    tag,
                    ..Default::default()
                }),
                None,
                None,
            );
            let mut pull_err: Option<String> = None;
            while let Some(chunk) = stream.next().await {
                match chunk {
                    Ok(info) => {
                        if let Some(err) = info.error {
                            pull_err = Some(err);
                            break;
                        }
                    }
                    Err(e) => {
                        pull_err = Some(e.to_string());
                        break;
                    }
                }
            }
            if let Some(err) = pull_err {
                let msg = format!("[container:{name}] pull failed: {err}");
                lines.push(format!("ERROR: {msg}"));
                errors.push(msg);
                continue;
            }
            lines.push(format!("Pulled {repo}:{tag}."));
        } else {
            lines.push("Skipped image pull (local/digest-only image).".to_string());
        }

        match docker
            .restart_container(&id, Some(RestartContainerOptions { t: 10 }))
            .await
        {
            Ok(_) => {
                updated_standalone.push(name.clone());
                lines.push(format!(
                    "Restarted '{name}' (note: standalone containers keep their original image layer unless recreated via Compose)."
                ));
            }
            Err(e) => {
                let msg = format!("[container:{name}] restart failed: {e}");
                lines.push(format!("ERROR: {msg}"));
                errors.push(msg);
            }
        }
    }

    invalidate_container_updates_cache();

    lines.push(String::new());
    lines.push(format!(
        "Summary: Updated stacks: {} | Updated standalone containers: {} | Skipped stopped stacks: {} | Errors: {}",
        updated_stacks.len(),
        updated_standalone.len(),
        skipped_stacks.len(),
        errors.len()
    ));

    Json(serde_json::json!({
        "ok": errors.is_empty(),
        "command": command_preview,
        "updated_stacks": updated_stacks,
        "updated_standalone": updated_standalone,
        "skipped_stacks": skipped_stacks,
        "errors": errors,
        "output": lines.join("\n"),
    }))
    .into_response()
}

pub async fn check_container_updates(
    State(state): State<AppState>,
    Query(query): Query<ContainerUpdatesQuery>,
) -> Response {
    let Some(docker) = state.docker.as_ref() else {
        return docker_error("Docker daemon unavailable.");
    };

    let force = query.force.unwrap_or(false);
    if !force {
        if let Ok(guard) = updates_cache_lock().lock() {
            if let Some((ts, ref cached)) = *guard {
                if ts.elapsed() < Duration::from_secs(CONTAINER_UPDATES_CACHE_TTL_SECS) {
                    return (
                        [(axum::http::header::CACHE_CONTROL, "no-store")],
                        Json(cached.clone()),
                    )
                        .into_response();
                }
            }
        }
    }

    let containers = match docker
        .list_containers(Some(ListContainersOptions::<String> {
            all: true,
            ..Default::default()
        }))
        .await
    {
        Ok(c) => c,
        Err(e) => return docker_error(format!("Docker error: {e}")),
    };

    let images = match docker
        .list_images(Some(ListImagesOptions::<String> {
            all: true,
            ..Default::default()
        }))
        .await
    {
        Ok(imgs) => imgs,
        Err(e) => return docker_error(format!("Docker error: {e}")),
    };

    let mut image_id_to_digests: HashMap<String, Vec<String>> = HashMap::new();
    let mut tag_to_image_id: HashMap<String, String> = HashMap::new();
    for img in images {
        let Ok(val) = serde_json::to_value(&img) else {
            continue;
        };
        let img_id = val
            .get("Id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if img_id.is_empty() {
            continue;
        }
        if let Some(tags) = val.get("RepoTags").and_then(|v| v.as_array()) {
            for tag in tags.iter().filter_map(|t| t.as_str()) {
                if !tag.is_empty() && tag != "<none>:<none>" {
                    tag_to_image_id.insert(tag.to_string(), img_id.clone());
                }
            }
        }
        if let Some(digests) = val.get("RepoDigests").and_then(|v| v.as_array()) {
            let parsed: Vec<String> = digests
                .iter()
                .filter_map(|d| d.as_str())
                .filter_map(extract_repo_digest)
                .collect();
            if !parsed.is_empty() {
                image_id_to_digests.insert(img_id, parsed);
            }
        }
    }

    let mut targets: Vec<(String, String, String)> = Vec::new();
    let mut unique_images: HashSet<String> = HashSet::new();

    for c in containers {
        let id = c.id.unwrap_or_default();
        if id.is_empty() {
            continue;
        }
        let short_id: String = id.chars().take(12).collect();
        let name = c
            .names
            .as_ref()
            .and_then(|v| v.first())
            .map(|n| n.trim_start_matches('/').to_string())
            .unwrap_or(short_id);
        let stack = c
            .labels
            .as_ref()
            .and_then(|l| l.get("com.docker.compose.project"))
            .map(String::as_str);
        if is_system_container(&name, stack, &state.config) {
            continue;
        }
        let image = c.image.unwrap_or_default();
        let image_id = c.image_id.unwrap_or_default();

        let local_tag_id = tag_to_image_id
            .get(&image)
            .or_else(|| {
                if has_explicit_image_tag(&image) {
                    None
                } else {
                    tag_to_image_id.get(&format!("{image}:latest"))
                }
            })
            .map(String::as_str);
        let already_outdated_locally =
            matches!(local_tag_id, Some(tag_id) if !image_id.is_empty() && tag_id != image_id);

        if is_checkable_registry_image(&image)
            && !already_outdated_locally
            && image_id_to_digests.contains_key(&image_id)
        {
            unique_images.insert(image.clone());
        }
        targets.push((id, image, image_id));
    }

    let remote_results: HashMap<String, Result<String, String>> = stream::iter(unique_images)
        .map(|img| {
            let docker = docker.clone();
            async move {
                let res = match tokio::time::timeout(
                    Duration::from_secs(REGISTRY_INSPECT_TIMEOUT_SECS),
                    docker.inspect_registry_image(&img, None),
                )
                .await
                {
                    Ok(Ok(dist)) => {
                        let val = serde_json::to_value(&dist).unwrap_or_default();
                        extract_distribution_digest(&val)
                            .ok_or_else(|| "Missing manifest digest from registry.".to_string())
                    }
                    Ok(Err(e)) => Err(e.to_string()),
                    Err(_) => Err("Registry check timed out.".to_string()),
                };
                (img, res)
            }
        })
        .buffer_unordered(REGISTRY_INSPECT_CONCURRENCY)
        .collect()
        .await;

    let mut items: HashMap<String, ContainerUpdateStatus> = HashMap::new();
    let mut updates_available = 0usize;
    for (id, image, image_id) in targets {
        let local_tag_id = tag_to_image_id
            .get(&image)
            .or_else(|| {
                if has_explicit_image_tag(&image) {
                    None
                } else {
                    tag_to_image_id.get(&format!("{image}:latest"))
                }
            })
            .map(String::as_str);
        let local_digests = image_id_to_digests
            .get(&image_id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let status = evaluate_container_update_status(
            id.clone(),
            image.clone(),
            &image_id,
            local_tag_id,
            local_digests,
            remote_results.get(&image),
        );
        if status.update_available {
            updates_available += 1;
        }
        items.insert(id, status);
    }

    let resp = ContainerUpdatesResponse {
        checked_at: chrono::Utc::now().timestamp(),
        updates_available,
        items,
    };
    if let Ok(mut guard) = updates_cache_lock().lock() {
        *guard = Some((Instant::now(), resp.clone()));
    }

    (
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(resp),
    )
        .into_response()
}

#[derive(Deserialize, Debug, Clone)]
pub struct BulkContainerActionPayload {
    pub ids: Vec<String>,
    pub action: String,
}

fn normalize_bulk_container_ids(ids: &[String]) -> Result<Vec<String>, String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for raw in ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    if out.is_empty() {
        return Err("Select at least one container.".to_string());
    }
    if out.len() > 200 {
        return Err("Too many containers selected (max 200).".to_string());
    }
    Ok(out)
}

fn validate_bulk_container_action(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "start" => Ok("start"),
        "stop" => Ok("stop"),
        "restart" => Ok("restart"),
        "update" => Ok("update"),
        "delete" => Ok("delete"),
        other => Err(format!(
            "Invalid bulk container action '{other}'. Expected start, stop, restart, update, or delete."
        )),
    }
}

struct SingleUpdateResult {
    ok: bool,
    name: String,
    image: String,
    mode: &'static str,
    command: String,
    lines: Vec<String>,
    http_status: Option<StatusCode>,
    error: Option<String>,
}

async fn update_single_container_internal(
    state: &AppState,
    docker: &bollard::Docker,
    id: &str,
) -> SingleUpdateResult {
    let inspect = match docker.inspect_container(id, None).await {
        Ok(i) => i,
        Err(e) => {
            let msg = e.to_string();
            let status = if msg.contains("404") || msg.contains("No such container") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_GATEWAY
            };
            let err = format!("Failed to inspect container: {msg}");
            return SingleUpdateResult {
                ok: false,
                name: id.to_string(),
                image: String::new(),
                mode: "unknown",
                command: String::new(),
                lines: vec![format!("ERROR: {err}")],
                http_status: Some(status),
                error: Some(err),
            };
        }
    };

    let canonical_id = inspect.id.clone().unwrap_or_else(|| id.to_string());
    let name = inspect
        .name
        .as_deref()
        .unwrap_or(id)
        .trim_start_matches('/')
        .to_string();
    let labels = inspect
        .config
        .as_ref()
        .and_then(|c| c.labels.as_ref());
    let stack = labels
        .and_then(|l| l.get("com.docker.compose.project"))
        .cloned();
    let service = labels
        .and_then(|l| l.get("com.docker.compose.service"))
        .cloned();
    let image = inspect
        .config
        .as_ref()
        .and_then(|c| c.image.clone())
        .unwrap_or_default();

    if is_system_container(&name, stack.as_deref(), &state.config) {
        let err = format!(
            "Container '{name}' is a protected StackyDeck system container and cannot be updated here."
        );
        return SingleUpdateResult {
            ok: false,
            name,
            image,
            mode: "protected",
            command: String::new(),
            lines: vec![format!("ERROR: {err}")],
            http_status: Some(StatusCode::FORBIDDEN),
            error: Some(err),
        };
    }

    {
        let mut set = match UPDATING_CONTAINERS
            .get_or_init(|| Mutex::new(HashSet::new()))
            .lock()
        {
            Ok(g) => g,
            Err(_) => {
                let err = "Internal lock error.".to_string();
                return SingleUpdateResult {
                    ok: false,
                    name,
                    image,
                    mode: "unknown",
                    command: String::new(),
                    lines: vec![format!("ERROR: {err}")],
                    http_status: Some(StatusCode::BAD_GATEWAY),
                    error: Some(err),
                };
            }
        };
        if !set.insert(canonical_id.clone()) {
            let err = format!("Container '{name}' is already being updated.");
            return SingleUpdateResult {
                ok: false,
                name,
                image,
                mode: "busy",
                command: String::new(),
                lines: vec![format!("ERROR: {err}")],
                http_status: Some(StatusCode::CONFLICT),
                error: Some(err),
            };
        }
    }
    let _guard = ContainerUpdateGuard(canonical_id.clone());

    let managed_target = match (stack.as_deref(), service.as_deref()) {
        (Some(s), Some(svc))
            if crate::stacks::stack_name_regex().is_match(s)
                && !crate::stacks::is_system_stack(s)
                && is_valid_compose_service_name(svc) =>
        {
            let dir = crate::settings::effective_stacks_dir(state).join(s);
            if crate::stacks::find_compose_file(&dir).is_some() {
                Some((s.to_string(), svc.to_string(), dir))
            } else {
                None
            }
        }
        _ => None,
    };

    let mut lines: Vec<String> = Vec::new();
    let (ok, mode, command) = if let Some((stack_name, svc_name, stack_dir)) = managed_target {
        let cmd = format!(
            "docker compose -p {stack_name} pull {svc_name} && docker compose -p {stack_name} up -d --no-deps {svc_name}"
        );
        lines.push(format!("=== Stack: {stack_name} / Service: {svc_name} ==="));
        match crate::stacks::run_compose_cmd(state, &stack_dir, &stack_name, &["pull", &svc_name])
            .await
        {
            Ok(out) => {
                if !out.trim().is_empty() {
                    lines.push(out);
                }
                match crate::stacks::run_compose_cmd(
                    state,
                    &stack_dir,
                    &stack_name,
                    &["up", "-d", "--no-deps", &svc_name],
                )
                .await
                {
                    Ok(up_out) => {
                        if !up_out.trim().is_empty() {
                            lines.push(up_out);
                        }
                        lines.push(format!(
                            "Container '{name}' (service '{svc_name}') updated and restarted."
                        ));
                        (true, "compose", cmd)
                    }
                    Err(err) => {
                        lines.push(format!("ERROR: up failed: {err}"));
                        (false, "compose", cmd)
                    }
                }
            }
            Err(err) => {
                lines.push(format!("ERROR: pull failed: {err}"));
                (false, "compose", cmd)
            }
        }
    } else {
        let pullable = is_pullable_container_image(&image);
        let cmd = if pullable {
            format!("docker pull {image} && docker restart {name}")
        } else {
            format!("docker restart {name}")
        };
        lines.push(format!("=== Container: {name} ({image}) ==="));
        let mut pull_ok = true;
        if pullable {
            let (repo, tag) = crate::update::split_image_ref(&image);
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
                            lines.push(format!("ERROR: pull failed: {err}"));
                            pull_ok = false;
                            break;
                        }
                    }
                    Err(e) => {
                        lines.push(format!("ERROR: pull failed: {e}"));
                        pull_ok = false;
                        break;
                    }
                }
            }
            if pull_ok {
                lines.push(format!("Pulled {repo}:{tag}."));
            }
        } else {
            lines.push("Skipped image pull (local/digest-only image).".to_string());
        }

        if pull_ok {
            match docker
                .restart_container(&canonical_id, Some(RestartContainerOptions { t: 10 }))
                .await
            {
                Ok(_) => {
                    lines.push(format!(
                        "Restarted '{name}' (note: standalone containers keep their original image layer unless recreated via Compose)."
                    ));
                    (true, "standalone", cmd)
                }
                Err(e) => {
                    lines.push(format!("ERROR: restart failed: {e}"));
                    (false, "standalone", cmd)
                }
            }
        } else {
            (false, "standalone", cmd)
        }
    };

    SingleUpdateResult {
        ok,
        name,
        image,
        mode,
        command,
        lines,
        http_status: None,
        error: None,
    }
}

pub async fn update_container(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let Some(docker) = state.docker.as_ref() else {
        return docker_error("Docker daemon unavailable.");
    };

    if BULK_UPDATE_IN_PROGRESS.load(Ordering::SeqCst) {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": "A bulk container update is currently in progress."
            })),
        )
            .into_response();
    }

    let res = update_single_container_internal(&state, docker, &id).await;
    if let Some(status) = res.http_status {
        return (
            status,
            Json(serde_json::json!({
                "error": res.error.unwrap_or_else(|| "Container update failed.".to_string())
            })),
        )
            .into_response();
    }

    invalidate_container_updates_cache();

    Json(serde_json::json!({
        "ok": res.ok,
        "container": res.name,
        "image": res.image,
        "mode": res.mode,
        "command": res.command,
        "output": res.lines.join("\n"),
    }))
    .into_response()
}

pub async fn bulk_container_action(
    State(state): State<AppState>,
    Json(payload): Json<BulkContainerActionPayload>,
) -> Response {
    let action = match validate_bulk_container_action(&payload.action) {
        Ok(a) => a,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };
    let ids = match normalize_bulk_container_ids(&payload.ids) {
        Ok(v) => v,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };

    let Some(docker) = state.docker.as_ref() else {
        return docker_error("Docker daemon unavailable.");
    };

    let count = ids.len();
    let command = match action {
        "start" => format!("docker start <{count} container(s)>"),
        "stop" => format!("docker stop <{count} container(s)>"),
        "restart" => format!("docker restart <{count} container(s)>"),
        "delete" => format!("docker rm -f <{count} container(s)>"),
        "update" => format!("docker compose pull/up & docker pull/restart ({count} container(s))"),
        _ => String::new(),
    };

    let mut lines: Vec<String> = Vec::new();
    let mut succeeded: Vec<String> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    if action == "update" {
        if BULK_UPDATE_IN_PROGRESS
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": "A bulk container update is already in progress."
                })),
            )
                .into_response();
        }
        let _guard = FlagGuard(&BULK_UPDATE_IN_PROGRESS);

        for id in &ids {
            let res = update_single_container_internal(&state, docker, id).await;
            lines.extend(res.lines);
            if res.ok {
                succeeded.push(res.name);
            } else {
                errors.push(
                    res.error
                        .unwrap_or_else(|| format!("Failed to update container '{}'.", res.name)),
                );
            }
        }
        invalidate_container_updates_cache();
    } else {
        let config = &state.config;
        let results: Vec<(Option<String>, Option<String>, Option<String>, Vec<String>)> =
            stream::iter(ids.into_iter())
                .map(|id| {
                    let docker = docker.clone();
                    async move {
                        let mut item_lines = Vec::new();
                        let inspect = match docker.inspect_container(&id, None).await {
                            Ok(i) => i,
                            Err(e) => {
                                let msg = format!("[{id}] inspect failed: {e}");
                                item_lines.push(format!("ERROR: {msg}"));
                                return (None, None, Some(msg), item_lines);
                            }
                        };
                        let name = inspect
                            .name
                            .as_deref()
                            .unwrap_or(&id)
                            .trim_start_matches('/')
                            .to_string();
                        let stack = inspect
                            .config
                            .as_ref()
                            .and_then(|c| c.labels.as_ref())
                            .and_then(|l| l.get("com.docker.compose.project"))
                            .map(String::as_str);
                        if is_system_container(&name, stack, config) {
                            let msg = format!(
                                "Container '{name}' is a protected StackyDeck system container (skipped)."
                            );
                            item_lines.push(format!("SKIPPED: {msg}"));
                            return (None, None, Some(msg), item_lines);
                        }
                        let running = inspect
                            .state
                            .as_ref()
                            .and_then(|s| s.running)
                            .unwrap_or(false);
                        match action {
                            "start" => {
                                if running {
                                    item_lines.push(format!("[{name}] Already running (skipped)."));
                                    (None, Some(name), None, item_lines)
                                } else {
                                    match docker.start_container::<String>(&id, None).await {
                                        Ok(_) => {
                                            item_lines.push(format!("[{name}] Started."));
                                            (Some(name), None, None, item_lines)
                                        }
                                        Err(e) => {
                                            let msg = format!("[{name}] start failed: {e}");
                                            item_lines.push(format!("ERROR: {msg}"));
                                            (None, None, Some(msg), item_lines)
                                        }
                                    }
                                }
                            }
                            "stop" => {
                                if !running {
                                    item_lines.push(format!("[{name}] Already stopped (skipped)."));
                                    (None, Some(name), None, item_lines)
                                } else {
                                    match docker
                                        .stop_container(&id, Some(StopContainerOptions { t: 10 }))
                                        .await
                                    {
                                        Ok(_) => {
                                            item_lines.push(format!("[{name}] Stopped."));
                                            (Some(name), None, None, item_lines)
                                        }
                                        Err(e) => {
                                            let msg = format!("[{name}] stop failed: {e}");
                                            item_lines.push(format!("ERROR: {msg}"));
                                            (None, None, Some(msg), item_lines)
                                        }
                                    }
                                }
                            }
                            "restart" => {
                                match docker
                                    .restart_container(&id, Some(RestartContainerOptions { t: 10 }))
                                    .await
                                {
                                    Ok(_) => {
                                        item_lines.push(format!("[{name}] Restarted."));
                                        (Some(name), None, None, item_lines)
                                    }
                                    Err(e) => {
                                        let msg = format!("[{name}] restart failed: {e}");
                                        item_lines.push(format!("ERROR: {msg}"));
                                        (None, None, Some(msg), item_lines)
                                    }
                                }
                            }
                            "delete" => {
                                match docker
                                    .remove_container(
                                        &id,
                                        Some(RemoveContainerOptions {
                                            force: true,
                                            ..Default::default()
                                        }),
                                    )
                                    .await
                                {
                                    Ok(_) => {
                                        item_lines.push(format!("[{name}] Removed."));
                                        (Some(name), None, None, item_lines)
                                    }
                                    Err(e) => {
                                        let msg = format!("[{name}] delete failed: {e}");
                                        item_lines.push(format!("ERROR: {msg}"));
                                        (None, None, Some(msg), item_lines)
                                    }
                                }
                            }
                            _ => (None, None, Some("Unsupported action.".to_string()), item_lines),
                        }
                    }
                })
                .buffered(4)
                .collect()
                .await;

        for (ok_name, skip_name, err_msg, item_lines) in results {
            lines.extend(item_lines);
            if let Some(n) = ok_name {
                succeeded.push(n);
            }
            if let Some(n) = skip_name {
                skipped.push(n);
            }
            if let Some(e) = err_msg {
                errors.push(e);
            }
        }
    }

    lines.push(String::new());
    lines.push(format!(
        "Summary: Succeeded: {} | Skipped: {} | Errors: {}",
        succeeded.len(),
        skipped.len(),
        errors.len()
    ));

    Json(serde_json::json!({
        "ok": errors.is_empty(),
        "action": action,
        "command": command,
        "succeeded": succeeded,
        "skipped": skipped,
        "errors": errors,
        "output": lines.join("\n"),
    }))
    .into_response()
}

pub async fn prune_docker(
    State(state): State<AppState>,
    payload: Option<Json<PrunePayload>>,
) -> Response {
    let raw_opts = payload.map(|Json(p)| p).unwrap_or_default();
    let opts = match normalize_prune_options(&raw_opts) {
        Ok(o) => o,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };

    if PRUNE_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": "A Docker prune operation is already in progress."
            })),
        )
            .into_response();
    }
    let _guard = FlagGuard(&PRUNE_IN_PROGRESS);

    let Some(docker) = state.docker.as_ref() else {
        return docker_error("Docker daemon unavailable.");
    };

    let command = format_prune_command(&opts);
    let mut lines: Vec<String> = Vec::new();
    let mut total_reclaimed: u64 = 0;
    let mut containers_deleted: usize = 0;
    let mut images_deleted: usize = 0;
    let mut volumes_deleted: usize = 0;
    let mut networks_deleted: usize = 0;

    if opts.containers {
        match docker
            .prune_containers(None::<PruneContainersOptions<String>>)
            .await
        {
            Ok(res) => {
                let deleted = res.containers_deleted.unwrap_or_default();
                let reclaimed = res.space_reclaimed.unwrap_or(0).max(0) as u64;
                containers_deleted = deleted.len();
                total_reclaimed = total_reclaimed.saturating_add(reclaimed);
                lines.push(format!(
                    "Containers pruned: {} (reclaimed {})",
                    containers_deleted,
                    format_bytes_human(reclaimed)
                ));
                push_capped_lines(&mut lines, &deleted, 50);
            }
            Err(e) => return docker_error(format!("Failed to prune containers: {e}")),
        }
    }

    if opts.images {
        let mut filters: HashMap<String, Vec<String>> = HashMap::new();
        let dangling_val = if opts.all_unused_images {
            "false"
        } else {
            "true"
        };
        filters.insert("dangling".to_string(), vec![dangling_val.to_string()]);
        match docker
            .prune_images(Some(PruneImagesOptions { filters }))
            .await
        {
            Ok(res) => {
                let deleted_items = res.images_deleted.unwrap_or_default();
                let labels: Vec<String> = deleted_items
                    .into_iter()
                    .filter_map(|item| {
                        if let Some(untagged) = item.untagged {
                            Some(format!("untagged: {untagged}"))
                        } else {
                            item.deleted.map(|d| format!("deleted: {d}"))
                        }
                    })
                    .collect();
                let reclaimed = res.space_reclaimed.unwrap_or(0).max(0) as u64;
                images_deleted = labels.len();
                total_reclaimed = total_reclaimed.saturating_add(reclaimed);
                lines.push(format!(
                    "Images pruned: {} (reclaimed {})",
                    images_deleted,
                    format_bytes_human(reclaimed)
                ));
                push_capped_lines(&mut lines, &labels, 50);
            }
            Err(e) => return docker_error(format!("Failed to prune images: {e}")),
        }
    }

    if opts.volumes {
        let mut vol_filters: HashMap<String, Vec<String>> = HashMap::new();
        vol_filters.insert("all".to_string(), vec!["true".to_string()]);
        let vol_res = match docker
            .prune_volumes(Some(PruneVolumesOptions {
                filters: vol_filters,
            }))
            .await
        {
            Ok(r) => Ok(r),
            Err(_) => docker
                .prune_volumes(None::<PruneVolumesOptions<String>>)
                .await,
        };
        match vol_res {
            Ok(res) => {
                let deleted = res.volumes_deleted.unwrap_or_default();
                let reclaimed = res.space_reclaimed.unwrap_or(0).max(0) as u64;
                volumes_deleted = deleted.len();
                total_reclaimed = total_reclaimed.saturating_add(reclaimed);
                lines.push(format!(
                    "Volumes pruned: {} (reclaimed {})",
                    volumes_deleted,
                    format_bytes_human(reclaimed)
                ));
                push_capped_lines(&mut lines, &deleted, 50);
            }
            Err(e) => return docker_error(format!("Failed to prune volumes: {e}")),
        }
    }

    if opts.networks {
        match docker
            .prune_networks(None::<PruneNetworksOptions<String>>)
            .await
        {
            Ok(res) => {
                let deleted = res.networks_deleted.unwrap_or_default();
                networks_deleted = deleted.len();
                lines.push(format!("Networks pruned: {}", networks_deleted));
                push_capped_lines(&mut lines, &deleted, 50);
            }
            Err(e) => return docker_error(format!("Failed to prune networks: {e}")),
        }
    }

    lines.push(String::new());
    lines.push(format!(
        "Total space reclaimed: {}",
        format_bytes_human(total_reclaimed)
    ));

    Json(serde_json::json!({
        "ok": true,
        "command": command,
        "containers_deleted": containers_deleted,
        "images_deleted": images_deleted,
        "volumes_deleted": volumes_deleted,
        "networks_deleted": networks_deleted,
        "space_reclaimed_bytes": total_reclaimed,
        "output": lines.join("\n"),
    }))
    .into_response()
}

pub async fn prune_stack_docker(
    State(state): State<AppState>,
    Path(name): Path<String>,
    payload: Option<Json<PrunePayload>>,
) -> Response {
    if !crate::stacks::stack_name_regex().is_match(&name) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "Invalid stack name (letters, digits, '-' and '_', 1 to 64 characters)."
            })),
        )
            .into_response();
    }
    if crate::stacks::is_system_stack(&name) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": "Stack 'stackydeck' is a protected system stack and cannot be pruned."
            })),
        )
            .into_response();
    }

    let raw_opts = payload.map(|Json(p)| p).unwrap_or_default();
    let opts = match normalize_prune_options(&raw_opts) {
        Ok(o) => o,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };

    let dir = crate::settings::effective_stacks_dir(&state).join(&name);
    if !dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("Stack '{name}' not found.") })),
        )
            .into_response();
    }

    if PRUNE_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": "A Docker prune operation is already in progress."
            })),
        )
            .into_response();
    }
    let _guard = FlagGuard(&PRUNE_IN_PROGRESS);

    let Some(docker) = state.docker.as_ref() else {
        return docker_error("Docker daemon unavailable.");
    };

    // Collect stack image repositories and project labels before pruning containers
    let mut stack_repos: HashSet<String> = HashSet::new();
    if let Some(compose_path) = crate::stacks::find_compose_file(&dir) {
        if let Ok(yaml) = std::fs::read_to_string(&compose_path) {
            stack_repos.extend(extract_compose_image_repos(&yaml));
        }
    }

    let mut stack_container_image_ids: HashSet<String> = HashSet::new();
    let mut project_labels: Vec<String> = vec![name.clone()];
    let lower_name = name.to_ascii_lowercase();
    if lower_name != name {
        project_labels.push(lower_name);
    }

    if let Ok(all_containers) = docker
        .list_containers(Some(ListContainersOptions::<String> {
            all: true,
            ..Default::default()
        }))
        .await
    {
        for c in all_containers {
            if let Some(project) = c
                .labels
                .as_ref()
                .and_then(|l| l.get("com.docker.compose.project"))
            {
                if project.eq_ignore_ascii_case(&name) {
                    if !project_labels.contains(project) {
                        project_labels.push(project.clone());
                    }
                    if let Some(img_id) = c.image_id.as_deref() {
                        if !img_id.is_empty() {
                            stack_container_image_ids.insert(img_id.to_string());
                        }
                    }
                    if let Some(img) = c.image.as_deref() {
                        if let Some(repo) = extract_image_repo(img) {
                            stack_repos.insert(repo);
                        }
                    }
                }
            }
        }
    }

    let command = format_stack_prune_command(&name, &opts);
    let mut lines: Vec<String> = Vec::new();
    let mut total_reclaimed: u64 = 0;
    let mut containers_deleted: usize = 0;
    let mut images_deleted: usize = 0;
    let mut volumes_deleted: usize = 0;
    let mut networks_deleted: usize = 0;

    if opts.containers {
        let mut seen: HashSet<String> = HashSet::new();
        let mut deleted_all: Vec<String> = Vec::new();
        let mut reclaimed_all: u64 = 0;
        for lbl in &project_labels {
            let mut filters: HashMap<String, Vec<String>> = HashMap::new();
            filters.insert(
                "label".to_string(),
                vec![format!("com.docker.compose.project={lbl}")],
            );
            match docker
                .prune_containers(Some(PruneContainersOptions { filters }))
                .await
            {
                Ok(res) => {
                    for id in res.containers_deleted.unwrap_or_default() {
                        if seen.insert(id.clone()) {
                            deleted_all.push(id);
                        }
                    }
                    reclaimed_all =
                        reclaimed_all.saturating_add(res.space_reclaimed.unwrap_or(0).max(0) as u64);
                }
                Err(e) => {
                    return docker_error(format!(
                        "Failed to prune containers for stack '{name}': {e}"
                    ));
                }
            }
        }
        containers_deleted = deleted_all.len();
        total_reclaimed = total_reclaimed.saturating_add(reclaimed_all);
        lines.push(format!(
            "Containers pruned ({name}): {} (reclaimed {})",
            containers_deleted,
            format_bytes_human(reclaimed_all)
        ));
        push_capped_lines(&mut lines, &deleted_all, 50);
    }

    if opts.images {
        let mut in_use_image_ids: HashSet<String> = HashSet::new();
        match docker
            .list_containers(Some(ListContainersOptions::<String> {
                all: true,
                ..Default::default()
            }))
            .await
        {
            Ok(remaining) => {
                for c in remaining {
                    if let Some(img_id) = c.image_id {
                        if !img_id.is_empty() {
                            in_use_image_ids.insert(img_id);
                        }
                    }
                }
            }
            Err(e) => {
                return docker_error(format!(
                    "Failed to inspect remaining containers for stack '{name}': {e}"
                ));
            }
        }

        match docker
            .list_images(Some(ListImagesOptions::<String> {
                all: false,
                ..Default::default()
            }))
            .await
        {
            Ok(images) => {
                let mut labels: Vec<String> = Vec::new();
                let mut img_reclaimed: u64 = 0;
                for img in images {
                    let Ok(val) = serde_json::to_value(&img) else {
                        continue;
                    };
                    let img_id = val
                        .get("Id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if img_id.is_empty() || in_use_image_ids.contains(&img_id) {
                        continue;
                    }
                    let img_size = val.get("Size").and_then(|v| v.as_i64()).unwrap_or(0);
                    let valid_tags: Vec<&str> = val
                        .get("RepoTags")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|t| t.as_str())
                                .filter(|t| !t.is_empty() && *t != "<none>:<none>")
                                .collect()
                        })
                        .unwrap_or_default();
                    let is_dangling = valid_tags.is_empty();
                    if !opts.all_unused_images && !is_dangling {
                        continue;
                    }

                    let repo_digests: Vec<&str> = val
                        .get("RepoDigests")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().filter_map(|d| d.as_str()).collect())
                        .unwrap_or_default();

                    let matches_stack = stack_container_image_ids.contains(&img_id)
                        || valid_tags
                            .iter()
                            .filter_map(|tag| extract_image_repo(tag))
                            .any(|repo| stack_repos.contains(&repo))
                        || repo_digests
                            .iter()
                            .filter_map(|d| extract_image_repo(d))
                            .any(|repo| stack_repos.contains(&repo));

                    if !matches_stack {
                        continue;
                    }

                    if let Ok(items) = docker
                        .remove_image(&img_id, Some(RemoveImageOptions::default()), None)
                        .await
                    {
                        let mut deleted_any = false;
                        for item in items {
                            if let Some(untagged) = item.untagged {
                                labels.push(format!("untagged: {untagged}"));
                            } else if let Some(deleted) = item.deleted {
                                deleted_any = true;
                                labels.push(format!("deleted: {deleted}"));
                            }
                        }
                        if deleted_any {
                            img_reclaimed =
                                img_reclaimed.saturating_add(img_size.max(0) as u64);
                        }
                    }
                }
                images_deleted = labels.len();
                total_reclaimed = total_reclaimed.saturating_add(img_reclaimed);
                lines.push(format!(
                    "Images pruned ({name}): {} (reclaimed {})",
                    images_deleted,
                    format_bytes_human(img_reclaimed)
                ));
                push_capped_lines(&mut lines, &labels, 50);
            }
            Err(e) => {
                return docker_error(format!(
                    "Failed to list images for stack '{name}': {e}"
                ));
            }
        }
    }

    if opts.volumes {
        let mut seen: HashSet<String> = HashSet::new();
        let mut deleted_all: Vec<String> = Vec::new();
        let mut reclaimed_all: u64 = 0;
        for lbl in &project_labels {
            let label_filter = format!("com.docker.compose.project={lbl}");
            let mut vol_filters_all: HashMap<String, Vec<String>> = HashMap::new();
            vol_filters_all.insert("label".to_string(), vec![label_filter.clone()]);
            vol_filters_all.insert("all".to_string(), vec!["true".to_string()]);
            let vol_res = match docker
                .prune_volumes(Some(PruneVolumesOptions {
                    filters: vol_filters_all,
                }))
                .await
            {
                Ok(r) => Ok(r),
                Err(_) => {
                    let mut vol_filters_fallback: HashMap<String, Vec<String>> = HashMap::new();
                    vol_filters_fallback.insert("label".to_string(), vec![label_filter]);
                    docker
                        .prune_volumes(Some(PruneVolumesOptions {
                            filters: vol_filters_fallback,
                        }))
                        .await
                }
            };
            match vol_res {
                Ok(res) => {
                    for vol in res.volumes_deleted.unwrap_or_default() {
                        if seen.insert(vol.clone()) {
                            deleted_all.push(vol);
                        }
                    }
                    reclaimed_all =
                        reclaimed_all.saturating_add(res.space_reclaimed.unwrap_or(0).max(0) as u64);
                }
                Err(e) => {
                    return docker_error(format!(
                        "Failed to prune volumes for stack '{name}': {e}"
                    ));
                }
            }
        }
        volumes_deleted = deleted_all.len();
        total_reclaimed = total_reclaimed.saturating_add(reclaimed_all);
        lines.push(format!(
            "Volumes pruned ({name}): {} (reclaimed {})",
            volumes_deleted,
            format_bytes_human(reclaimed_all)
        ));
        push_capped_lines(&mut lines, &deleted_all, 50);
    }

    if opts.networks {
        let mut seen: HashSet<String> = HashSet::new();
        let mut deleted_all: Vec<String> = Vec::new();
        for lbl in &project_labels {
            let mut filters: HashMap<String, Vec<String>> = HashMap::new();
            filters.insert(
                "label".to_string(),
                vec![format!("com.docker.compose.project={lbl}")],
            );
            match docker
                .prune_networks(Some(PruneNetworksOptions { filters }))
                .await
            {
                Ok(res) => {
                    for net in res.networks_deleted.unwrap_or_default() {
                        if seen.insert(net.clone()) {
                            deleted_all.push(net);
                        }
                    }
                }
                Err(e) => {
                    return docker_error(format!(
                        "Failed to prune networks for stack '{name}': {e}"
                    ));
                }
            }
        }
        networks_deleted = deleted_all.len();
        lines.push(format!("Networks pruned ({name}): {}", networks_deleted));
        push_capped_lines(&mut lines, &deleted_all, 50);
    }

    if containers_deleted > 0 || images_deleted > 0 {
        invalidate_container_updates_cache();
    }

    lines.push(String::new());
    lines.push(format!(
        "Total space reclaimed ({name}): {}",
        format_bytes_human(total_reclaimed)
    ));

    Json(serde_json::json!({
        "ok": true,
        "stack": name,
        "command": command,
        "containers_deleted": containers_deleted,
        "images_deleted": images_deleted,
        "volumes_deleted": volumes_deleted,
        "networks_deleted": networks_deleted,
        "space_reclaimed_bytes": total_reclaimed,
        "output": lines.join("\n"),
    }))
    .into_response()
}

pub async fn get_container_logs(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<LogsQuery>,
) -> Response {
    let trimmed_id = id.trim();
    if trimmed_id.is_empty() || trimmed_id.chars().any(|c| c.is_control()) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Invalid container ID." })),
        )
            .into_response();
    }

    let Some(docker) = state.docker.as_ref() else {
        return (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": "Docker daemon unavailable." })),
        )
            .into_response();
    };

    let tail = query
        .tail
        .as_deref()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .map(|n| n.clamp(10, 2000).to_string())
        .unwrap_or_else(|| "300".to_string());

    let mut stream = docker.logs(
        trimmed_id,
        Some(LogsOptions::<String> {
            follow: false,
            stdout: true,
            stderr: true,
            timestamps: true,
            tail,
            ..Default::default()
        }),
    );

    let mut output = String::new();
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(log) => output.push_str(&log.to_string()),
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "error": format!("Failed to read container logs: {e}")
                    })),
                )
                    .into_response();
            }
        }
    }

    const MAX_LOG_BYTES: usize = 200_000;
    if output.len() > MAX_LOG_BYTES {
        let mut start = output.len() - MAX_LOG_BYTES;
        while start < output.len() && !output.is_char_boundary(start) {
            start += 1;
        }
        output.drain(..start);
    }

    Json(serde_json::json!({
        "ok": true,
        "logs": output,
        "updated_at": chrono::Utc::now().timestamp(),
    }))
    .into_response()
}

pub async fn ws_container_logs(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<LogsQuery>,
) -> impl IntoResponse {
    let tail = query.tail.unwrap_or_else(|| "200".to_string());
    ws.on_upgrade(move |socket| handle_logs_ws(socket, state, id, tail))
}

async fn handle_logs_ws(mut socket: WebSocket, state: AppState, id: String, tail: String) {
    let Some(docker) = state.docker.as_ref() else {
        let _ = socket
            .send(Message::Text("Error: Docker daemon unavailable.\n".into()))
            .await;
        return;
    };

    let mut stream = docker.logs(
        &id,
        Some(LogsOptions::<String> {
            follow: true,
            stdout: true,
            stderr: true,
            timestamps: true,
            tail,
            ..Default::default()
        }),
    );

    loop {
        tokio::select! {
            chunk = stream.next() => {
                match chunk {
                    Some(Ok(log)) => {
                        let text = log.to_string();
                        if socket.send(Message::Text(text)).await.is_err() {
                            break;
                        }
                    }
                    Some(Err(e)) => {
                        let _ = socket.send(Message::Text(format!("\n[Logs error: {e}]\n"))).await;
                        break;
                    }
                    None => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None => break,
                    _ => {}
                }
            }
        }
    }
}

pub async fn ws_container_exec(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<ExecQuery>,
) -> impl IntoResponse {
    let shell = query.shell.unwrap_or_else(|| "auto".to_string());
    ws.on_upgrade(move |socket| handle_exec_ws(socket, state, id, shell))
}

async fn handle_exec_ws(mut socket: WebSocket, state: AppState, id: String, shell: String) {
    let Some(docker) = state.docker.clone() else {
        let _ = socket
            .send(Message::Text("Error: Docker daemon unavailable.\r\n".into()))
            .await;
        return;
    };

    if check_not_system_container(&docker, &id, &state.config)
        .await
        .is_err()
    {
        let _ = socket
            .send(Message::Text(
                "\r\n[Protected StackyDeck system container: interactive terminal disabled]\r\n"
                    .into(),
            ))
            .await;
        return;
    }

    let cmd: Vec<String> = match shell.as_str() {
        "/bin/bash" | "bash" => vec!["/bin/bash".into()],
        "/bin/sh" | "sh" => vec!["/bin/sh".into()],
        "/bin/ash" | "ash" => vec!["/bin/ash".into()],
        _ => vec![
            "/bin/sh".into(),
            "-c".into(),
            "if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi".into(),
        ],
    };

    let exec = match docker
        .create_exec(
            &id,
            CreateExecOptions {
                attach_stdin: Some(true),
                attach_stdout: Some(true),
                attach_stderr: Some(true),
                tty: Some(true),
                env: Some(vec!["TERM=xterm-256color".to_string()]),
                cmd: Some(cmd),
                ..Default::default()
            },
        )
        .await
    {
        Ok(e) => e,
        Err(e) => {
            let _ = socket
                .send(Message::Text(format!(
                    "\r\n[Failed to open terminal: {e}]\r\n"
                )))
                .await;
            return;
        }
    };

    let exec_id = exec.id;
    let started = match docker
        .start_exec(
            &exec_id,
            Some(StartExecOptions {
                detach: false,
                ..Default::default()
            }),
        )
        .await
    {
        Ok(s) => s,
        Err(e) => {
            let _ = socket
                .send(Message::Text(format!(
                    "\r\n[Failed to start terminal: {e}]\r\n"
                )))
                .await;
            return;
        }
    };

    let StartExecResults::Attached {
        mut output,
        mut input,
    } = started
    else {
        return;
    };

    loop {
        tokio::select! {
            out_chunk = output.next() => {
                match out_chunk {
                    Some(Ok(log)) => {
                        let bytes = log.into_bytes().to_vec();
                        let text = String::from_utf8_lossy(&bytes).to_string();
                        if socket.send(Message::Text(text)).await.is_err() {
                            break;
                        }
                    }
                    Some(Err(_)) | None => break,
                }
            }
            ws_msg = socket.recv() => {
                match ws_msg {
                    Some(Ok(Message::Text(txt))) => {
                        // Intercept JSON resize control messages
                        if txt.starts_with('{') {
                            if let Ok(resize) = serde_json::from_str::<ResizeMsg>(&txt) {
                                if resize.kind == "resize" && resize.cols > 0 && resize.rows > 0 {
                                    let _ = docker
                                        .resize_exec(
                                            &exec_id,
                                            ResizeExecOptions {
                                                height: resize.rows,
                                                width: resize.cols,
                                            },
                                        )
                                        .await;
                                    continue;
                                }
                            }
                        }
                        if input.write_all(txt.as_bytes()).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if input.write_all(&bin).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    _ => {}
                }
            }
        }
    }
}

/// Runs a non-interactive command inside a named container and returns (exit_code, combined_output).
pub async fn exec_in_container(
    docker: &bollard::Docker,
    container: &str,
    cmd: Vec<String>,
) -> Result<(i64, String), String> {
    let exec = docker
        .create_exec(
            container,
            CreateExecOptions {
                attach_stdout: Some(true),
                attach_stderr: Some(true),
                cmd: Some(cmd),
                ..Default::default()
            },
        )
        .await
        .map_err(|e| format!("create_exec ({container}): {e}"))?;

    let exec_id = exec.id;
    let started = docker
        .start_exec(
            &exec_id,
            Some(StartExecOptions {
                detach: false,
                ..Default::default()
            }),
        )
        .await
        .map_err(|e| format!("start_exec ({container}): {e}"))?;

    let mut combined = String::new();
    if let StartExecResults::Attached { mut output, .. } = started {
        while let Some(chunk) = output.next().await {
            match chunk {
                Ok(log) => combined.push_str(&log.to_string()),
                Err(e) => combined.push_str(&format!("\n{e}")),
            }
        }
    }

    let inspect = docker
        .inspect_exec(&exec_id)
        .await
        .map_err(|e| format!("inspect_exec ({container}): {e}"))?;

    Ok((inspect.exit_code.unwrap_or(0), combined))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn test_config() -> crate::config::Config {
        crate::config::Config {
            listen_addr: "127.0.0.1:0".to_string(),
            data_dir: PathBuf::from("/tmp"),
            stacks_dir: PathBuf::from("/tmp"),
            configs_dir: PathBuf::from("/tmp"),
            data_root_dir: PathBuf::from("/tmp"),
            nginx_conf_dir: PathBuf::from("/tmp"),
            letsencrypt_dir: PathBuf::from("/tmp"),
            nginx_container: "stackydeck-nginx".to_string(),
            certbot_container: "stackydeck-certbot".to_string(),
            app_version: "0.2.0".to_string(),
            github_repo: "abobier/stackydeck".to_string(),
            admin_domain: None,
            admin_email: None,
            admin_password: None,
            jwt_secret: "0123456789abcdef0123456789abcdef".to_string(),
            cookie_secure: false,
            metrics_interval_secs: 5,
            metrics_retention_hours: 168,
        }
    }

    #[test]
    fn detects_protected_system_containers() {
        let cfg = test_config();
        assert!(is_system_container("stackydeck", None, &cfg));
        assert!(is_system_container("/stackydeck-nginx", None, &cfg));
        assert!(is_system_container("stackydeck-certbot", None, &cfg));
        assert!(is_system_container("stackydeck-updater", None, &cfg));
        assert!(is_system_container("custom-helper", Some("stackydeck"), &cfg));
        assert!(!is_system_container("uptime-kuma", Some("monitoring"), &cfg));
        assert!(!is_system_container("my-app", None, &cfg));
    }

    #[test]
    fn prune_options_defaults_and_validation() {
        let defaults = normalize_prune_options(&PrunePayload::default()).unwrap();
        assert_eq!(
            defaults,
            NormalizedPruneOptions {
                containers: true,
                images: true,
                all_unused_images: true,
                volumes: false,
                networks: false,
            }
        );

        let none_selected = PrunePayload {
            containers: Some(false),
            images: Some(false),
            all_unused_images: Some(false),
            volumes: Some(false),
            networks: Some(false),
        };
        assert!(normalize_prune_options(&none_selected).is_err());

        let volumes_only = PrunePayload {
            containers: Some(false),
            images: Some(false),
            all_unused_images: Some(false),
            volumes: Some(true),
            networks: Some(false),
        };
        assert!(normalize_prune_options(&volumes_only).is_ok());
    }

    #[test]
    fn formats_prune_command_and_bytes() {
        let opts = NormalizedPruneOptions {
            containers: true,
            images: true,
            all_unused_images: true,
            volumes: true,
            networks: true,
        };
        assert_eq!(
            format_prune_command(&opts),
            "docker container prune -f && docker image prune -a -f && docker volume prune -a -f && docker network prune -f"
        );

        let dangling_only = NormalizedPruneOptions {
            containers: false,
            images: true,
            all_unused_images: false,
            volumes: false,
            networks: false,
        };
        assert_eq!(format_prune_command(&dangling_only), "docker image prune -f");

        assert_eq!(format_bytes_human(0), "0 B");
        assert_eq!(format_bytes_human(512), "512 B");
        assert_eq!(format_bytes_human(1536), "1.50 KB");
        assert_eq!(format_bytes_human(5 * 1024 * 1024), "5.00 MB");
    }

    #[test]
    fn validates_pullable_container_images() {
        assert!(is_pullable_container_image("nginx:alpine"));
        assert!(is_pullable_container_image("ghcr.io/abobier/stackydeck:latest"));
        assert!(!is_pullable_container_image(""));
        assert!(!is_pullable_container_image("   "));
        assert!(!is_pullable_container_image("sha256:deadbeef"));
        assert!(!is_pullable_container_image("bad image:tag"));
    }

    #[test]
    fn extracts_digests_and_evaluates_container_updates() {
        assert!(is_checkable_registry_image("nginx:alpine"));
        assert!(!is_checkable_registry_image(
            "nginx@sha256:0123456789abcdef"
        ));
        assert!(!is_checkable_registry_image("sha256:deadbeef"));

        assert!(is_valid_compose_service_name("web-app_1.0"));
        assert!(!is_valid_compose_service_name(""));
        assert!(!is_valid_compose_service_name("-bad"));
        assert!(!is_valid_compose_service_name("bad service"));

        assert_eq!(
            extract_repo_digest("nginx@sha256:aaaa1111"),
            Some("sha256:aaaa1111".to_string())
        );
        assert_eq!(extract_repo_digest("nginx:latest"), None);

        let dist_upper = serde_json::json!({ "Descriptor": { "digest": "sha256:bbbb2222" } });
        assert_eq!(
            extract_distribution_digest(&dist_upper),
            Some("sha256:bbbb2222".to_string())
        );
        let dist_lower = serde_json::json!({ "descriptor": { "digest": "sha256:cccc3333" } });
        assert_eq!(
            extract_distribution_digest(&dist_lower),
            Some("sha256:cccc3333".to_string())
        );

        let local_updated = evaluate_container_update_status(
            "c1".to_string(),
            "nginx:alpine".to_string(),
            "sha256:old",
            Some("sha256:new"),
            &["sha256:1111".to_string()],
            None,
        );
        assert!(local_updated.update_available);
        assert_eq!(local_updated.status, "update_available");

        let up_to_date = evaluate_container_update_status(
            "c2".to_string(),
            "nginx:alpine".to_string(),
            "sha256:same",
            Some("sha256:same"),
            &["sha256:1111".to_string()],
            Some(&Ok("sha256:1111".to_string())),
        );
        assert!(!up_to_date.update_available);
        assert_eq!(up_to_date.status, "up_to_date");

        let remote_newer = evaluate_container_update_status(
            "c3".to_string(),
            "nginx:alpine".to_string(),
            "sha256:same",
            Some("sha256:same"),
            &["sha256:1111".to_string()],
            Some(&Ok("sha256:2222".to_string())),
        );
        assert!(remote_newer.update_available);
        assert_eq!(remote_newer.status, "update_available");
        assert_eq!(remote_newer.remote_digest.as_deref(), Some("sha256:2222"));

        let err_status = evaluate_container_update_status(
            "c4".to_string(),
            "private/app:latest".to_string(),
            "sha256:same",
            Some("sha256:same"),
            &["sha256:1111".to_string()],
            Some(&Err("unauthorized".to_string())),
        );
        assert!(!err_status.update_available);
        assert_eq!(err_status.status, "unknown");
        assert_eq!(err_status.error.as_deref(), Some("unauthorized"));
    }

    #[test]
    fn validates_bulk_container_payloads() {
        assert_eq!(validate_bulk_container_action("START"), Ok("start"));
        assert_eq!(validate_bulk_container_action(" stop "), Ok("stop"));
        assert_eq!(validate_bulk_container_action("restart"), Ok("restart"));
        assert_eq!(validate_bulk_container_action("update"), Ok("update"));
        assert_eq!(validate_bulk_container_action("delete"), Ok("delete"));
        assert!(validate_bulk_container_action("kill").is_err());

        assert!(normalize_bulk_container_ids(&[]).is_err());
        assert!(normalize_bulk_container_ids(&["   ".to_string()]).is_err());
        let deduped = normalize_bulk_container_ids(&[
            "abc".to_string(),
            "def".to_string(),
            " abc ".to_string(),
            "".to_string(),
        ])
        .unwrap();
        assert_eq!(deduped, vec!["abc", "def"]);

        let too_many: Vec<String> = (0..201).map(|i| format!("c{i}")).collect();
        assert!(normalize_bulk_container_ids(&too_many).is_err());
    }

    #[test]
    fn extracts_and_normalizes_image_repos_for_stack_prune() {
        assert_eq!(extract_image_repo("nginx:alpine").as_deref(), Some("nginx"));
        assert_eq!(
            extract_image_repo("docker.io/library/nginx:1.27").as_deref(),
            Some("nginx")
        );
        assert_eq!(
            extract_image_repo("index.docker.io/library/postgres:16-alpine").as_deref(),
            Some("postgres")
        );
        assert_eq!(
            extract_image_repo("ghcr.io/abobier/stackydeck:latest").as_deref(),
            Some("ghcr.io/abobier/stackydeck")
        );
        assert_eq!(
            extract_image_repo("registry:5000/org/app:v1").as_deref(),
            Some("registry:5000/org/app")
        );
        assert_eq!(
            extract_image_repo("registry:5000/org/app").as_deref(),
            Some("registry:5000/org/app")
        );
        assert_eq!(
            extract_image_repo("ghcr.io/org/app@sha256:abcdef").as_deref(),
            Some("ghcr.io/org/app")
        );
        assert!(extract_image_repo("").is_none());
        assert!(extract_image_repo("<none>:<none>").is_none());
        assert!(extract_image_repo("sha256:deadbeef").is_none());
        assert!(extract_image_repo("ghcr.io/org/${APP_IMG}:latest").is_none());
        assert!(extract_image_repo("bad image:tag").is_none());
    }

    #[test]
    fn extracts_compose_image_repos_from_yaml() {
        let yaml = r#"
services:
  web:
    image: docker.io/library/nginx:1.27-alpine
  api:
    image: ghcr.io/abobier/my-api:v2
  local:
    build: .
  dynamic:
    image: ${CUSTOM_IMAGE}
"#;
        let repos = extract_compose_image_repos(yaml);
        assert!(repos.contains("nginx"));
        assert!(repos.contains("ghcr.io/abobier/my-api"));
        assert_eq!(repos.len(), 2);
    }

    #[test]
    fn formats_stack_prune_command_variants() {
        let all_opts = NormalizedPruneOptions {
            containers: true,
            images: true,
            all_unused_images: true,
            volumes: true,
            networks: true,
        };
        assert_eq!(
            format_stack_prune_command("demo", &all_opts),
            "docker container prune -f --filter label=com.docker.compose.project=demo && docker image prune -a -f # stack:demo && docker volume prune -a -f --filter label=com.docker.compose.project=demo && docker network prune -f --filter label=com.docker.compose.project=demo"
        );

        let dangling_only = NormalizedPruneOptions {
            containers: false,
            images: true,
            all_unused_images: false,
            volumes: false,
            networks: false,
        };
        assert_eq!(
            format_stack_prune_command("demo", &dangling_only),
            "docker image prune -f # stack:demo"
        );
    }
}
