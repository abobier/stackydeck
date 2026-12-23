use crate::docker_run_parser::convert_docker_run;
use crate::state::AppState;
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, State,
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use bollard::container::ListContainersOptions;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::OnceLock;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[derive(Serialize)]
pub struct StackSummary {
    pub name: String,
    pub path: String,
    pub compose_file: String,
    pub status: String,
    pub running_containers: usize,
    pub total_containers: usize,
}

#[derive(Serialize)]
pub struct StackDetail {
    pub name: String,
    pub compose_file: String,
    pub compose_yaml: String,
    pub env_content: String,
    pub status: String,
    pub running_containers: usize,
    pub total_containers: usize,
}

#[derive(Deserialize)]
pub struct SaveStackPayload {
    pub compose_yaml: String,
    pub env_content: Option<String>,
}

#[derive(Deserialize)]
pub struct StackProxyConfig {
    pub enabled: bool,
    pub domain: Option<String>,
    pub forward_host: Option<String>,
    pub forward_port: Option<u16>,
    pub websockets: Option<bool>,
}

#[derive(Deserialize)]
pub struct CreateStackPayload {
    pub name: String,
    pub compose_yaml: String,
    pub env_content: Option<String>,
    pub deploy: Option<bool>,
    pub proxy: Option<StackProxyConfig>,
}

#[derive(Deserialize)]
pub struct StackActionPayload {
    pub action: String, // up | down | restart | pull | update
}

#[derive(Deserialize)]
pub struct ConvertRunPayload {
    pub command: String,
}

fn stack_name_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$").unwrap())
}

fn validate_stack_name(name: &str) -> Result<(), Response> {
    if !stack_name_regex().is_match(name) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "Invalid stack name (letters, digits, '-' and '_', 1 to 64 characters)."
            })),
        )
            .into_response());
    }
    Ok(())
}

fn is_system_stack(name: &str) -> bool {
    name.eq_ignore_ascii_case("stackydeck")
}

fn check_not_system_stack(name: &str) -> Result<(), Response> {
    if is_system_stack(name) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": "Stack 'stackydeck' is a protected system stack and cannot be modified, stopped, or deleted."
            })),
        )
            .into_response());
    }
    Ok(())
}

fn parse_container_port(spec: &str) -> Option<u16> {
    let without_proto = spec.trim().split('/').next()?;
    let port_part = without_proto.rsplit(':').next()?;
    let first = port_part.split('-').next()?;
    first.parse::<u16>().ok().filter(|p| *p > 0)
}

