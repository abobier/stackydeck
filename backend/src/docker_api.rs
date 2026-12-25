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
use bollard::image::{CreateImageOptions, PruneImagesOptions};
use bollard::network::PruneNetworksOptions;
use bollard::volume::PruneVolumesOptions;
use futures_util::future::join_all;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::io::AsyncWriteExt;

static BULK_UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static PRUNE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct FlagGuard(&'static AtomicBool);

impl Drop for FlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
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
}
