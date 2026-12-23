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
    ListContainersOptions, LogsOptions, MemoryStatsStats, RemoveContainerOptions,
    RestartContainerOptions, StatsOptions, StopContainerOptions,
};
use bollard::exec::{CreateExecOptions, ResizeExecOptions, StartExecOptions, StartExecResults};
use futures_util::future::join_all;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tokio::io::AsyncWriteExt;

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
}