fn extract_default_proxy_target(compose_yaml: &str, stack_name: &str) -> (String, u16) {
    let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(compose_yaml) else {
        return (stack_name.to_string(), 80);
    };
    let Some(services) = doc.get("services").and_then(|s| s.as_mapping()) else {
        return (stack_name.to_string(), 80);
    };

    let service_uses_proxy_net = |svc: &serde_yaml::Value| -> bool {
        match svc.get("networks") {
            Some(serde_yaml::Value::Sequence(seq)) => seq
                .iter()
                .any(|v| v.as_str() == Some("stackydeck-net")),
            Some(serde_yaml::Value::Mapping(map)) => map
                .keys()
                .any(|k| k.as_str() == Some("stackydeck-net")),
            _ => false,
        }
    };

    let chosen = services
        .iter()
        .find(|(_, svc)| service_uses_proxy_net(svc))
        .or_else(|| services.iter().next());

    let Some((svc_key, svc_val)) = chosen else {
        return (stack_name.to_string(), 80);
    };

    let host = svc_val
        .get("container_name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| svc_key.as_str().map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or(stack_name)
        .to_string();

    let mut port: Option<u16> = None;
    if let Some(ports) = svc_val.get("ports").and_then(|p| p.as_sequence()) {
        for p in ports {
            if let Some(s) = p.as_str() {
                if let Some(parsed) = parse_container_port(s) {
                    port = Some(parsed);
                    break;
                }
            } else if let Some(n) = p.as_u64() {
                if n > 0 && n <= u16::MAX as u64 {
                    port = Some(n as u16);
                    break;
                }
            } else if let Some(target) = p.get("target").and_then(|t| t.as_u64()) {
                if target > 0 && target <= u16::MAX as u64 {
                    port = Some(target as u16);
                    break;
                }
            }
        }
    }
    if port.is_none() {
        if let Some(expose) = svc_val.get("expose").and_then(|e| e.as_sequence()) {
            for e in expose {
                if let Some(s) = e.as_str() {
                    if let Some(parsed) = parse_container_port(s) {
                        port = Some(parsed);
                        break;
                    }
                } else if let Some(n) = e.as_u64() {
                    if n > 0 && n <= u16::MAX as u64 {
                        port = Some(n as u16);
                        break;
                    }
                }
            }
        }
    }

    (host, port.unwrap_or(80))
}

fn find_compose_file(dir: &PathBuf) -> Option<PathBuf> {
    for candidate in [
        "compose.yaml",
        "compose.yml",
        "docker-compose.yaml",
        "docker-compose.yml",
    ] {
        let p = dir.join(candidate);
        if p.exists() {
            return Some(p);
        }
    }
    None
}

async fn stack_container_counts(state: &AppState) -> HashMap<String, (usize, usize)> {
    let mut map: HashMap<String, (usize, usize)> = HashMap::new();
    let Some(docker) = state.docker.as_ref() else {
        return map;
    };
    if let Ok(list) = docker
        .list_containers(Some(ListContainersOptions::<String> {
            all: true,
            ..Default::default()
        }))
        .await
    {
        for c in list {
            if let Some(project) = c
                .labels
                .as_ref()
                .and_then(|l| l.get("com.docker.compose.project"))
            {
                let entry = map.entry(project.clone()).or_insert((0, 0));
                entry.1 += 1;
                if c.state.as_deref() == Some("running") {
                    entry.0 += 1;
                }
            }
        }
    }
    map
}

fn compute_status(running: usize, total: usize) -> String {
    if total == 0 {
        "inactive".to_string()
    } else if running == total {
        "running".to_string()
    } else if running > 0 {
        "partial".to_string()
    } else {
        "stopped".to_string()
    }
}

pub async fn list_stacks(State(state): State<AppState>) -> Response {
    let counts = stack_container_counts(&state).await;
    let mut stacks = Vec::new();

    let Ok(entries) = fs::read_dir(crate::settings::effective_stacks_dir(&state)) else {
        return Json(stacks).into_response();
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(String::from) else {
            continue;
        };
        if !stack_name_regex().is_match(&name) || is_system_stack(&name) {
            continue;
        }
        let compose_file = find_compose_file(&path)
            .and_then(|p| p.file_name().and_then(|f| f.to_str()).map(String::from))
            .unwrap_or_else(|| "compose.yaml".to_string());

        let (running, total) = counts.get(&name).copied().unwrap_or((0, 0));
        stacks.push(StackSummary {
            name: name.clone(),
            path: path.to_string_lossy().to_string(),
            compose_file,
            status: compute_status(running, total),
            running_containers: running,
            total_containers: total,
        });
    }

    stacks.sort_by(|a, b| a.name.cmp(&b.name));
    Json(stacks).into_response()
}

pub async fn get_stack(State(state): State<AppState>, Path(name): Path<String>) -> Response {
    if let Err(resp) = validate_stack_name(&name) {
        return resp;
    }

    let dir = crate::settings::effective_stacks_dir(&state).join(&name);
    if !dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Stack not found." })),
        )
            .into_response();
    }

    let compose_path = find_compose_file(&dir).unwrap_or_else(|| dir.join("compose.yaml"));
    let compose_file = compose_path
        .file_name()
        .and_then(|f| f.to_str())
        .unwrap_or("compose.yaml")
        .to_string();
    let compose_yaml = fs::read_to_string(&compose_path).unwrap_or_default();
    let env_content = fs::read_to_string(dir.join(".env")).unwrap_or_default();

    let counts = stack_container_counts(&state).await;
    let (running, total) = counts.get(&name).copied().unwrap_or((0, 0));

    Json(StackDetail {
        name,
        compose_file,
        compose_yaml,
        env_content,
        status: compute_status(running, total),
        running_containers: running,
        total_containers: total,
    })
    .into_response()
}

