use crate::docker_run_parser::convert_docker_run;
use crate::state::AppState;
use axum::{
    body::{Body, Bytes},
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, Query, State,
    },
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bollard::container::ListContainersOptions;
use futures_util::stream;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::OnceLock;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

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

#[derive(Deserialize, Default, Debug, Clone)]
pub struct StackActionOptions {
    pub remove_orphans: Option<bool>,
    pub force_recreate: Option<bool>,
    pub no_recreate: Option<bool>,
    pub build: Option<bool>,
    pub pull_always: Option<bool>,
    pub volumes: Option<bool>,
    pub rmi: Option<String>,
}

#[derive(Deserialize)]
pub struct StackActionPayload {
    pub action: String, // up | down | restart | pull | update
    #[serde(default)]
    pub options: StackActionOptions,
}

#[derive(Deserialize)]
pub struct ConvertRunPayload {
    pub command: String,
}

#[derive(Deserialize)]
pub struct ParseWizardPayload {
    pub compose_yaml: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct WizardPortDto {
    pub host: String,
    pub container: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct WizardVolumeDto {
    pub source: String,
    pub target: String,
    pub readonly: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct WizardEnvDto {
    pub key: String,
    pub value: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct WizardServiceDto {
    pub name: String,
    pub container_name: String,
    pub image: String,
    pub restart: String,
    pub run_as_host_user: bool,
    pub attach_proxy_net: bool,
    pub extra_networks: Vec<String>,
    pub ports: Vec<WizardPortDto>,
    pub volumes: Vec<WizardVolumeDto>,
    pub env: Vec<WizardEnvDto>,
    pub command: String,
    pub depends_on: Vec<String>,
    pub has_complex_depends_on: bool,
    pub extra_yaml: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct ParsedWizardCompose {
    pub services: Vec<WizardServiceDto>,
    pub extra_networks_yaml: String,
    pub extra_top_level_yaml: String,
    pub warnings: Vec<String>,
}

pub(crate) fn stack_name_regex() -> &'static Regex {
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

pub(crate) fn is_system_stack(name: &str) -> bool {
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

pub(crate) fn find_compose_file(dir: &PathBuf) -> Option<PathBuf> {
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

pub(crate) fn list_stack_names(state: &AppState) -> Vec<String> {
    let mut names = Vec::new();
    let Ok(entries) = fs::read_dir(crate::settings::effective_stacks_dir(state)) else {
        return names;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(String::from) else {
            continue;
        };
        if stack_name_regex().is_match(&name) && !is_system_stack(&name) {
            names.push(name);
        }
    }
    names.sort();
    names
}

pub(crate) async fn redeploy_stack_dir(state: &AppState, name: &str) -> Result<String, String> {
    if !stack_name_regex().is_match(name) {
        return Err("Invalid stack name.".to_string());
    }
    if is_system_stack(name) {
        return Err("System stack cannot be redeployed.".to_string());
    }
    let dir = crate::settings::effective_stacks_dir(state).join(name);
    if !dir.is_dir() {
        return Err("Stack directory not found.".to_string());
    }
    run_compose_cmd(state, &dir, name, &["up", "-d", "--remove-orphans"]).await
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
                let websockets = cfg.and_then(|c| c.websockets).unwrap_or(false);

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
                    fail2ban_enabled: None,
                    authelia_policy: None,
                    authelia_access: None,
                    authelia_bypass_paths: None,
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

fn build_compose_args(
    action: &str,
    opts: &StackActionOptions,
) -> Result<Vec<Vec<String>>, String> {
    match action {
        "up" => {
            let force_recreate = opts.force_recreate.unwrap_or(false);
            let no_recreate = opts.no_recreate.unwrap_or(false);
            if force_recreate && no_recreate {
                return Err(
                    "Options --force-recreate and --no-recreate cannot be used together."
                        .to_string(),
                );
            }
            let mut args = vec!["up".to_string(), "-d".to_string()];
            if opts.remove_orphans.unwrap_or(true) {
                args.push("--remove-orphans".to_string());
            }
            if force_recreate {
                args.push("--force-recreate".to_string());
            }
            if no_recreate {
                args.push("--no-recreate".to_string());
            }
            if opts.build.unwrap_or(false) {
                args.push("--build".to_string());
            }
            if opts.pull_always.unwrap_or(false) {
                args.push("--pull".to_string());
                args.push("always".to_string());
            }
            Ok(vec![args])
        }
        "down" => {
            let mut args = vec!["down".to_string()];
            if opts.remove_orphans.unwrap_or(true) {
                args.push("--remove-orphans".to_string());
            }
            if opts.volumes.unwrap_or(false) {
                args.push("--volumes".to_string());
            }
            if let Some(rmi_raw) = opts.rmi.as_deref() {
                let rmi = rmi_raw.trim().to_ascii_lowercase();
                match rmi.as_str() {
                    "" | "none" => {}
                    "local" | "all" => {
                        args.push("--rmi".to_string());
                        args.push(rmi);
                    }
                    _ => {
                        return Err(format!(
                            "Invalid rmi option '{rmi_raw}'. Expected 'none', 'local', or 'all'."
                        ));
                    }
                }
            }
            Ok(vec![args])
        }
        "restart" => Ok(vec![vec!["restart".to_string()]]),
        "pull" => Ok(vec![vec!["pull".to_string()]]),
        "update" => Ok(vec![
            vec!["pull".to_string()],
            vec![
                "up".to_string(),
                "-d".to_string(),
                "--remove-orphans".to_string(),
            ],
        ]),
        other => Err(format!("Unknown action: {other}")),
    }
}

fn format_compose_commands(steps: &[Vec<String>]) -> String {
    steps
        .iter()
        .map(|args| format!("docker compose {}", args.join(" ")))
        .collect::<Vec<_>>()
        .join(" && ")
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

    let steps = match build_compose_args(payload.action.as_str(), &payload.options) {
        Ok(s) => s,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": err })),
            )
                .into_response();
        }
    };
    let command_display = format_compose_commands(&steps);

    let mut outputs = Vec::new();
    for step in &steps {
        let arg_refs: Vec<&str> = step.iter().map(String::as_str).collect();
        match run_compose_cmd(&state, &dir, &name, &arg_refs).await {
            Ok(out) => {
                if !out.trim().is_empty() {
                    outputs.push(out);
                }
            }
            Err(err) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "error": err,
                        "command": command_display,
                    })),
                )
                    .into_response();
            }
        }
    }

    Json(serde_json::json!({
        "ok": true,
        "command": command_display,
        "output": outputs.join("\n"),
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct BulkStackActionPayload {
    pub names: Vec<String>,
    pub action: String, // up | down | restart | update | delete
}

fn normalize_bulk_stack_names(names: &[String]) -> Result<Vec<String>, String> {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for raw in names {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !stack_name_regex().is_match(trimmed) {
            return Err(format!("Invalid stack name: '{trimmed}'."));
        }
        if is_system_stack(trimmed) {
            return Err(format!(
                "Stack '{trimmed}' is a protected StackyDeck system stack."
            ));
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    if out.is_empty() {
        return Err("Select at least one stack.".to_string());
    }
    if out.len() > 100 {
        return Err("Too many stacks selected (max 100).".to_string());
    }
    Ok(out)
}

pub async fn bulk_stack_action(
    State(state): State<AppState>,
    Json(payload): Json<BulkStackActionPayload>,
) -> Response {
    let action = payload.action.trim().to_ascii_lowercase();
    if !matches!(action.as_str(), "up" | "down" | "restart" | "update" | "delete") {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!("Invalid bulk stack action '{action}'. Expected up, down, restart, update, or delete.")
            })),
        )
            .into_response();
    }

    let names = match normalize_bulk_stack_names(&payload.names) {
        Ok(v) => v,
        Err(msg) => {
            let status = if msg.contains("protected StackyDeck system stack") {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::BAD_REQUEST
            };
            return (status, Json(serde_json::json!({ "error": msg }))).into_response();
        }
    };

    let stacks_root = crate::settings::effective_stacks_dir(&state);
    let command = if action == "delete" {
        format!("docker compose down --remove-orphans && rm -rf <{} stack(s)>", names.len())
    } else {
        format!("docker compose {action} <{} stack(s)>", names.len())
    };

    let mut succeeded: Vec<String> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    let mut lines: Vec<String> = Vec::new();

    for name in &names {
        let dir = stacks_root.join(name);
        if !dir.is_dir() {
            let msg = format!("[stack:{name}] Stack directory not found.");
            lines.push(format!("ERROR: {msg}"));
            errors.push(msg);
            continue;
        }
        lines.push(format!("=== Stack: {name} ==="));
        if action == "delete" {
            let _ = run_compose_cmd(&state, &dir, name, &["down", "--remove-orphans"]).await;
            match fs::remove_dir_all(&dir) {
                Ok(_) => {
                    lines.push(format!("[stack:{name}] Deleted."));
                    succeeded.push(name.clone());
                }
                Err(e) => {
                    let msg = format!("[stack:{name}] Failed to remove directory: {e}");
                    lines.push(format!("ERROR: {msg}"));
                    errors.push(msg);
                }
            }
            continue;
        }

        let steps = match build_compose_args(&action, &StackActionOptions::default()) {
            Ok(s) => s,
            Err(err) => {
                let msg = format!("[stack:{name}] {err}");
                lines.push(format!("ERROR: {msg}"));
                errors.push(msg);
                continue;
            }
        };
        let mut stack_ok = true;
        for step in &steps {
            let arg_refs: Vec<&str> = step.iter().map(String::as_str).collect();
            match run_compose_cmd(&state, &dir, name, &arg_refs).await {
                Ok(out) => {
                    if !out.trim().is_empty() {
                        lines.push(out);
                    }
                }
                Err(err) => {
                    let msg = format!("[stack:{name}] {err}");
                    lines.push(format!("ERROR: {msg}"));
                    errors.push(msg);
                    stack_ok = false;
                    break;
                }
            }
        }
        if stack_ok {
            lines.push(format!("[stack:{name}] Action '{action}' completed."));
            succeeded.push(name.clone());
        }
    }

    lines.push(String::new());
    lines.push(format!(
        "Summary: Succeeded: {} | Errors: {}",
        succeeded.len(),
        errors.len()
    ));

    Json(serde_json::json!({
        "ok": errors.is_empty(),
        "action": action,
        "command": command,
        "succeeded": succeeded,
        "errors": errors,
        "output": lines.join("\n"),
    }))
    .into_response()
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

fn yaml_value_to_string(val: &serde_yaml::Value) -> String {
    match val {
        serde_yaml::Value::String(s) => s.clone(),
        serde_yaml::Value::Number(n) => n.to_string(),
        serde_yaml::Value::Bool(b) => b.to_string(),
        serde_yaml::Value::Null => String::new(),
        other => serde_yaml::to_string(other)
            .map(|s| s.trim().to_string())
            .unwrap_or_default(),
    }
}

fn serialize_yaml_mapping(map: &serde_yaml::Mapping) -> String {
    if map.is_empty() {
        return String::new();
    }
    let raw = serde_yaml::to_string(&serde_yaml::Value::Mapping(map.clone())).unwrap_or_default();
    let stripped = raw.strip_prefix("---\n").unwrap_or(&raw);
    stripped.trim_end().to_string()
}

fn is_empty_yaml_value(val: &serde_yaml::Value) -> bool {
    match val {
        serde_yaml::Value::Null => true,
        serde_yaml::Value::Mapping(m) => m.is_empty(),
        _ => false,
    }
}

fn parse_compose_for_wizard(compose_yaml: &str) -> Result<ParsedWizardCompose, String> {
    let doc: serde_yaml::Value =
        serde_yaml::from_str(compose_yaml).map_err(|e| format!("Invalid YAML: {e}"))?;

    let mut warnings: Vec<String> = Vec::new();
    let default_empty_service = || WizardServiceDto {
        name: "app".to_string(),
        container_name: String::new(),
        image: String::new(),
        restart: "unless-stopped".to_string(),
        run_as_host_user: false,
        attach_proxy_net: false,
        extra_networks: Vec::new(),
        ports: Vec::new(),
        volumes: Vec::new(),
        env: Vec::new(),
        command: String::new(),
        depends_on: Vec::new(),
        has_complex_depends_on: false,
        extra_yaml: String::new(),
    };

    if doc.is_null() {
        warnings.push("Empty Compose file: initialized with a blank 'app' service.".to_string());
        return Ok(ParsedWizardCompose {
            services: vec![default_empty_service()],
            extra_networks_yaml: String::new(),
            extra_top_level_yaml: String::new(),
            warnings,
        });
    }

    let Some(root_map) = doc.as_mapping() else {
        return Err("Invalid YAML: top-level document must be a mapping.".to_string());
    };

    let mut extra_networks_map = serde_yaml::Mapping::new();
    if let Some(serde_yaml::Value::Mapping(nets)) =
        root_map.get(serde_yaml::Value::String("networks".to_string()))
    {
        for (k, v) in nets {
            let key_str = yaml_value_to_string(k);
            if key_str != "stackydeck-net" {
                extra_networks_map.insert(k.clone(), v.clone());
            }
        }
    }

    let mut extra_top_level_map = serde_yaml::Mapping::new();
    for (k, v) in root_map {
        let key_str = yaml_value_to_string(k);
        if key_str != "services" && key_str != "networks" {
            extra_top_level_map.insert(k.clone(), v.clone());
        }
    }

    let mut services: Vec<WizardServiceDto> = Vec::new();
    let services_val = root_map.get(serde_yaml::Value::String("services".to_string()));
    if let Some(serde_yaml::Value::Mapping(svc_map)) = services_val {
        for (svc_key, svc_val) in svc_map {
            let svc_name = yaml_value_to_string(svc_key);
            let Some(props) = svc_val.as_mapping() else {
                warnings.push(format!(
                    "Service '{svc_name}' is not a mapping and was initialized blank."
                ));
                let mut blank = default_empty_service();
                blank.name = svc_name;
                services.push(blank);
                continue;
            };

            let mut container_name = String::new();
            let mut image = String::new();
            let mut restart = "no".to_string();
            let mut run_as_host_user = false;
            let mut attach_proxy_net = false;
            let mut extra_networks: Vec<String> = Vec::new();
            let mut ports: Vec<WizardPortDto> = Vec::new();
            let mut volumes: Vec<WizardVolumeDto> = Vec::new();
            let mut env: Vec<WizardEnvDto> = Vec::new();
            let mut command = String::new();
            let mut depends_on: Vec<String> = Vec::new();
            let mut has_complex_depends_on = false;
            let mut extra_map = serde_yaml::Mapping::new();

            for (k, v) in props {
                let key = yaml_value_to_string(k);
                match key.as_str() {
                    "container_name" => {
                        container_name = yaml_value_to_string(v).trim().to_string();
                    }
                    "image" => {
                        image = yaml_value_to_string(v).trim().to_string();
                    }
                    "restart" => {
                        let raw_restart = yaml_value_to_string(v).trim().to_string();
                        if matches!(
                            raw_restart.as_str(),
                            "unless-stopped" | "always" | "on-failure" | "no"
                        ) {
                            restart = raw_restart;
                        } else if !raw_restart.is_empty() {
                            warnings.push(format!(
                                "Service '{svc_name}': unknown restart policy '{raw_restart}', preserved in advanced YAML."
                            ));
                            extra_map.insert(k.clone(), v.clone());
                        }
                    }
                    "user" => {
                        let raw_user = yaml_value_to_string(v).trim().to_string();
                        if raw_user == "${UID}:${GID}" || raw_user == "${PUID}:${PGID}" {
                            run_as_host_user = true;
                        } else if !raw_user.is_empty() {
                            extra_map.insert(k.clone(), v.clone());
                        }
                    }
                    "command" => match v {
                        serde_yaml::Value::String(s) => {
                            command = s.trim().to_string();
                        }
                        serde_yaml::Value::Sequence(seq) => {
                            let parts: Vec<String> =
                                seq.iter().map(yaml_value_to_string).collect();
                            command = shell_words::join(parts);
                        }
                        serde_yaml::Value::Null => {}
                        other => {
                            command = yaml_value_to_string(other);
                        }
                    },
                    "ports" => {
                        if let serde_yaml::Value::Sequence(seq) = v {
                            for item in seq {
                                match item {
                                    serde_yaml::Value::String(s) => {
                                        let trimmed = s.trim();
                                        if trimmed.is_empty() {
                                            continue;
                                        }
                                        if let Some((host, container)) = trimmed.rsplit_once(':') {
                                            ports.push(WizardPortDto {
                                                host: host.trim().to_string(),
                                                container: container.trim().to_string(),
                                            });
                                        } else {
                                            ports.push(WizardPortDto {
                                                host: String::new(),
                                                container: trimmed.to_string(),
                                            });
                                        }
                                    }
                                    serde_yaml::Value::Number(n) => {
                                        ports.push(WizardPortDto {
                                            host: String::new(),
                                            container: n.to_string(),
                                        });
                                    }
                                    serde_yaml::Value::Mapping(m) => {
                                        let target = m
                                            .get(serde_yaml::Value::String("target".to_string()))
                                            .map(yaml_value_to_string)
                                            .unwrap_or_default();
                                        let published = m
                                            .get(serde_yaml::Value::String("published".to_string()))
                                            .map(yaml_value_to_string)
                                            .unwrap_or_default();
                                        let host_ip = m
                                            .get(serde_yaml::Value::String("host_ip".to_string()))
                                            .map(yaml_value_to_string)
                                            .unwrap_or_default();
                                        let protocol = m
                                            .get(serde_yaml::Value::String("protocol".to_string()))
                                            .map(yaml_value_to_string)
                                            .unwrap_or_default();
                                        let host = if !host_ip.is_empty() && !published.is_empty() {
                                            format!("{host_ip}:{published}")
                                        } else {
                                            published
                                        };
                                        let container = if !protocol.is_empty()
                                            && protocol != "tcp"
                                            && !target.is_empty()
                                        {
                                            format!("{target}/{protocol}")
                                        } else {
                                            target
                                        };
                                        if m.contains_key(serde_yaml::Value::String(
                                            "mode".to_string(),
                                        )) || m.contains_key(serde_yaml::Value::String(
                                            "app_protocol".to_string(),
                                        )) {
                                            warnings.push(format!(
                                                "Service '{svc_name}': long port syntax options were simplified to '{host}:{container}'."
                                            ));
                                        }
                                        ports.push(WizardPortDto { host, container });
                                    }
                                    _ => {
                                        warnings.push(format!(
                                            "Service '{svc_name}': unsupported port entry skipped."
                                        ));
                                    }
                                }
                            }
                        } else {
                            extra_map.insert(k.clone(), v.clone());
                        }
                    }
                    "volumes" => {
                        if let serde_yaml::Value::Sequence(seq) = v {
                            for item in seq {
                                match item {
                                    serde_yaml::Value::String(s) => {
                                        let trimmed = s.trim();
                                        if trimmed.is_empty() {
                                            continue;
                                        }
                                        let parts: Vec<&str> = trimmed.split(':').collect();
                                        match parts.as_slice() {
                                            [target] => volumes.push(WizardVolumeDto {
                                                source: String::new(),
                                                target: target.trim().to_string(),
                                                readonly: false,
                                            }),
                                            [a, b] => {
                                                let b_trim = b.trim();
                                                if b_trim == "ro" || b_trim == "rw" {
                                                    volumes.push(WizardVolumeDto {
                                                        source: String::new(),
                                                        target: a.trim().to_string(),
                                                        readonly: b_trim == "ro",
                                                    });
                                                } else {
                                                    volumes.push(WizardVolumeDto {
                                                        source: a.trim().to_string(),
                                                        target: b_trim.to_string(),
                                                        readonly: false,
                                                    });
                                                }
                                            }
                                            [source, target, opts] => {
                                                let ro =
                                                    opts.split(',').any(|o| o.trim() == "ro");
                                                let other_opts: Vec<&str> = opts
                                                    .split(',')
                                                    .map(str::trim)
                                                    .filter(|o| {
                                                        !o.is_empty() && *o != "ro" && *o != "rw"
                                                    })
                                                    .collect();
                                                if !other_opts.is_empty() {
                                                    warnings.push(format!(
                                                        "Service '{svc_name}': volume option(s) '{}' on '{}' were simplified.",
                                                        other_opts.join(","),
                                                        target.trim()
                                                    ));
                                                }
                                                volumes.push(WizardVolumeDto {
                                                    source: source.trim().to_string(),
                                                    target: target.trim().to_string(),
                                                    readonly: ro,
                                                });
                                            }
                                            _ => {
                                                warnings.push(format!(
                                                    "Service '{svc_name}': complex volume '{trimmed}' was simplified."
                                                ));
                                                volumes.push(WizardVolumeDto {
                                                    source: String::new(),
                                                    target: trimmed.to_string(),
                                                    readonly: false,
                                                });
                                            }
                                        }
                                    }
                                    serde_yaml::Value::Mapping(m) => {
                                        let source = m
                                            .get(serde_yaml::Value::String("source".to_string()))
                                            .map(yaml_value_to_string)
                                            .unwrap_or_default();
                                        let target = m
                                            .get(serde_yaml::Value::String("target".to_string()))
                                            .map(yaml_value_to_string)
                                            .unwrap_or_default();
                                        let readonly = m
                                            .get(serde_yaml::Value::String("read_only".to_string()))
                                            .and_then(|val| val.as_bool())
                                            .unwrap_or(false);
                                        if m.get(serde_yaml::Value::String("type".to_string()))
                                            .and_then(|val| val.as_str())
                                            == Some("tmpfs")
                                        {
                                            warnings.push(format!(
                                                "Service '{svc_name}': tmpfs volume '{target}' was simplified."
                                            ));
                                        }
                                        volumes.push(WizardVolumeDto {
                                            source,
                                            target,
                                            readonly,
                                        });
                                    }
                                    _ => {
                                        warnings.push(format!(
                                            "Service '{svc_name}': unsupported volume entry skipped."
                                        ));
                                    }
                                }
                            }
                        } else {
                            extra_map.insert(k.clone(), v.clone());
                        }
                    }
                    "environment" => match v {
                        serde_yaml::Value::Sequence(seq) => {
                            for item in seq {
                                let raw_env = yaml_value_to_string(item);
                                if let Some((ek, ev)) = raw_env.split_once('=') {
                                    env.push(WizardEnvDto {
                                        key: ek.trim().to_string(),
                                        value: ev.to_string(),
                                    });
                                } else if !raw_env.trim().is_empty() {
                                    env.push(WizardEnvDto {
                                        key: raw_env.trim().to_string(),
                                        value: String::new(),
                                    });
                                }
                            }
                        }
                        serde_yaml::Value::Mapping(map) => {
                            for (ek, ev) in map {
                                env.push(WizardEnvDto {
                                    key: yaml_value_to_string(ek).trim().to_string(),
                                    value: yaml_value_to_string(ev),
                                });
                            }
                        }
                        serde_yaml::Value::Null => {}
                        _ => {
                            extra_map.insert(k.clone(), v.clone());
                        }
                    },
                    "depends_on" => match v {
                        serde_yaml::Value::Sequence(seq) => {
                            for item in seq {
                                let dep = yaml_value_to_string(item).trim().to_string();
                                if !dep.is_empty() && !depends_on.contains(&dep) {
                                    depends_on.push(dep);
                                }
                            }
                        }
                        serde_yaml::Value::Mapping(map) => {
                            let is_complex = map.values().any(|val| !is_empty_yaml_value(val));
                            if is_complex {
                                has_complex_depends_on = true;
                                extra_map.insert(k.clone(), v.clone());
                            } else {
                                for dk in map.keys() {
                                    let dep = yaml_value_to_string(dk).trim().to_string();
                                    if !dep.is_empty() && !depends_on.contains(&dep) {
                                        depends_on.push(dep);
                                    }
                                }
                            }
                        }
                        serde_yaml::Value::Null => {}
                        _ => {
                            has_complex_depends_on = true;
                            extra_map.insert(k.clone(), v.clone());
                        }
                    },
                    "networks" => match v {
                        serde_yaml::Value::Sequence(seq) => {
                            for item in seq {
                                let net = yaml_value_to_string(item).trim().to_string();
                                if net == "stackydeck-net" {
                                    attach_proxy_net = true;
                                } else if !net.is_empty()
                                    && net != "default"
                                    && !extra_networks.contains(&net)
                                {
                                    extra_networks.push(net);
                                }
                            }
                        }
                        serde_yaml::Value::Mapping(map) => {
                            for (nk, nv) in map {
                                let net = yaml_value_to_string(nk).trim().to_string();
                                if !is_empty_yaml_value(nv) {
                                    warnings.push(format!(
                                        "Service '{svc_name}': custom network options on '{net}' were simplified."
                                    ));
                                }
                                if net == "stackydeck-net" {
                                    attach_proxy_net = true;
                                } else if !net.is_empty()
                                    && net != "default"
                                    && !extra_networks.contains(&net)
                                {
                                    extra_networks.push(net);
                                }
                            }
                        }
                        serde_yaml::Value::Null => {}
                        _ => {
                            extra_map.insert(k.clone(), v.clone());
                        }
                    },
                    _ => {
                        extra_map.insert(k.clone(), v.clone());
                    }
                }
            }

            services.push(WizardServiceDto {
                name: svc_name,
                container_name,
                image,
                restart,
                run_as_host_user,
                attach_proxy_net,
                extra_networks,
                ports,
                volumes,
                env,
                command,
                depends_on,
                has_complex_depends_on,
                extra_yaml: serialize_yaml_mapping(&extra_map),
            });
        }
    }

    if services.is_empty() {
        warnings.push("No services found in Compose file: initialized with a blank 'app' service.".to_string());
        services.push(default_empty_service());
    }

    Ok(ParsedWizardCompose {
        services,
        extra_networks_yaml: serialize_yaml_mapping(&extra_networks_map),
        extra_top_level_yaml: serialize_yaml_mapping(&extra_top_level_map),
        warnings,
    })
}

pub async fn parse_wizard_endpoint(Json(payload): Json<ParseWizardPayload>) -> Response {
    match parse_compose_for_wizard(&payload.compose_yaml) {
        Ok(res) => Json(res).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn drain_stream_lines(buf: &mut Vec<u8>, flush_all: bool) -> Vec<String> {
    let mut lines = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    let len = buf.len();
    while i < len {
        match buf[i] {
            b'\n' => {
                let raw = String::from_utf8_lossy(&buf[start..i]);
                let clean = strip_ansi_codes(&raw);
                if !clean.is_empty() || start < i {
                    lines.push(clean);
                }
                i += 1;
                start = i;
            }
            b'\r' => {
                if i + 1 == len && !flush_all {
                    break;
                }
                let raw = String::from_utf8_lossy(&buf[start..i]);
                let clean = strip_ansi_codes(&raw);
                if !clean.trim().is_empty() {
                    lines.push(clean);
                }
                if i + 1 < len && buf[i + 1] == b'\n' {
                    i += 2;
                } else {
                    i += 1;
                }
                start = i;
            }
            _ => i += 1,
        }
    }
    if flush_all && start < len {
        let raw = String::from_utf8_lossy(&buf[start..len]);
        let clean = strip_ansi_codes(&raw);
        if !clean.trim().is_empty() {
            lines.push(clean);
        }
        start = len;
    }
    if start > 0 {
        buf.drain(0..start);
    }
    lines
}

fn send_ndjson_event(
    tx: &mpsc::UnboundedSender<Result<Bytes, std::io::Error>>,
    val: &serde_json::Value,
) {
    if let Ok(mut encoded) = serde_json::to_vec(val) {
        encoded.push(b'\n');
        let _ = tx.send(Ok(Bytes::from(encoded)));
    }
}

async fn pump_compose_stream<R: AsyncRead + Unpin + Send + 'static>(
    mut reader: R,
    tx: mpsc::UnboundedSender<Result<Bytes, std::io::Error>>,
) {
    let mut chunk = [0u8; 4096];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => {
                for line in drain_stream_lines(&mut pending, true) {
                    send_ndjson_event(&tx, &serde_json::json!({ "type": "log", "line": line }));
                }
                break;
            }
            Ok(n) => {
                pending.extend_from_slice(&chunk[..n]);
                for line in drain_stream_lines(&mut pending, false) {
                    send_ndjson_event(&tx, &serde_json::json!({ "type": "log", "line": line }));
                }
            }
            Err(_) => break,
        }
    }
}

async fn run_compose_cmd_streaming(
    state: &AppState,
    dir: &PathBuf,
    project: &str,
    args: &[&str],
    tx: &mpsc::UnboundedSender<Result<Bytes, std::io::Error>>,
) -> Result<(), String> {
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
        .current_dir(dir)
        .env("NO_COLOR", "1")
        .env("COMPOSE_ANSI", "never")
        .env("COMPOSE_PROGRESS", "plain")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to execute docker compose: {e}"))?;

    let stdout_task = child
        .stdout
        .take()
        .map(|s| tokio::spawn(pump_compose_stream(s, tx.clone())));
    let stderr_task = child
        .stderr
        .take()
        .map(|s| tokio::spawn(pump_compose_stream(s, tx.clone())));

    let status = child
        .wait()
        .await
        .map_err(|e| format!("Failed to wait for docker compose: {e}"))?;

    if let Some(t) = stdout_task {
        let _ = t.await;
    }
    if let Some(t) = stderr_task {
        let _ = t.await;
    }

    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "docker compose failed (exit code {:?})",
            status.code()
        ))
    }
}

