use crate::state::AppState;
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use bollard::container::{
    Config as ContainerConfig, CreateContainerOptions, LogsOptions, RemoveContainerOptions,
    StopContainerOptions, WaitContainerOptions,
};
use bollard::image::CreateImageOptions;
use bollard::models::{HostConfig, RestartPolicy, RestartPolicyNameEnum};
use bollard::network::ConnectNetworkOptions;
use futures_util::StreamExt;
use rand::RngCore;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

pub const AUTHELIA_CONTAINER_NAME: &str = "stackydeck-authelia";
pub const AUTHELIA_IMAGE: &str = "authelia/authelia:4.38";
pub const AUTHELIA_PORT: u16 = 9091;

const SETTING_AUTHELIA_ENABLED: &str = "authelia_enabled";
const SETTING_AUTHELIA_DOMAIN: &str = "authelia_domain";
const SETTING_AUTHELIA_DEFAULT_POLICY: &str = "authelia_default_policy";
const SETTING_AUTHELIA_PROXY_HOST_ID: &str = "authelia_proxy_host_id";

const MAX_BYPASS_PATHS: usize = 20;
const MAX_BYPASS_PATH_LEN: usize = 128;

fn authelia_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn sublabel_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$").unwrap())
}

fn fqdn_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$").unwrap()
    })
}

pub fn effective_authelia_enabled(state: &AppState) -> bool {
    matches!(
        crate::settings::read_setting(&state.db, SETTING_AUTHELIA_ENABLED).as_deref(),
        Some("true" | "1" | "yes")
    )
}

pub fn raw_authelia_domain(state: &AppState) -> String {
    crate::settings::read_setting(&state.db, SETTING_AUTHELIA_DOMAIN).unwrap_or_default()
}

pub fn resolve_authelia_domain(raw: &str, base_domain: Option<&str>) -> Option<String> {
    let cleaned = raw.trim().to_ascii_lowercase();
    if cleaned.is_empty() {
        let b = base_domain?.trim().to_ascii_lowercase();
        if b.is_empty() {
            return None;
        }
        return Some(format!("auth.{b}"));
    }
    if cleaned.contains('.') {
        if fqdn_regex().is_match(&cleaned) {
            return Some(cleaned);
        }
        return None;
    }
    if sublabel_regex().is_match(&cleaned) {
        let b = base_domain?.trim().to_ascii_lowercase();
        if !b.is_empty() {
            return Some(format!("{cleaned}.{b}"));
        }
    }
    None
}

pub fn validate_authelia_domain_input(raw: &str) -> Result<(), String> {
    let cleaned = raw.trim().to_ascii_lowercase();
    if cleaned.is_empty() {
        return Ok(());
    }
    if cleaned.contains('.') {
        if fqdn_regex().is_match(&cleaned) {
            return Ok(());
        }
        return Err(
            "Invalid Authelia domain. Enter a subdomain label (e.g. auth) or a full domain (e.g. auth.example.com)."
                .to_string(),
        );
    }
    if sublabel_regex().is_match(&cleaned) {
        return Ok(());
    }
    Err(
        "Invalid Authelia subdomain. Use lowercase letters, digits, and hyphens (e.g. auth)."
            .to_string(),
    )
}

pub fn effective_authelia_domain(state: &AppState) -> Option<String> {
    let raw = raw_authelia_domain(state);
    let base = crate::settings::effective_base_domain(state);
    resolve_authelia_domain(&raw, base.as_deref())
}

pub fn effective_authelia_default_policy(state: &AppState) -> String {
    match crate::settings::read_setting(&state.db, SETTING_AUTHELIA_DEFAULT_POLICY).as_deref() {
        Some("two_factor") => "two_factor".to_string(),
        _ => "one_factor".to_string(),
    }
}

pub fn read_authelia_proxy_host_id(state: &AppState) -> Option<i64> {
    crate::settings::read_setting(&state.db, SETTING_AUTHELIA_PROXY_HOST_ID)
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|id| *id > 0)
}

pub fn write_authelia_proxy_host_id(state: &AppState, id: Option<i64>) -> Result<(), String> {
    let val = id.map(|v| v.to_string()).unwrap_or_default();
    crate::settings::write_setting(&state.db, SETTING_AUTHELIA_PROXY_HOST_ID, &val)
}