pub async fn create_stack(
    State(state): State<AppState>,
    Json(payload): Json<CreateStackPayload>,
) -> Response {
    let name = payload.name.trim().to_string();
    if let Err(resp) = validate_stack_name(&name) {
        return resp;
    }
    if let Err(resp) = check_not_system_stack(&name) {
        return resp;
    }
    if let Err(e) = serde_yaml::from_str::<serde_yaml::Value>(&payload.compose_yaml) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("Invalid YAML: {e}") })),
        )
            .into_response();
    }

    let dir = crate::settings::effective_stacks_dir(&state).join(&name);
    if dir.exists() {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "A stack with this name already exists." })),
        )
            .into_response();
    }

    if let Err(e) = fs::create_dir_all(&dir) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }

    if let Err(e) = fs::write(dir.join("compose.yaml"), &payload.compose_yaml) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }

    if let Some(env_str) = &payload.env_content {
        if !env_str.trim().is_empty() {
            let _ = fs::write(dir.join(".env"), env_str);
        }
    }

    let mut output = String::new();
    if payload.deploy.unwrap_or(false) {
        match run_compose_cmd(&state, &dir, &name, &["up", "-d", "--remove-orphans"]).await {
            Ok(out) => output = out,
            Err(err) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": err, "created": true })),
                )
                    .into_response();
            }
        }
    }

    // Automatically create an Nginx reverse proxy host when enabled (or by default when base domain is known)
    let base_domain = crate::settings::effective_base_domain(&state);
    let should_create_proxy = match &payload.proxy {
        Some(cfg) => cfg.enabled,
        None => base_domain.is_some(),
    };

    let mut proxy_host_created = None;
    let mut proxy_warning: Option<String> = None;

    if should_create_proxy {
        let (default_target, default_port) =
            extract_default_proxy_target(&payload.compose_yaml, &name);
        let cfg = payload.proxy.as_ref();
        let resolved_domain = cfg
            .and_then(|c| c.domain.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_lowercase())
            .or_else(|| base_domain.as_ref().map(|b| format!("{}.{}", name.to_lowercase(), b)));

        if let Some(domain) = resolved_domain {
            if crate::proxy::domain_exists(&state, &domain) {
                proxy_warning = Some(format!(
                    "Proxy host '{domain}' already exists and was left unchanged."
                ));
            } else {
                let forward_host = cfg
                    .and_then(|c| c.forward_host.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&default_target)
                    .to_string();
                let forward_port = cfg
                    .and_then(|c| c.forward_port)
                    .filter(|p| *p > 0)
                    .unwrap_or(default_port);
                let websockets = cfg.and_then(|c| c.websockets).unwrap_or(true);

                let proxy_payload = crate::proxy::ProxyHostPayload {
                    domains: vec![domain.clone()],
                    scheme: Some("http".to_string()),
                    forward_host,
                    forward_port,
                    force_ssl: Some(false),
                    websockets: Some(websockets),
                    client_max_body_size: Some("50m".to_string()),
                    custom_nginx: Some(String::new()),
                    enabled: Some(true),
                    ssl_email: crate::settings::effective_ssl_email(&state),
                    attach_container: None,
                };
                match crate::proxy::create_host_internal(&state, proxy_payload).await {
                    Ok(host) => proxy_host_created = Some(host),
                    Err(err) => {
                        tracing::warn!("Auto proxy creation failed for stack {name} ({domain}): {err}");
                        proxy_warning = Some(err);
                    }
                }
            }
        } else {
            proxy_warning = Some(
                "No domain provided for automatic Nginx proxy host creation.".to_string(),
            );
        }
    }

    (
        StatusCode::CREATED,
        Json(serde_json::json!({
            "ok": true,
            "name": name,
            "output": output,
            "proxy_host": proxy_host_created,
            "proxy_warning": proxy_warning,
        })),
    )
        .into_response()
}