fn ndjson_stream_response(rx: mpsc::UnboundedReceiver<Result<Bytes, std::io::Error>>) -> Response {
    let body_stream = stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/x-ndjson; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache, no-transform")
        .header("X-Accel-Buffering", "no")
        .body(Body::from_stream(body_stream))
        .unwrap_or_else(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        })
}

pub async fn stack_action_stream(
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

    let steps = match build_compose_args(payload.action.as_str(), &payload.options) {
        Ok(s) => s,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": err })),
            )
                .into_response();
        }
    };
    let command_display = format_compose_commands(&steps);
    let (tx, rx) = mpsc::unbounded_channel();
    send_ndjson_event(
        &tx,
        &serde_json::json!({ "type": "meta", "command": command_display }),
    );

    tokio::spawn(async move {
        for step in &steps {
            if steps.len() > 1 {
                send_ndjson_event(
                    &tx,
                    &serde_json::json!({
                        "type": "log",
                        "line": format!(">>> docker compose {}", step.join(" "))
                    }),
                );
            }
            let arg_refs: Vec<&str> = step.iter().map(String::as_str).collect();
            if let Err(err) = run_compose_cmd_streaming(&state, &dir, &name, &arg_refs, &tx).await {
                send_ndjson_event(
                    &tx,
                    &serde_json::json!({ "type": "log", "line": format!("ERROR: {err}") }),
                );
                send_ndjson_event(
                    &tx,
                    &serde_json::json!({
                        "type": "done",
                        "ok": false,
                        "command": command_display,
                        "error": err,
                    }),
                );
                return;
            }
        }
        send_ndjson_event(
            &tx,
            &serde_json::json!({
                "type": "done",
                "ok": true,
                "command": command_display,
            }),
        );
    });

    ndjson_stream_response(rx)
}