pub fn validate_authelia_policy(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "none" => Ok("none"),
        "one_factor" => Ok("one_factor"),
        "two_factor" => Ok("two_factor"),
        other => Err(format!(
            "Invalid Authelia policy '{other}'. Expected 'none', 'one_factor', or 'two_factor'."
        )),
    }
}

pub fn validate_authelia_default_policy(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "one_factor" => Ok("one_factor"),
        "two_factor" => Ok("two_factor"),
        other => Err(format!(
            "Invalid default Authelia policy '{other}'. Expected 'one_factor' or 'two_factor'."
        )),
    }
}

pub fn validate_authelia_access(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "all" => Ok("all"),
        "admins" => Ok("admins"),
        other => Err(format!(
            "Invalid Authelia access mode '{other}'. Expected 'all' or 'admins'."
        )),
    }
}

pub fn normalize_bypass_paths(raw: &str) -> Result<String, String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for part in raw.split(|c| c == ',' || c == '\n') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !trimmed.starts_with('/') {
            return Err(format!(
                "Bypass path '{trimmed}' must start with '/' (e.g. /api/, /webhooks/)."
            ));
        }
        if trimmed.chars().count() > MAX_BYPASS_PATH_LEN {
            return Err(format!(
                "Bypass path '{trimmed}' exceeds maximum length of {MAX_BYPASS_PATH_LEN} characters."
            ));
        }
        if trimmed.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, '\'' | '"' | '$' | ';' | '{' | '}' | '\\')
        }) {
            return Err(format!("Bypass path '{trimmed}' contains invalid characters."));
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    if out.len() > MAX_BYPASS_PATHS {
        return Err(format!(
            "You can configure at most {MAX_BYPASS_PATHS} bypass paths per host."
        ));
    }
    Ok(out.join(", "))
}

pub fn authelia_dir(state: &AppState) -> PathBuf {
    state.config.data_dir.join("authelia")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutheliaSecrets {
    pub session_secret: String,
    pub storage_encryption_key: String,
    pub jwt_secret: String,
}

fn random_hex_secret() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn write_file_secure(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create directory: {e}"))?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, content).map_err(|e| format!("Failed to write {}: {e}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| format!("Failed to rename {}: {e}", path.display()))?;
    Ok(())
}

fn load_or_create_secrets(dir: &Path) -> Result<AutheliaSecrets, String> {
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create authelia dir: {e}"))?;
    let path = dir.join("secrets.json");
    if path.is_file() {
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(parsed) = serde_json::from_str::<AutheliaSecrets>(&raw) {
                if parsed.session_secret.len() >= 32
                    && parsed.storage_encryption_key.len() >= 32
                    && parsed.jwt_secret.len() >= 32
                {
                    return Ok(parsed);
                }
            }
        }
    }
    let secrets = AutheliaSecrets {
        session_secret: random_hex_secret(),
        storage_encryption_key: random_hex_secret(),
        jwt_secret: random_hex_secret(),
    };
    let json = serde_json::to_string_pretty(&secrets).map_err(|e| e.to_string())?;
    write_file_secure(&path, &json)?;
    Ok(secrets)
}

fn yaml_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn sanitize_authelia_username(raw: &str) -> String {
    let cleaned = raw.trim().to_ascii_lowercase();
    if cleaned.is_empty() {
        "user".to_string()
    } else {
        cleaned
    }
}

fn sanitize_email_local(username: &str) -> String {
    let local: String = username
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = local.trim_matches('.').trim_matches('_');
    if trimmed.is_empty() {
        "user".to_string()
    } else {
        trimmed.to_string()
    }
}

#[derive(Debug, Clone)]
pub struct AutheliaUserRow {
    pub username: String,
    pub password_hash: String,
    pub role: String,
}

pub fn render_users_database_yaml(users: &[AutheliaUserRow], fallback_domain: &str) -> String {
    let domain = if fallback_domain.trim().is_empty() {
        "local.invalid"
    } else {
        fallback_domain.trim()
    };
    let mut out = String::from("# Auto-generated by StackyDeck — do not edit manually\nusers:\n");
    for user in users {
        let key = sanitize_authelia_username(&user.username);
        let display = user.username.trim();
        let email = if display.contains('@') {
            display.to_ascii_lowercase()
        } else {
            format!("{}@{domain}", sanitize_email_local(&key))
        };
        let is_admin = user.role.eq_ignore_ascii_case("admin")
            || user.role.eq_ignore_ascii_case("superadmin");

        out.push_str(&format!("  {}:\n", yaml_single_quote(&key)));
        out.push_str("    disabled: false\n");
        out.push_str(&format!("    displayname: {}\n", yaml_single_quote(display)));
        out.push_str(&format!(
            "    password: {}\n",
            yaml_single_quote(&user.password_hash)
        ));
        out.push_str(&format!("    email: {}\n", yaml_single_quote(&email)));
        out.push_str("    groups:\n");
        if is_admin {
            out.push_str("      - 'admins'\n");
        }
        out.push_str("      - 'users'\n");
    }
    out
}