pub async fn save_stack(
    State(state): State<AppState>,
    Path(name): Path<String>,
    Json(payload): Json<SaveStackPayload>,
) -> Response {
    if let Err(resp) = validate_stack_name(&name) {
        return resp;
    }
    if let Err(resp) = check_not_system_stack(&name) {
        return resp;
    }
    if let Err(e) = serde_yaml::from_str::<serde_yaml::Value>(&payload.compose_yaml) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("Invalid YAML: {e}") })),
        )
            .into_response();
    }

    let dir = crate::settings::effective_stacks_dir(&state).join(&name);
    if !dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Stack not found." })),
        )
            .into_response();
    }

    let compose_path = find_compose_file(&dir).unwrap_or_else(|| dir.join("compose.yaml"));
    if let Err(e) = fs::write(&compose_path, &payload.compose_yaml) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }

    if let Some(env_str) = &payload.env_content {
        let env_path = dir.join(".env");
        if env_str.trim().is_empty() {
            let _ = fs::remove_file(&env_path);
        } else if let Err(e) = fs::write(&env_path, env_str) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    }

    Json(serde_json::json!({ "ok": true })).into_response()
}

pub async fn delete_stack(State(state): State<AppState>, Path(name): Path<String>) -> Response {
    if let Err(resp) = validate_stack_name(&name) {
        return resp;
    }
    if let Err(resp) = check_not_system_stack(&name) {
        return resp;
    }
    let dir = crate::settings::effective_stacks_dir(&state).join(&name);
    if !dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Stack not found." })),
        )
            .into_response();
    }

    let _ = run_compose_cmd(&state, &dir, &name, &["down", "--remove-orphans"]).await;
    if let Err(e) = fs::remove_dir_all(&dir) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("Failed to remove directory: {e}") })),
        )
            .into_response();
    }

    Json(serde_json::json!({ "ok": true })).into_response()
}

pub async fn stack_action(
    State(state): State<AppState>,
    Path(name): Path<String>,
    Json(payload): Json<StackActionPayload>,
) -> Response {
    if let Err(resp) = validate_stack_name(&name) {
        return resp;
    }
    if let Err(resp) = check_not_system_stack(&name) {
        return resp;
    }
    let dir = crate::settings::effective_stacks_dir(&state).join(&name);
    if !dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Stack not found." })),
        )
            .into_response();
    }

    let result = match payload.action.as_str() {
        "up" => run_compose_cmd(&state, &dir, &name, &["up", "-d", "--remove-orphans"]).await,
        "down" => run_compose_cmd(&state, &dir, &name, &["down", "--remove-orphans"]).await,
        "restart" => run_compose_cmd(&state, &dir, &name, &["restart"]).await,
        "pull" => run_compose_cmd(&state, &dir, &name, &["pull"]).await,
        "update" => match run_compose_cmd(&state, &dir, &name, &["pull"]).await {
            Ok(pull_out) => match run_compose_cmd(&state, &dir, &name, &["up", "-d", "--remove-orphans"]).await {
                Ok(up_out) => Ok(format!("{pull_out}\n{up_out}")),
                Err(e) => Err(e),
            },
            Err(e) => Err(e),
        },
        other => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": format!("Unknown action: {other}") })),
            )
                .into_response();
        }
    };

    match result {
        Ok(output) => Json(serde_json::json!({ "ok": true, "output": output })).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
    }
}