pub async fn bulk_stack_action_stream(
    State(state): State<AppState>,
    Json(payload): Json<BulkStackActionPayload>,
) -> Response {
    let action = payload.action.trim().to_ascii_lowercase();
    if !matches!(
        action.as_str(),
        "up" | "down" | "restart" | "update" | "delete"
    ) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!("Invalid bulk stack action '{action}'. Expected up, down, restart, update, or delete.")
            })),
        )
            .into_response();
    }

    let names = match normalize_bulk_stack_names(&payload.names) {
        Ok(v) => v,
        Err(msg) => {
            let status = if msg.contains("protected StackyDeck system stack") {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::BAD_REQUEST
            };
            return (status, Json(serde_json::json!({ "error": msg }))).into_response();
        }
    };

    let command = if action == "delete" {
        format!(
            "docker compose down --remove-orphans && rm -rf <{} stack(s)>",
            names.len()
        )
    } else {
        format!("docker compose {action} <{} stack(s)>", names.len())
    };

    let (tx, rx) = mpsc::unbounded_channel();
    send_ndjson_event(
        &tx,
        &serde_json::json!({ "type": "meta", "command": command }),
    );

    tokio::spawn(async move {
        let stacks_root = crate::settings::effective_stacks_dir(&state);
        let mut succeeded: Vec<String> = Vec::new();
        let mut errors: Vec<String> = Vec::new();

        for name in &names {
            let dir = stacks_root.join(name);
            if !dir.is_dir() {
                let msg = format!("[stack:{name}] Stack directory not found.");
                send_ndjson_event(
                    &tx,
                    &serde_json::json!({ "type": "log", "line": format!("ERROR: {msg}") }),
                );
                errors.push(msg);
                continue;
            }
            send_ndjson_event(
                &tx,
                &serde_json::json!({ "type": "log", "line": format!("=== Stack: {name} ===") }),
            );
            if action == "delete" {
                let _ = run_compose_cmd_streaming(
                    &state,
                    &dir,
                    name,
                    &["down", "--remove-orphans"],
                    &tx,
                )
                .await;
                match fs::remove_dir_all(&dir) {
                    Ok(_) => {
                        send_ndjson_event(
                            &tx,
                            &serde_json::json!({ "type": "log", "line": format!("[stack:{name}] Deleted.") }),
                        );
                        succeeded.push(name.clone());
                    }
                    Err(e) => {
                        let msg = format!("[stack:{name}] Failed to remove directory: {e}");
                        send_ndjson_event(
                            &tx,
                            &serde_json::json!({ "type": "log", "line": format!("ERROR: {msg}") }),
                        );
                        errors.push(msg);
                    }
                }
                continue;
            }

            let steps = match build_compose_args(&action, &StackActionOptions::default()) {
                Ok(s) => s,
                Err(err) => {
                    let msg = format!("[stack:{name}] {err}");
                    send_ndjson_event(
                        &tx,
                        &serde_json::json!({ "type": "log", "line": format!("ERROR: {msg}") }),
                    );
                    errors.push(msg);
                    continue;
                }
            };
            let mut stack_ok = true;
            for step in &steps {
                if steps.len() > 1 {
                    send_ndjson_event(
                        &tx,
                        &serde_json::json!({
                            "type": "log",
                            "line": format!(">>> docker compose {}", step.join(" "))
                        }),
                    );
                }
                let arg_refs: Vec<&str> = step.iter().map(String::as_str).collect();
                if let Err(err) =
                    run_compose_cmd_streaming(&state, &dir, name, &arg_refs, &tx).await
                {
                    let msg = format!("[stack:{name}] {err}");
                    send_ndjson_event(
                        &tx,
                        &serde_json::json!({ "type": "log", "line": format!("ERROR: {msg}") }),
                    );
                    errors.push(msg);
                    stack_ok = false;
                    break;
                }
            }
            if stack_ok {
                send_ndjson_event(
                    &tx,
                    &serde_json::json!({
                        "type": "log",
                        "line": format!("[stack:{name}] Action '{action}' completed.")
                    }),
                );
                succeeded.push(name.clone());
            }
        }

        send_ndjson_event(&tx, &serde_json::json!({ "type": "log", "line": "" }));
        send_ndjson_event(
            &tx,
            &serde_json::json!({
                "type": "log",
                "line": format!("Summary: Succeeded: {} | Errors: {}", succeeded.len(), errors.len())
            }),
        );
        send_ndjson_event(
            &tx,
            &serde_json::json!({
                "type": "done",
                "ok": errors.is_empty(),
                "command": command,
                "succeeded": succeeded,
                "errors": errors,
            }),
        );
    });

    ndjson_stream_response(rx)
}