pub fn sync_users_file(state: &AppState) -> Result<(), String> {
    let dir = authelia_dir(state);
    let users_path = dir.join("users_database.yml");
    if !effective_authelia_enabled(state) && !users_path.exists() {
        return Ok(());
    }

    let users: Vec<AutheliaUserRow> = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT username, password_hash, role FROM users ORDER BY id ASC")
            .map_err(|e| e.to_string())?;
        let collected: Vec<AutheliaUserRow> = stmt
            .query_map([], |row| {
                Ok(AutheliaUserRow {
                    username: row.get(0)?,
                    password_hash: row.get(1)?,
                    role: row.get(2)?,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        collected
    };

    let fallback_domain =
        crate::settings::effective_base_domain(state).unwrap_or_else(|| "local.invalid".to_string());
    let content = render_users_database_yaml(&users, &fallback_domain);
    write_file_secure(&users_path, &content)
}

pub fn render_authelia_config_yaml(
    base_domain: &str,
    auth_domain: &str,
    default_policy: &str,
    hosts: &[crate::proxy::ProxyHost],
    secrets: &AutheliaSecrets,
) -> String {
    let auth_url = format!("https://{auth_domain}");
    let normalized_default = if default_policy == "two_factor" {
        "two_factor"
    } else {
        "one_factor"
    };

    let mut rules_yaml = String::new();
    // Always bypass Authelia itself
    rules_yaml.push_str(&format!(
        "    - domain: {}\n      policy: 'bypass'\n",
        yaml_single_quote(auth_domain)
    ));

    for host in hosts {
        if !host.enabled || host.is_protected || host.authelia_policy == "none" {
            continue;
        }
        let domains: Vec<String> = host
            .domains
            .iter()
            .map(|d| d.trim().to_ascii_lowercase())
            .filter(|d| !d.is_empty())
            .collect();
        if domains.is_empty() {
            continue;
        }

        let bypass_paths: Vec<String> = host
            .authelia_bypass_paths
            .split(',')
            .map(str::trim)
            .filter(|s| s.starts_with('/'))
            .map(String::from)
            .collect();

        if !bypass_paths.is_empty() {
            rules_yaml.push_str("    - domain:\n");
            for d in &domains {
                rules_yaml.push_str(&format!("        - {}\n", yaml_single_quote(d)));
            }
            rules_yaml.push_str("      resources:\n");
            for p in &bypass_paths {
                let escaped = format!("^{}", regex::escape(p));
                rules_yaml.push_str(&format!("        - {}\n", yaml_single_quote(&escaped)));
            }
            rules_yaml.push_str("      policy: 'bypass'\n");
        }

        let policy = if host.authelia_policy == "two_factor" {
            "two_factor"
        } else if host.authelia_policy == "one_factor" {
            "one_factor"
        } else {
            normalized_default
        };

        rules_yaml.push_str("    - domain:\n");
        for d in &domains {
            rules_yaml.push_str(&format!("        - {}\n", yaml_single_quote(d)));
        }
        if host.authelia_access == "admins" {
            rules_yaml.push_str("      subject:\n        - 'group:admins'\n");
        }
        rules_yaml.push_str(&format!("      policy: {}\n", yaml_single_quote(policy)));
    }

    format!(
        "# Auto-generated by StackyDeck — do not edit manually\n\
theme: 'auto'\n\
\n\
server:\n\
  address: 'tcp://:{AUTHELIA_PORT}'\n\
  endpoints:\n\
    authz:\n\
      auth-request:\n\
        implementation: 'AuthRequest'\n\
\n\
log:\n\
  level: 'info'\n\
\n\
totp:\n\
  issuer: {issuer}\n\
\n\
identity_validation:\n\
  reset_password:\n\
    jwt_secret: {jwt_secret}\n\
\n\
authentication_backend:\n\
  password_reset:\n\
    disable: true\n\
  file:\n\
    path: '/config/users_database.yml'\n\
    watch: true\n\
\n\
session:\n\
  secret: {session_secret}\n\
  name: 'authelia_session'\n\
  same_site: 'lax'\n\
  inactivity: '15m'\n\
  expiration: '12h'\n\
  remember_me: '30d'\n\
  cookies:\n\
    - domain: {cookie_domain}\n\
      authelia_url: {authelia_url}\n\
\n\
regulation:\n\
  max_retries: 5\n\
  find_time: '2m'\n\
  ban_time: '5m'\n\
\n\
storage:\n\
  encryption_key: {storage_key}\n\
  local:\n\
    path: '/config/db.sqlite3'\n\
\n\
notifier:\n\
  filesystem:\n\
    filename: '/config/notification.txt'\n\
\n\
access_control:\n\
  default_policy: 'deny'\n\
  rules:\n\
{rules_yaml}",
        issuer = yaml_single_quote(base_domain),
        jwt_secret = yaml_single_quote(&secrets.jwt_secret),
        session_secret = yaml_single_quote(&secrets.session_secret),
        cookie_domain = yaml_single_quote(base_domain),
        authelia_url = yaml_single_quote(&auth_url),
        storage_key = yaml_single_quote(&secrets.storage_encryption_key),
    )
}

#[derive(Debug, Clone, Serialize)]
pub struct AutheliaStatus {
    pub enabled: bool,
    pub domain: Option<String>,
    pub url: Option<String>,
    pub ssl_active: bool,
    pub default_policy: String,
    pub container_running: bool,
    pub container_status: String,
    pub protected_hosts_count: usize,
    pub warning: Option<String>,
}

fn split_authelia_image(image: &str) -> (&str, &str) {
    match image.rsplit_once(':') {
        Some((repo, tag)) if !tag.is_empty() && !tag.contains('/') => (repo, tag),
        _ => (image, "latest"),
    }
}

async fn resolve_host_authelia_dir(docker: &bollard::Docker) -> Result<String, String> {
    let candidates = [
        "stackydeck".to_string(),
        std::env::var("HOSTNAME").unwrap_or_default(),
    ];
    for name in candidates {
        if name.trim().is_empty() {
            continue;
        }
        if let Ok(inspect) = docker.inspect_container(name.trim(), None).await {
            if let Some(mounts) = inspect.mounts {
                for m in mounts {
                    if m.destination.as_deref() == Some("/data") {
                        if let Some(src) = m.source.as_deref() {
                            if !src.trim().is_empty() {
                                return Ok(format!("{}/authelia", src.trim_end_matches('/')));
                            }
                        }
                    }
                }
            }
        }
    }
    Err("Could not locate StackyDeck /data volume mount for Authelia.".to_string())
}

async fn ensure_authelia_image(docker: &bollard::Docker) -> Result<(), String> {
    if docker.inspect_image(AUTHELIA_IMAGE).await.is_ok() {
        return Ok(());
    }
    let (repo, tag) = split_authelia_image(AUTHELIA_IMAGE);
    tracing::info!("Pulling Authelia image {repo}:{tag}...");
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
                    return Err(format!("Failed to pull {AUTHELIA_IMAGE}: {err}"));
                }
            }
            Err(e) => return Err(format!("Failed to pull {AUTHELIA_IMAGE}: {e}")),
        }
    }
    Ok(())
}