pub async fn convert_run_endpoint(Json(payload): Json<ConvertRunPayload>) -> Response {
    match convert_docker_run(&payload.command) {
        Ok(res) => Json(serde_json::json!({
            "suggested_name": res.suggested_name,
            "compose_yaml": res.yaml,
            "warnings": res.warnings
        }))
        .into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

async fn run_compose_cmd(
    state: &AppState,
    dir: &PathBuf,
    project: &str,
    args: &[&str],
) -> Result<String, String> {
    let global_env = crate::settings::write_effective_global_env_file(state).ok();
    let stack_env = dir.join(".env");
    let mut cmd = Command::new("docker-compose");
    if let Some(ref global_path) = global_env {
        cmd.arg("--env-file").arg(global_path);
        if stack_env.is_file() {
            cmd.arg("--env-file").arg(&stack_env);
        }
    }
    cmd.arg("-p")
        .arg(project)
        .args(args)
        .current_dir(dir);

    let out = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to execute docker compose: {e}"))?;

    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    let combined = format!("{stdout}{stderr}").trim().to_string();

    if out.status.success() {
        Ok(combined)
    } else {
        Err(if combined.is_empty() {
            format!("docker compose failed (exit code {:?})", out.status.code())
        } else {
            combined
        })
    }
}

pub async fn ws_stack_logs(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> Response {
    if let Err(resp) = validate_stack_name(&name) {
        return resp;
    }
    let dir = crate::settings::effective_stacks_dir(&state).join(&name);
    if !dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Stack not found." })),
        )
            .into_response();
    }
    let global_env = crate::settings::write_effective_global_env_file(&state).ok();
    ws.on_upgrade(move |socket| handle_stack_logs_ws(socket, dir, name, global_env))
}

async fn handle_stack_logs_ws(
    mut socket: WebSocket,
    dir: PathBuf,
    name: String,
    global_env: Option<PathBuf>,
) {
    let mut cmd = Command::new("docker-compose");
    if let Some(ref global_path) = global_env {
        cmd.arg("--env-file").arg(global_path);
        let stack_env = dir.join(".env");
        if stack_env.is_file() {
            cmd.arg("--env-file").arg(&stack_env);
        }
    }
    let mut child = match cmd
        .args(["-p", &name, "logs", "-f", "--tail", "200", "--no-color"])
        .current_dir(&dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            let _ = socket
                .send(Message::Text(format!("Compose logs error: {e}\n")))
                .await;
            return;
        }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let mut out_lines = stdout.map(|s| BufReader::new(s).lines());
    let mut err_lines = stderr.map(|s| BufReader::new(s).lines());

    loop {
        if out_lines.is_none() && err_lines.is_none() {
            break;
        }
        tokio::select! {
            line = async {
                match out_lines.as_mut() {
                    Some(l) => l.next_line().await,
                    None => std::future::pending().await,
                }
            } => {
                match line {
                    Ok(Some(l)) => {
                        if socket.send(Message::Text(format!("{l}\n"))).await.is_err() {
                            break;
                        }
                    }
                    _ => {
                        out_lines = None;
                    }
                }
            }
            line = async {
                match err_lines.as_mut() {
                    Some(l) => l.next_line().await,
                    None => std::future::pending().await,
                }
            } => {
                match line {
                    Ok(Some(l)) => {
                        if socket.send(Message::Text(format!("{l}\n"))).await.is_err() {
                            break;
                        }
                    }
                    _ => {
                        err_lines = None;
                    }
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
    let _ = child.kill().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifies_protected_system_stack() {
        assert!(is_system_stack("stackydeck"));
        assert!(is_system_stack("StackyDeck"));
        assert!(!is_system_stack("my-app"));
    }

    #[test]
    fn extracts_default_proxy_target_from_compose() {
        let yaml = r#"
services:
  db:
    image: postgres:16-alpine
  web:
    container_name: my-web
    image: louislam/uptime-kuma:1
    ports:
      - "127.0.0.1:3005:3001"
    networks:
      - default
      - stackydeck-net
"#;
        assert_eq!(
            extract_default_proxy_target(yaml, "monitoring"),
            ("my-web".to_string(), 3001)
        );

        let yaml_expose = r#"
services:
  app:
    image: nginx:alpine
    expose:
      - "8080"
"#;
        assert_eq!(
            extract_default_proxy_target(yaml_expose, "demo"),
            ("app".to_string(), 8080)
        );
    }
}