pub(crate) async fn run_compose_cmd(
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

#[derive(Deserialize)]
pub struct StackLogsQuery {
    pub tail: Option<usize>,
}

pub async fn get_stack_logs(
    State(state): State<AppState>,
    Path(name): Path<String>,
    Query(query): Query<StackLogsQuery>,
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

    let tail = query.tail.unwrap_or(200).clamp(10, 2000).to_string();
    match run_compose_cmd(&state, &dir, &name, &["logs", "--tail", &tail, "--no-color"]).await {
        Ok(output) => Json(serde_json::json!({
            "ok": true,
            "logs": output,
            "updated_at": chrono::Utc::now().timestamp(),
        }))
        .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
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

    #[test]
    fn parses_compose_for_wizard_and_preserves_advanced_fields() {
        let yaml = r#"
services:
  web:
    container_name: my-web
    image: nginx:alpine
    restart: always
    command: ["nginx", "-g", "daemon off;"]
    ports:
      - "127.0.0.1:8080:80"
      - target: 8443
        published: 9443
        protocol: udp
    volumes:
      - ./html:/usr/share/nginx/html:ro
      - type: volume
        source: cache_vol
        target: /var/cache/nginx
        read_only: false
    environment:
      TZ: Europe/Brussels
      DEBUG: true
    depends_on:
      db:
        condition: service_healthy
    networks:
      - default
      - stackydeck-net
      - backend-net
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost"]
    logging:
      driver: json-file
  db:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      - POSTGRES_DB=app
    depends_on:
      - cache
  cache:
    image: redis:7-alpine
    user: "${UID}:${GID}"
volumes:
  cache_vol:
networks:
  stackydeck-net:
    external: true
  backend-net:
    driver: bridge
"#;
        let parsed = parse_compose_for_wizard(yaml).expect("should parse valid compose");
        assert_eq!(parsed.services.len(), 3);

        let web = &parsed.services[0];
        assert_eq!(web.name, "web");
        assert_eq!(web.container_name, "my-web");
        assert_eq!(web.image, "nginx:alpine");
        assert_eq!(web.restart, "always");
        assert!(web.command.contains("nginx"));
        assert!(web.attach_proxy_net);
        assert_eq!(web.extra_networks, vec!["backend-net".to_string()]);
        assert_eq!(web.ports.len(), 2);
        assert_eq!(web.ports[0].host, "127.0.0.1:8080");
        assert_eq!(web.ports[0].container, "80");
        assert_eq!(web.ports[1].host, "9443");
        assert_eq!(web.ports[1].container, "8443/udp");
        assert_eq!(web.volumes.len(), 2);
        assert_eq!(web.volumes[0].source, "./html");
        assert_eq!(web.volumes[0].target, "/usr/share/nginx/html");
        assert!(web.volumes[0].readonly);
        assert_eq!(web.volumes[1].source, "cache_vol");
        assert!(!web.volumes[1].readonly);
        assert!(web.env.iter().any(|e| e.key == "TZ" && e.value == "Europe/Brussels"));
        assert!(web.env.iter().any(|e| e.key == "DEBUG" && e.value == "true"));
        assert!(web.has_complex_depends_on);
        assert!(web.depends_on.is_empty());
        assert!(web.extra_yaml.contains("healthcheck:"));
        assert!(web.extra_yaml.contains("logging:"));
        assert!(web.extra_yaml.contains("depends_on:"));
        assert!(web.extra_yaml.contains("service_healthy"));
        assert!(!web.run_as_host_user);

        let db = &parsed.services[1];
        assert!(!db.has_complex_depends_on);
        assert_eq!(db.depends_on, vec!["cache".to_string()]);
        assert_eq!(db.env[0].key, "POSTGRES_DB");
        assert_eq!(db.env[0].value, "app");

        let cache = &parsed.services[2];
        assert_eq!(cache.restart, "no");
        assert!(cache.run_as_host_user);
        assert!(!cache.extra_yaml.contains("user:"));

        assert!(parsed.extra_networks_yaml.contains("backend-net:"));
        assert!(!parsed.extra_networks_yaml.contains("stackydeck-net:"));
        assert!(parsed.extra_top_level_yaml.contains("volumes:"));
        assert!(parsed.extra_top_level_yaml.contains("cache_vol:"));
    }

    #[test]
    fn rejects_invalid_yaml_in_wizard_parser() {
        let bad = "services:\n  web:\n    image: [unclosed";
        let err = parse_compose_for_wizard(bad).unwrap_err();
        assert!(err.starts_with("Invalid YAML:"));
    }

    #[test]
    fn validates_stack_names_and_rejects_traversal() {
        assert!(validate_stack_name("my-app_1").is_ok());
        assert!(validate_stack_name("a").is_ok());
        assert!(validate_stack_name("").is_err());
        assert!(validate_stack_name("../etc").is_err());
        assert!(validate_stack_name("my app").is_err());
        assert!(validate_stack_name("-leading-dash").is_err());
        assert!(validate_stack_name(&"a".repeat(65)).is_err());
    }

    #[test]
    fn computes_stack_status_labels() {
        assert_eq!(compute_status(0, 0), "inactive");
        assert_eq!(compute_status(2, 2), "running");
        assert_eq!(compute_status(1, 2), "partial");
        assert_eq!(compute_status(0, 2), "stopped");
    }

    #[test]
    fn builds_compose_up_and_down_options_and_validates_conflicts() {
        let default_up = build_compose_args("up", &StackActionOptions::default()).unwrap();
        assert_eq!(
            format_compose_commands(&default_up),
            "docker compose up -d --remove-orphans"
        );

        let custom_up = build_compose_args(
            "up",
            &StackActionOptions {
                remove_orphans: Some(false),
                force_recreate: Some(true),
                no_recreate: Some(false),
                build: Some(true),
                pull_always: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            format_compose_commands(&custom_up),
            "docker compose up -d --force-recreate --build --pull always"
        );

        let conflict = build_compose_args(
            "up",
            &StackActionOptions {
                force_recreate: Some(true),
                no_recreate: Some(true),
                ..Default::default()
            },
        );
        assert!(conflict.is_err());

        let default_down = build_compose_args("down", &StackActionOptions::default()).unwrap();
        assert_eq!(
            format_compose_commands(&default_down),
            "docker compose down --remove-orphans"
        );

        let custom_down = build_compose_args(
            "down",
            &StackActionOptions {
                remove_orphans: Some(false),
                volumes: Some(true),
                rmi: Some("local".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            format_compose_commands(&custom_down),
            "docker compose down --volumes --rmi local"
        );

        let bad_rmi = build_compose_args(
            "down",
            &StackActionOptions {
                rmi: Some("invalid".to_string()),
                ..Default::default()
            },
        );
        assert!(bad_rmi.is_err());

        let restart = build_compose_args("restart", &StackActionOptions::default()).unwrap();
        assert_eq!(format_compose_commands(&restart), "docker compose restart");

        let update = build_compose_args("update", &StackActionOptions::default()).unwrap();
        assert_eq!(
            format_compose_commands(&update),
            "docker compose pull && docker compose up -d --remove-orphans"
        );

        assert!(build_compose_args("unknown", &StackActionOptions::default()).is_err());
    }

    #[test]
    fn strips_ansi_and_drains_stream_lines() {
        assert_eq!(
            strip_ansi_codes("\x1b[32mStarted\x1b[0m container \x1b[1;34mweb\x1b[0m"),
            "Started container web"
        );

        let mut buf = b"line 1\r\n\x1b[36mline 2\x1b[0m\rline 3\r".to_vec();
        let first = drain_stream_lines(&mut buf, false);
        assert_eq!(first, vec!["line 1", "line 2"]);
        // Trailing "line 3\r" stays buffered until next byte or flush
        assert_eq!(buf, b"line 3\r");

        buf.extend_from_slice(b"\nline 4 partial");
        let second = drain_stream_lines(&mut buf, false);
        assert_eq!(second, vec!["line 3"]);
        assert_eq!(buf, b"line 4 partial");

        let flushed = drain_stream_lines(&mut buf, true);
        assert_eq!(flushed, vec!["line 4 partial"]);
        assert!(buf.is_empty());
    }
}