async fn validate_authelia_config_in_docker(
    docker: &bollard::Docker,
    host_authelia_dir: &str,
) -> Result<(), String> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let container_name = format!("stackydeck-authelia-val-{nanos}");
    let cfg = ContainerConfig {
        image: Some(AUTHELIA_IMAGE.to_string()),
        cmd: Some(vec![
            "authelia".to_string(),
            "validate-config".to_string(),
            "--config".to_string(),
            "/config/configuration.yml".to_string(),
        ]),
        host_config: Some(HostConfig {
            binds: Some(vec![format!("{host_authelia_dir}:/config:ro")]),
            memory: Some(64 * 1024 * 1024),
            ..Default::default()
        }),
        ..Default::default()
    };

    docker
        .create_container(
            Some(CreateContainerOptions {
                name: container_name.as_str(),
                platform: None,
            }),
            cfg,
        )
        .await
        .map_err(|e| format!("Failed to create Authelia validation container: {e}"))?;

    let result: Result<(), String> = async {
        docker
            .start_container::<String>(&container_name, None)
            .await
            .map_err(|e| format!("Failed to start Authelia validation container: {e}"))?;

        let mut exit_code: i64 = -1;
        let wait_fut = async {
            let mut wait_stream =
                docker.wait_container(&container_name, None::<WaitContainerOptions<String>>);
            while let Some(item) = wait_stream.next().await {
                if let Ok(res) = item {
                    exit_code = res.status_code;
                }
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(20), wait_fut).await;

        let mut out = String::new();
        let mut logs_stream = docker.logs::<String>(
            &container_name,
            Some(LogsOptions {
                stdout: true,
                stderr: true,
                tail: "100".to_string(),
                ..Default::default()
            }),
        );
        while let Some(Ok(chunk)) = logs_stream.next().await {
            out.push_str(&chunk.to_string());
        }

        if exit_code == 0 {
            Ok(())
        } else {
            let msg = out.trim();
            if msg.is_empty() {
                Err(format!("Authelia config validation failed (exit code {exit_code})."))
            } else {
                Err(format!("Authelia config validation failed:\n{msg}"))
            }
        }
    }
    .await;

    let _ = docker
        .remove_container(
            &container_name,
            Some(RemoveContainerOptions {
                force: true,
                ..Default::default()
            }),
        )
        .await;

    result
}

