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
pub struct CreateStackPayload {
    pub name: String,
    pub compose_yaml: String,
    pub env_content: Option<String>,
    pub deploy: Option<bool>,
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
                "error": "Nom de stack invalide (lettres, chiffres, '-' et '_', 1 à 64 caractères)."
            })),
        )
            .into_response());
    }
    Ok(())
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

    let Ok(entries) = fs::read_dir(&state.config.stacks_dir) else {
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
        if !stack_name_regex().is_match(&name) {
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

    let dir = state.config.stacks_dir.join(&name);
    if !dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Stack introuvable." })),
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
    if let Err(e) = serde_yaml::from_str::<serde_yaml::Value>(&payload.compose_yaml) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("YAML invalide: {e}") })),
        )
            .into_response();
    }

    let dir = state.config.stacks_dir.join(&name);
    if dir.exists() {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "Une stack avec ce nom existe déjà." })),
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
        match run_compose_cmd(&dir, &name, &["up", "-d", "--remove-orphans"]).await {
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

    (
        StatusCode::CREATED,
        Json(serde_json::json!({ "ok": true, "name": name, "output": output })),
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
    if let Err(e) = serde_yaml::from_str::<serde_yaml::Value>(&payload.compose_yaml) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("YAML invalide: {e}") })),
        )
            .into_response();
    }

    let dir = state.config.stacks_dir.join(&name);
    if !dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Stack introuvable." })),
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
    let dir = state.config.stacks_dir.join(&name);
    if !dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Stack introuvable." })),
        )
            .into_response();
    }

    let _ = run_compose_cmd(&dir, &name, &["down", "--remove-orphans"]).await;
    if let Err(e) = fs::remove_dir_all(&dir) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": format!("Impossible de supprimer le dossier: {e}") })),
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
    let dir = state.config.stacks_dir.join(&name);
    if !dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Stack introuvable." })),
        )
            .into_response();
    }

    let result = match payload.action.as_str() {
        "up" => run_compose_cmd(&dir, &name, &["up", "-d", "--remove-orphans"]).await,
        "down" => run_compose_cmd(&dir, &name, &["down", "--remove-orphans"]).await,
        "restart" => run_compose_cmd(&dir, &name, &["restart"]).await,
        "pull" => run_compose_cmd(&dir, &name, &["pull"]).await,
        "update" => match run_compose_cmd(&dir, &name, &["pull"]).await {
            Ok(pull_out) => match run_compose_cmd(&dir, &name, &["up", "-d", "--remove-orphans"]).await {
                Ok(up_out) => Ok(format!("{pull_out}\n{up_out}")),
                Err(e) => Err(e),
            },
            Err(e) => Err(e),
        },
        other => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": format!("Action inconnue: {other}") })),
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

async fn run_compose_cmd(dir: &PathBuf, project: &str, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("docker");
    cmd.arg("compose")
        .arg("-p")
        .arg(project)
        .args(args)
        .current_dir(dir);

    let out = cmd
        .output()
        .await
        .map_err(|e| format!("Impossible d'exécuter docker compose: {e}"))?;

    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    let combined = format!("{stdout}{stderr}").trim().to_string();

    if out.status.success() {
        Ok(combined)
    } else {
        Err(if combined.is_empty() {
            format!("docker compose a échoué (code {:?})", out.status.code())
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
    let dir = state.config.stacks_dir.join(&name);
    if !dir.is_dir() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Stack introuvable." })),
        )
            .into_response();
    }
    ws.on_upgrade(move |socket| handle_stack_logs_ws(socket, dir, name))
}

async fn handle_stack_logs_ws(mut socket: WebSocket, dir: PathBuf, name: String) {
    let mut child = match Command::new("docker")
        .args(["compose", "-p", &name, "logs", "-f", "--tail", "200", "--no-color"])
        .current_dir(&dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            let _ = socket
                .send(Message::Text(format!("Erreur logs compose: {e}\n")))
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