async fn remove_authelia_container_if_exists(docker: &bollard::Docker) {
    if docker
        .inspect_container(AUTHELIA_CONTAINER_NAME, None)
        .await
        .is_ok()
    {
        let _ = docker
            .stop_container(
                AUTHELIA_CONTAINER_NAME,
                Some(StopContainerOptions { t: 5 }),
            )
            .await;
        let _ = docker
            .remove_container(
                AUTHELIA_CONTAINER_NAME,
                Some(RemoveContainerOptions {
                    force: true,
                    ..Default::default()
                }),
            )
            .await;
    }
}

async fn start_or_recreate_authelia_container(
    docker: &bollard::Docker,
    host_authelia_dir: &str,
    restart_if_running: bool,
) -> Result<(), String> {
    if let Ok(inspect) = docker
        .inspect_container(AUTHELIA_CONTAINER_NAME, None)
        .await
    {
        let running = inspect
            .state
            .as_ref()
            .and_then(|s| s.running)
            .unwrap_or(false);
        if running && !restart_if_running {
            return Ok(());
        }
        remove_authelia_container_if_exists(docker).await;
    }

    let mut labels = HashMap::new();
    labels.insert(
        "com.docker.compose.project".to_string(),
        "stackydeck".to_string(),
    );
    labels.insert(
        "stackydeck.managed".to_string(),
        "authelia".to_string(),
    );

    let cfg = ContainerConfig {
        image: Some(AUTHELIA_IMAGE.to_string()),
        labels: Some(labels),
        host_config: Some(HostConfig {
            binds: Some(vec![format!("{host_authelia_dir}:/config")]),
            memory: Some(128 * 1024 * 1024),
            restart_policy: Some(RestartPolicy {
                name: Some(RestartPolicyNameEnum::UNLESS_STOPPED),
                maximum_retry_count: None,
            }),
            ..Default::default()
        }),
        ..Default::default()
    };

    docker
        .create_container(
            Some(CreateContainerOptions {
                name: AUTHELIA_CONTAINER_NAME,
                platform: None,
            }),
            cfg,
        )
        .await
        .map_err(|e| format!("Failed to create {AUTHELIA_CONTAINER_NAME}: {e}"))?;

    let net_opts = ConnectNetworkOptions {
        container: AUTHELIA_CONTAINER_NAME,
        endpoint_config: Default::default(),
    };
    if let Err(e) = docker.connect_network("stackydeck-net", net_opts).await {
        let msg = e.to_string().to_lowercase();
        if !msg.contains("already exists in network") {
            return Err(format!(
                "Failed to attach {AUTHELIA_CONTAINER_NAME} to stackydeck-net: {e}"
            ));
        }
    }

    docker
        .start_container::<String>(AUTHELIA_CONTAINER_NAME, None)
        .await
        .map_err(|e| format!("Failed to start {AUTHELIA_CONTAINER_NAME}: {e}"))?;

    Ok(())
}

pub async fn get_authelia_status(state: &AppState) -> AutheliaStatus {
    let enabled = effective_authelia_enabled(state);
    let domain = effective_authelia_domain(state);
    let ssl_active = crate::proxy::authelia_host_ssl_active(state);
    let url = if enabled {
        domain.as_ref().map(|d| {
            let scheme = if ssl_active { "https" } else { "http" };
            format!("{scheme}://{d}")
        })
    } else {
        None
    };
    let default_policy = effective_authelia_default_policy(state);
    let protected_hosts_count = crate::proxy::load_all_hosts(state)
        .map(|hosts| {
            hosts
                .iter()
                .filter(|h| h.enabled && !h.is_protected && h.authelia_policy != "none")
                .count()
        })
        .unwrap_or(0);

    let (container_running, container_status) = match state.docker.as_ref() {
        Some(docker) => match docker
            .inspect_container(AUTHELIA_CONTAINER_NAME, None)
            .await
        {
            Ok(inspect) => {
                let st = inspect.state.as_ref();
                let running = st.and_then(|s| s.running).unwrap_or(false);
                let status_str = st
                    .and_then(|s| s.status.as_ref())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| if running { "running" } else { "stopped" }.to_string());
                (running, status_str)
            }
            Err(_) => (false, "not_created".to_string()),
        },
        None => (false, "docker_unavailable".to_string()),
    };

    AutheliaStatus {
        enabled,
        domain,
        url,
        ssl_active,
        default_policy,
        container_running,
        container_status,
        protected_hosts_count,
        warning: None,
    }
}

pub async fn sync_authelia(
    state: &AppState,
    restart_if_running: bool,
) -> Result<AutheliaStatus, String> {
    let _guard = authelia_lock().lock().await;
    let enabled = effective_authelia_enabled(state);

    if !enabled {
        let _ = crate::proxy::sync_authelia_proxy_host(state).await;
        if let Some(docker) = state.docker.as_ref() {
            remove_authelia_container_if_exists(docker).await;
        }
        crate::proxy::sync_all_configs(state).await;
        return Ok(get_authelia_status(state).await);
    }

    let base_domain = crate::settings::effective_base_domain(state)
        .ok_or_else(|| "Base domain must be configured before enabling Authelia SSO.".to_string())?;
    let auth_domain = effective_authelia_domain(state)
        .ok_or_else(|| "Invalid Authelia domain configuration.".to_string())?;
    let default_policy = effective_authelia_default_policy(state);

    let dir = authelia_dir(state);
    let secrets = load_or_create_secrets(&dir)?;
    sync_users_file(state)?;

    let hosts = crate::proxy::load_all_hosts(state).unwrap_or_default();
    let config_yaml =
        render_authelia_config_yaml(&base_domain, &auth_domain, &default_policy, &hosts, &secrets);

    let cfg_path = dir.join("configuration.yml");
    let bak_path = dir.join("configuration.yml.bak");
    let had_prev = cfg_path.is_file();
    if had_prev {
        let _ = fs::copy(&cfg_path, &bak_path);
    }
    write_file_secure(&cfg_path, &config_yaml)?;

    let mut warning: Option<String> = None;
    if let Some(docker) = state.docker.as_ref() {
        let host_dir = resolve_host_authelia_dir(docker).await?;
        ensure_authelia_image(docker).await?;
        if let Err(err) = validate_authelia_config_in_docker(docker, &host_dir).await {
            if had_prev && bak_path.is_file() {
                let _ = fs::copy(&bak_path, &cfg_path);
            }
            return Err(err);
        }
        start_or_recreate_authelia_container(docker, &host_dir, restart_if_running).await?;
    } else {
        warning = Some("Docker daemon unavailable; Authelia files written locally.".to_string());
    }

    crate::proxy::sync_authelia_proxy_host(state).await?;
    crate::proxy::sync_all_configs(state).await;

    let mut status = get_authelia_status(state).await;
    if warning.is_some() {
        status.warning = warning;
    }
    Ok(status)
}

pub async fn status_endpoint(State(state): State<AppState>) -> Response {
    Json(get_authelia_status(&state).await).into_response()
}

pub async fn sync_endpoint(State(state): State<AppState>) -> Response {
    if !effective_authelia_enabled(&state) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "Authelia SSO is disabled. Enable it in Settings → Security first."
            })),
        )
            .into_response();
    }
    match sync_authelia(&state, true).await {
        Ok(status) => Json(status).into_response(),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_policies_access_and_bypass_paths() {
        assert_eq!(validate_authelia_policy("").unwrap(), "none");
        assert_eq!(validate_authelia_policy("ONE_FACTOR").unwrap(), "one_factor");
        assert_eq!(validate_authelia_policy("two_factor").unwrap(), "two_factor");
        assert!(validate_authelia_policy("invalid").is_err());

        assert_eq!(validate_authelia_access("").unwrap(), "all");
        assert_eq!(validate_authelia_access("admins").unwrap(), "admins");
        assert!(validate_authelia_access("root").is_err());

        assert_eq!(
            normalize_bypass_paths("/api/, /webhooks/\n/api/").unwrap(),
            "/api/, /webhooks/"
        );
        assert!(normalize_bypass_paths("api/no-slash").is_err());
        assert!(normalize_bypass_paths("/bad;inject").is_err());
        assert!(normalize_bypass_paths("/bad'quote").is_err());

        assert_eq!(
            resolve_authelia_domain("", Some("example.be")).as_deref(),
            Some("auth.example.be")
        );
        assert_eq!(
            resolve_authelia_domain("sso", Some("example.be")).as_deref(),
            Some("sso.example.be")
        );
        assert_eq!(
            resolve_authelia_domain("login.other.org", Some("example.be")).as_deref(),
            Some("login.other.org")
        );
        assert!(validate_authelia_domain_input("bad domain!").is_err());
    }

    #[test]
    fn renders_users_database_yaml_with_argon2_and_groups() {
        let users = vec![
            AutheliaUserRow {
                username: "admin@example.be".to_string(),
                password_hash: "$argon2id$v=19$m=19456,t=2,p=1$salt$hash".to_string(),
                role: "superadmin".to_string(),
            },
            AutheliaUserRow {
                username: "alice".to_string(),
                password_hash: "$argon2id$v=19$m=19456,t=2,p=1$salt2$hash2".to_string(),
                role: "user".to_string(),
            },
        ];
        let yaml = render_users_database_yaml(&users, "example.be");
        assert!(yaml.contains("'admin@example.be':"));
        assert!(yaml.contains("email: 'admin@example.be'"));
        assert!(yaml.contains("- 'admins'"));
        assert!(yaml.contains("- 'users'"));
        assert!(yaml.contains("'alice':"));
        assert!(yaml.contains("email: 'alice@example.be'"));
        assert!(yaml.contains("password: '$argon2id$v=19$m=19456,t=2,p=1$salt2$hash2'"));
    }

    #[test]
    fn renders_authelia_v438_configuration_yaml_with_rules() {
        let secrets = AutheliaSecrets {
            session_secret: "a".repeat(64),
            storage_encryption_key: "b".repeat(64),
            jwt_secret: "c".repeat(64),
        };
        let hosts = vec![crate::proxy::ProxyHost {
            id: 1,
            domains: vec!["memos.example.be".to_string()],
            scheme: "http".to_string(),
            forward_host: "memos".to_string(),
            forward_port: 5230,
            ssl_enabled: true,
            force_ssl: true,
            websockets: true,
            client_max_body_size: "50m".to_string(),
            custom_nginx: String::new(),
            enabled: true,
            ssl_email: String::new(),
            fail2ban_enabled: false,
            authelia_policy: "two_factor".to_string(),
            authelia_access: "admins".to_string(),
            authelia_bypass_paths: "/api/, /health".to_string(),
            cert_exists: true,
            is_protected: false,
            created_at: 0,
            updated_at: 0,
        }];
        let yaml = render_authelia_config_yaml(
            "example.be",
            "auth.example.be",
            "one_factor",
            &hosts,
            &secrets,
        );
        assert!(yaml.contains("address: 'tcp://:9091'"));
        assert!(yaml.contains("implementation: 'AuthRequest'"));
        assert!(yaml.contains("disable: true"));
        assert!(yaml.contains("watch: true"));
        assert!(yaml.contains("domain: 'auth.example.be'\n      policy: 'bypass'"));
        assert!(yaml.contains("'^/api/'"));
        assert!(yaml.contains("'^/health'"));
        assert!(yaml.contains("subject:\n        - 'group:admins'"));
        assert!(yaml.contains("policy: 'two_factor'"));
    }
}
