use crate::docker_api::exec_in_container;
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use regex::Regex;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;
use tokio::sync::Mutex;

fn certbot_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize)]
pub struct DomainMigrationCandidate {
    pub host_id: i64,
    pub forward_target: String,
    pub old_domains: Vec<String>,
    pub new_domains: Vec<String>,
    pub had_ssl: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct BaseDomainMigrationInfo {
    pub old_base_domain: String,
    pub new_base_domain: String,
    pub protected_updated: Vec<DomainMigrationCandidate>,
    #[serde(default)]
    pub protected_pending: Vec<DomainMigrationCandidate>,
    pub app_candidates: Vec<DomainMigrationCandidate>,
}

#[derive(Deserialize)]
pub struct MigrateBaseDomainPayload {
    pub old_base_domain: String,
    pub new_base_domain: String,
    #[serde(default)]
    pub host_ids: Vec<i64>,
    #[serde(default)]
    pub issue_ssl: bool,
    #[serde(default)]
    pub include_protected_ssl: bool,
    #[serde(default)]
    pub include_protected_hosts: bool,
}

pub fn rewrite_domain_base(domain: &str, old_base: &str, new_base: &str) -> Option<String> {
    let d = domain.trim().to_lowercase();
    let old_b = old_base.trim().to_lowercase();
    let new_b = new_base.trim().to_lowercase();
    if d.is_empty() || old_b.is_empty() || new_b.is_empty() || old_b == new_b {
        return None;
    }
    if d == old_b {
        return Some(new_b);
    }
    let suffix = format!(".{old_b}");
    if let Some(prefix) = d.strip_suffix(&suffix) {
        if !prefix.is_empty() {
            return Some(format!("{prefix}.{new_b}"));
        }
    }
    None
}

pub fn rewrite_host_domains(
    domains: &[String],
    old_base: &str,
    new_base: &str,
) -> Option<Vec<String>> {
    let mut changed = false;
    let mut out = Vec::with_capacity(domains.len());
    let mut seen = HashSet::new();
    for raw in domains {
        let mapped = match rewrite_domain_base(raw, old_base, new_base) {
            Some(next) => {
                changed = true;
                next
            }
            None => raw.trim().to_lowercase(),
        };
        if !mapped.is_empty() && seen.insert(mapped.clone()) {
            out.push(mapped);
        }
    }
    if changed && !out.is_empty() {
        Some(out)
    } else {
        None
    }
}

fn host_matches_base_domain(domains: &[String], base: &str) -> bool {
    let b = base.trim().to_lowercase();
    if b.is_empty() {
        return false;
    }
    let suffix = format!(".{b}");
    domains.iter().any(|d| {
        let dl = d.trim().to_lowercase();
        dl == b || dl.ends_with(&suffix)
    })
}

fn spawn_background_certbot(
    state: AppState,
    host_id: i64,
    domains: Vec<String>,
    email: String,
    label: &'static str,
) {
    if domains.is_empty() || !email_regex().is_match(&email) || state.docker.is_none() {
        return;
    }
    tokio::spawn(async move {
        let _guard = certbot_lock().lock().await;
        let Some(docker) = state.docker.as_ref() else {
            return;
        };
        let joined = domains.join(", ");
        tracing::info!("Automatically provisioning Let's Encrypt SSL certificate for {label} ({joined})...");
        let mut cmd = vec![
            "certbot".to_string(),
            "certonly".to_string(),
            "--webroot".to_string(),
            "-w".to_string(),
            "/var/www/certbot".to_string(),
            "--email".to_string(),
            email.clone(),
            "--agree-tos".to_string(),
            "--non-interactive".to_string(),
            "--keep-until-expiring".to_string(),
            "--expand".to_string(),
        ];
        for d in &domains {
            cmd.push("-d".to_string());
            cmd.push(d.clone());
        }
        match exec_in_container(docker, &state.config.certbot_container, cmd).await {
            Ok((0, _)) => {
                if let Ok(Some(mut h)) = load_host_by_id(&state, host_id) {
                    if h.cert_exists {
                        h.ssl_enabled = true;
                        h.force_ssl = true;
                        h.ssl_email = email.clone();
                        h.updated_at = Utc::now().timestamp();
                        if write_and_apply_host(&state, &h).await.is_ok() {
                            if let Ok(conn) = state.db.lock() {
                                let _ = conn.execute(
                                    "UPDATE proxy_hosts SET ssl_enabled = 1, force_ssl = 1, ssl_email = ?1, updated_at = ?2 WHERE id = ?3",
                                    rusqlite::params![h.ssl_email, h.updated_at, host_id],
                                );
                            }
                            tracing::info!("SSL certificate enabled for {label} ({joined})");
                        }
                    }
                }
            }
            Ok((_, out)) => {
                tracing::warn!("Automatic Certbot issuance failed for {label} ({joined}): {out}");
            }
            Err(e) => {
                tracing::warn!("Certbot exec error for {label} ({joined}): {e}");
            }
        }
    });
}

async fn issue_cert_for_host_sync(
    state: &AppState,
    host_id: i64,
    email: &str,
) -> (bool, String) {
    let _guard = certbot_lock().lock().await;
    let Ok(Some(mut host)) = load_host_by_id(state, host_id) else {
        return (false, format!("[host #{host_id}] Proxy host not found."));
    };
    let label = host.domains.join(", ");
    let Some(docker) = state.docker.as_ref() else {
        return (false, format!("[{label}] Docker unavailable."));
    };
    host.enabled = true;
    if !host.cert_exists {
        host.ssl_enabled = false;
    }
    if let Err(err) = write_and_apply_host(state, &host).await {
        return (false, format!("[{label}] Failed to prepare Nginx HTTP block: {err}"));
    }

    let mut cmd = vec![
        "certbot".to_string(),
        "certonly".to_string(),
        "--webroot".to_string(),
        "-w".to_string(),
        "/var/www/certbot".to_string(),
        "--email".to_string(),
        email.to_string(),
        "--agree-tos".to_string(),
        "--non-interactive".to_string(),
        "--keep-until-expiring".to_string(),
        "--expand".to_string(),
    ];
    for d in &host.domains {
        cmd.push("-d".to_string());
        cmd.push(d.clone());
    }

    match exec_in_container(docker, &state.config.certbot_container, cmd).await {
        Ok((0, out)) => {
            let primary = host.domains.first().cloned().unwrap_or_default();
            host.cert_exists = cert_path(&state.config.letsencrypt_dir, &primary).exists();
            host.ssl_enabled = host.cert_exists;
            host.force_ssl = true;
            host.ssl_email = email.to_string();
            host.updated_at = Utc::now().timestamp();
            if let Err(err) = write_and_apply_host(state, &host).await {
                return (
                    false,
                    format!("[{label}] Certbot succeeded, but Nginx reload failed: {err}\n{out}"),
                );
            }
            if let Ok(conn) = state.db.lock() {
                let _ = conn.execute(
                    "UPDATE proxy_hosts SET ssl_enabled = ?1, force_ssl = 1, ssl_email = ?2, enabled = 1, updated_at = ?3 WHERE id = ?4",
                    rusqlite::params![
                        if host.ssl_enabled { 1 } else { 0 },
                        host.ssl_email,
                        host.updated_at,
                        host_id
                    ],
                );
            }
            (true, format!("[{label}] SSL certificate active.\n{}", out.trim()))
        }
        Ok((_, out)) => (
            false,
            format!("[{label}] Certbot failed:\n{}", out.trim()),
        ),
        Err(e) => (false, format!("[{label}] Certbot exec error: {e}")),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyHost {
    pub id: i64,
    pub domains: Vec<String>,
    pub scheme: String,
    pub forward_host: String,
    pub forward_port: u16,
    pub ssl_enabled: bool,
    pub force_ssl: bool,
    pub websockets: bool,
    pub client_max_body_size: String,
    pub custom_nginx: String,
    pub enabled: bool,
    pub ssl_email: String,
    pub fail2ban_enabled: bool,
    pub authelia_policy: String,
    pub authelia_access: String,
    pub authelia_bypass_paths: String,
    pub cert_exists: bool,
    pub is_protected: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Deserialize)]
pub struct ProxyHostPayload {
    pub domains: Vec<String>,
    pub scheme: Option<String>,
    pub forward_host: String,
    pub forward_port: u16,
    pub force_ssl: Option<bool>,
    pub websockets: Option<bool>,
    pub client_max_body_size: Option<String>,
    pub custom_nginx: Option<String>,
    pub enabled: Option<bool>,
    pub ssl_email: Option<String>,
    pub fail2ban_enabled: Option<bool>,
    pub authelia_policy: Option<String>,
    pub authelia_access: Option<String>,
    pub authelia_bypass_paths: Option<String>,
    pub attach_container: Option<String>,
}

#[derive(Deserialize)]
pub struct IssueSslPayload {
    pub email: String,
    pub force_ssl: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RedirectHost {
    pub id: i64,
    pub domains: Vec<String>,
    pub forward_scheme: String,
    pub forward_domain: String,
    pub http_code: u16,
    pub preserve_path: bool,
    pub ssl_enabled: bool,
    pub force_ssl: bool,
    pub custom_nginx: String,
    pub enabled: bool,
    pub ssl_email: String,
    pub cert_exists: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Deserialize)]
pub struct RedirectHostPayload {
    pub domains: Vec<String>,
    pub forward_scheme: Option<String>,
    pub forward_domain: String,
    pub http_code: Option<u16>,
    pub preserve_path: Option<bool>,
    pub force_ssl: Option<bool>,
    pub custom_nginx: Option<String>,
    pub enabled: Option<bool>,
    pub ssl_email: Option<String>,
}

fn redirect_conf_path(dir: &PathBuf, id: i64) -> PathBuf {
    dir.join(format!("redirect-{id}.conf"))
}

fn validate_redirect_payload(
    p: &RedirectHostPayload,
) -> Result<(Vec<String>, String, String, u16, bool), String> {
    let mut domains = Vec::new();
    let mut seen = HashSet::new();
    for raw in &p.domains {
        let d = raw.trim().to_lowercase();
        if d.is_empty() {
            continue;
        }
        if !domain_regex().is_match(&d) {
            return Err(format!("Invalid source domain name: '{d}'."));
        }
        if seen.insert(d.clone()) {
            domains.push(d);
        }
    }
    if domains.is_empty() {
        return Err("At least one source domain name is required.".to_string());
    }

    let scheme = p
        .forward_scheme
        .as_deref()
        .unwrap_or("https")
        .trim()
        .to_lowercase();
    if scheme != "https" && scheme != "http" && scheme != "$scheme" {
        return Err("Redirect scheme must be 'https', 'http', or '$scheme'.".to_string());
    }

    let preserve_path = p.preserve_path.unwrap_or(true);
    let mut target = p.forward_domain.trim().to_string();
    if let Some(rest) = target
        .strip_prefix("https://")
        .or_else(|| target.strip_prefix("http://"))
    {
        target = rest.to_string();
    }
    if preserve_path {
        target = target.trim_end_matches('/').to_string();
    }
    if target.is_empty()
        || target.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, ';' | '{' | '}' | '\'' | '"' | '\\' | '$')
        })
    {
        return Err("Invalid redirect destination domain or URL path.".to_string());
    }
    let host_part = target.split('/').next().unwrap_or("");
    let bare_host = match host_part.rsplit_once(':') {
        Some((h, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => h,
        _ => host_part,
    };
    if bare_host.is_empty() || !domain_regex().is_match(bare_host) {
        return Err(format!(
            "Invalid destination host '{bare_host}'. Example: apps.example.com"
        ));
    }

    let http_code = p.http_code.unwrap_or(301);
    if !matches!(http_code, 301 | 302 | 307 | 308) {
        return Err("HTTP redirect status code must be 301, 302, 307, or 308.".to_string());
    }

    Ok((domains, scheme, target, http_code, preserve_path))
}

pub(crate) fn find_conflicting_domain(
    state: &AppState,
    domains: &[String],
    ignore_proxy_id: Option<i64>,
    ignore_redirect_id: Option<i64>,
) -> Option<String> {
    if let Ok(hosts) = load_all_hosts(state) {
        for h in hosts {
            if Some(h.id) == ignore_proxy_id {
                continue;
            }
            for d in &h.domains {
                if domains.iter().any(|cand| cand.eq_ignore_ascii_case(d)) {
                    return Some(d.clone());
                }
            }
        }
    }
    if let Ok(redirects) = load_all_redirects(state) {
        for r in redirects {
            if Some(r.id) == ignore_redirect_id {
                continue;
            }
            for d in &r.domains {
                if domains.iter().any(|cand| cand.eq_ignore_ascii_case(d)) {
                    return Some(d.clone());
                }
            }
        }
    }
    None
}

fn render_redirect_nginx_config(host: &RedirectHost) -> String {
    if !host.enabled {
        return format!("# Disabled redirect host #{}\n", host.id);
    }

    let server_names = host.domains.join(" ");
    let primary = host.domains.first().cloned().unwrap_or_default();
    let target = if host.preserve_path {
        format!("{}://{}$request_uri", host.forward_scheme, host.forward_domain)
    } else {
        format!("{}://{}", host.forward_scheme, host.forward_domain)
    };
    let redirect_block = format!(
        "    location / {{\n        return {} {};\n    }}\n",
        host.http_code, target
    );
    let custom = if host.custom_nginx.trim().is_empty() {
        String::new()
    } else {
        format!("\n{}\n", host.custom_nginx.trim())
    };

    if host.ssl_enabled && host.cert_exists && !primary.is_empty() {
        let http_body = if host.force_ssl {
            "    location / {\n        return 301 https://$host$request_uri;\n    }\n".to_string()
        } else {
            format!("{redirect_block}{custom}")
        };
        format!(
            "# Auto-generated by StackyDeck (redirect #{id})\nserver {{\n    listen 80;\n    listen [::]:80;\n    server_name {server_names};\n\n    location /.well-known/acme-challenge/ {{\n        root /var/www/certbot;\n    }}\n\n{http_body}}}\n\nserver {{\n    listen 443 ssl;\n    listen [::]:443 ssl;\n    http2 on;\n    server_name {server_names};\n\n    ssl_certificate /etc/letsencrypt/live/{primary}/fullchain.pem;\n    ssl_certificate_key /etc/letsencrypt/live/{primary}/privkey.pem;\n    ssl_protocols TLSv1.2 TLSv1.3;\n    ssl_prefer_server_ciphers off;\n    ssl_session_cache shared:SSL:10m;\n    ssl_session_timeout 1d;\n\n{redirect_block}{custom}}}\n",
            id = host.id,
        )
    } else {
        format!(
            "# Auto-generated by StackyDeck (redirect #{id})\nserver {{\n    listen 80;\n    listen [::]:80;\n    server_name {server_names};\n\n    location /.well-known/acme-challenge/ {{\n        root /var/www/certbot;\n    }}\n\n{redirect_block}{custom}}}\n",
            id = host.id,
        )
    }
}

fn load_redirect_by_id(state: &AppState, id: i64) -> Result<Option<RedirectHost>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.query_row(
        "SELECT id, domains, forward_scheme, forward_domain, http_code, preserve_path, ssl_enabled, force_ssl, custom_nginx, enabled, ssl_email, created_at, updated_at
         FROM redirect_hosts WHERE id = ?1",
        [id],
        |row| {
            let domains_str: String = row.get(1)?;
            let domains: Vec<String> = domains_str
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let primary = domains.first().cloned().unwrap_or_default();
            let cert_exists = !primary.is_empty()
                && cert_path(&state.config.letsencrypt_dir, &primary).exists();
            Ok(RedirectHost {
                id: row.get(0)?,
                domains,
                forward_scheme: row.get(2)?,
                forward_domain: row.get(3)?,
                http_code: row.get::<_, i64>(4)? as u16,
                preserve_path: row.get::<_, i64>(5)? != 0,
                ssl_enabled: row.get::<_, i64>(6)? != 0,
                force_ssl: row.get::<_, i64>(7)? != 0,
                custom_nginx: row.get(8)?,
                enabled: row.get::<_, i64>(9)? != 0,
                ssl_email: row.get(10)?,
                cert_exists,
                created_at: row.get(11)?,
                updated_at: row.get(12)?,
            })
        },
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub fn load_all_redirects(state: &AppState) -> Result<Vec<RedirectHost>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, domains, forward_scheme, forward_domain, http_code, preserve_path, ssl_enabled, force_ssl, custom_nginx, enabled, ssl_email, created_at, updated_at
             FROM redirect_hosts ORDER BY id ASC",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            let domains_str: String = row.get(1)?;
            let domains: Vec<String> = domains_str
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let primary = domains.first().cloned().unwrap_or_default();
            let cert_exists = !primary.is_empty()
                && cert_path(&state.config.letsencrypt_dir, &primary).exists();
            Ok(RedirectHost {
                id: row.get(0)?,
                domains,
                forward_scheme: row.get(2)?,
                forward_domain: row.get(3)?,
                http_code: row.get::<_, i64>(4)? as u16,
                preserve_path: row.get::<_, i64>(5)? != 0,
                ssl_enabled: row.get::<_, i64>(6)? != 0,
                force_ssl: row.get::<_, i64>(7)? != 0,
                custom_nginx: row.get(8)?,
                enabled: row.get::<_, i64>(9)? != 0,
                ssl_email: row.get(10)?,
                cert_exists,
                created_at: row.get(11)?,
                updated_at: row.get(12)?,
            })
        })
        .map_err(|e| e.to_string())?;

    Ok(rows.filter_map(Result::ok).collect())
}

async fn write_and_apply_redirect(state: &AppState, host: &RedirectHost) -> Result<String, String> {
    let path = redirect_conf_path(&state.config.nginx_conf_dir, host.id);
    let previous = fs::read_to_string(&path).ok();
    let rendered = render_redirect_nginx_config(host);

    fs::write(&path, &rendered).map_err(|e| format!("Failed to write Nginx redirect config: {e}"))?;

    match test_and_reload_nginx(state).await {
        Ok(out) => Ok(out),
        Err(err) => {
            match previous {
                Some(old) => {
                    let _ = fs::write(&path, old);
                }
                None => {
                    let _ = fs::remove_file(&path);
                }
            }
            Err(err)
        }
    }
}

fn domain_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$")
            .unwrap()
    })
}

fn host_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9._-]+$").unwrap())
}

fn body_size_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[0-9]+[kKmMgG]?$").unwrap())
}

fn email_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[^\s@;]+@[^\s@;]+\.[^\s@;]+$").unwrap())
}

pub fn derive_base_domain(admin_domain: Option<&str>) -> Option<String> {
    let raw = admin_domain?.trim().to_lowercase();
    if raw.is_empty() || !raw.contains('.') {
        return None;
    }
    if let Some(rest) = raw.strip_prefix("deck.") {
        if rest.contains('.') {
            return Some(rest.to_string());
        }
    }
    Some(raw)
}

pub fn is_authelia_proxy_host(forward_host: &str, forward_port: u16) -> bool {
    let h = forward_host.trim().to_ascii_lowercase();
    forward_port == crate::authelia::AUTHELIA_PORT
        && h == crate::authelia::AUTHELIA_CONTAINER_NAME
}

pub fn is_stackydeck_proxy_host(forward_host: &str, forward_port: u16) -> bool {
    let h = forward_host.trim().to_lowercase();
    is_authelia_proxy_host(forward_host, forward_port)
        || (forward_port == 3001
            && (h == "stackydeck"
                || h == "127.0.0.1"
                || h == "localhost"
                || h == "host.docker.internal"))
}

fn is_admin_deck_host(
    h: &ProxyHost,
    homepage_id: Option<i64>,
    authelia_id: Option<i64>,
) -> bool {
    h.is_protected
        && Some(h.id) != homepage_id
        && Some(h.id) != authelia_id
        && !is_authelia_proxy_host(&h.forward_host, h.forward_port)
}

pub fn domain_exists(state: &AppState, domain: &str) -> bool {
    let needle = domain.trim().to_lowercase();
    find_conflicting_domain(state, &[needle], None, None).is_some()
}

fn validate_payload(p: &ProxyHostPayload) -> Result<Vec<String>, String> {
    let domains: Vec<String> = p
        .domains
        .iter()
        .map(|d| d.trim().to_lowercase())
        .filter(|d| !d.is_empty())
        .collect();
    if domains.is_empty() {
        return Err("At least one domain name is required.".to_string());
    }
    for d in &domains {
        if !domain_regex().is_match(d) {
            return Err(format!("Invalid domain: {d}"));
        }
    }
    let scheme = p.scheme.as_deref().unwrap_or("http");
    if scheme != "http" && scheme != "https" {
        return Err("Target scheme must be http or https.".to_string());
    }
    if !host_regex().is_match(p.forward_host.trim()) {
        return Err("Invalid target host (container name, IP, or hostname).".to_string());
    }
    if p.forward_port == 0 {
        return Err("Invalid target port (1-65535).".to_string());
    }
    let max_body = p.client_max_body_size.as_deref().unwrap_or("50m").trim();
    if !body_size_regex().is_match(max_body) {
        return Err("Invalid client_max_body_size (e.g. 50m, 100M, 1g).".to_string());
    }
    Ok(domains)
}

fn cert_path(letsencrypt_dir: &std::path::Path, primary_domain: &str) -> PathBuf {
    letsencrypt_dir
        .join("live")
        .join(primary_domain)
        .join("fullchain.pem")
}

fn conf_path(nginx_conf_dir: &std::path::Path, id: i64) -> PathBuf {
    nginx_conf_dir.join(format!("stackydeck-host-{id}.conf"))
}

pub fn render_nginx_config(host: &ProxyHost) -> String {
    render_nginx_config_with_authelia(host, false)
}

pub fn render_nginx_config_with_authelia(host: &ProxyHost, authelia_active: bool) -> String {
    if !host.enabled {
        return format!(
            "# StackyDeck proxy host #{} ({}) disabled\n",
            host.id,
            host.domains.join(", ")
        );
    }

    let server_names = host.domains.join(" ");
    let primary = host.domains.first().cloned().unwrap_or_default();
    let upstream = format!("{}://{}:{}", host.scheme, host.forward_host, host.forward_port);

    let ws_block = if host.websockets {
        "        proxy_http_version 1.1;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection $connection_upgrade;\n"
    } else {
        "        proxy_http_version 1.1;\n"
    };

    let authelia_buffers = if is_authelia_proxy_host(&host.forward_host, host.forward_port) {
        "        proxy_buffer_size 128k;\n        proxy_buffers 4 256k;\n        proxy_busy_buffers_size 256k;\n"
    } else {
        ""
    };

    let use_authelia =
        authelia_active && !host.is_protected && host.authelia_policy != "none";

    let authz_location_block = if use_authelia {
        format!(
            "    location /internal/authelia/authz {{\n        internal;\n        set $upstream_authelia http://{authelia_host}:{authelia_port}/api/authz/auth-request;\n        proxy_pass $upstream_authelia;\n        proxy_pass_request_body off;\n        proxy_set_header Content-Length \"\";\n        proxy_set_header Connection \"\";\n        proxy_set_header X-Original-Method $request_method;\n        proxy_set_header X-Original-URL $scheme://$http_host$request_uri;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Host $http_host;\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_set_header X-Forwarded-URI $request_uri;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_next_upstream error timeout invalid_header http_500 http_502 http_503 http_504;\n        proxy_read_timeout 60s;\n    }}\n\n",
            authelia_host = crate::authelia::AUTHELIA_CONTAINER_NAME,
            authelia_port = crate::authelia::AUTHELIA_PORT,
        )
    } else {
        String::new()
    };

    let auth_directives = if use_authelia {
        "        auth_request /internal/authelia/authz;\n        auth_request_set $authelia_user $upstream_http_remote_user;\n        auth_request_set $authelia_groups $upstream_http_remote_groups;\n        auth_request_set $authelia_name $upstream_http_remote_name;\n        auth_request_set $authelia_email $upstream_http_remote_email;\n        auth_request_set $authelia_redirection_url $upstream_http_location;\n        error_page 401 =302 $authelia_redirection_url;\n        proxy_set_header Remote-User $authelia_user;\n        proxy_set_header Remote-Groups $authelia_groups;\n        proxy_set_header Remote-Name $authelia_name;\n        proxy_set_header Remote-Email $authelia_email;\n"
    } else {
        ""
    };

    let custom = if host.custom_nginx.trim().is_empty() {
        String::new()
    } else {
        let indented: Vec<String> = host
            .custom_nginx
            .lines()
            .map(|l| format!("    {l}"))
            .collect();
        format!("\n    # Custom directives\n{}\n", indented.join("\n"))
    };

    let location_block = format!(
        "{authz_location_block}    location / {{\n{auth_directives}        set $upstream {upstream};\n        proxy_pass $upstream;\n{ws_block}{authelia_buffers}        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_read_timeout 300s;\n        proxy_send_timeout 300s;\n    }}\n"
    );

    let access_log_line = if host.fail2ban_enabled {
        "    access_log /var/log/nginx/fail2ban-access.log;\n"
    } else {
        ""
    };

    if host.ssl_enabled && host.cert_exists {
        let http_body = if host.force_ssl {
            "    location / {\n        return 301 https://$host$request_uri;\n    }\n".to_string()
        } else {
            format!(
                "{access_log_line}    resolver 127.0.0.11 valid=30s ipv6=off;\n    client_max_body_size {};\n{location_block}{custom}",
                host.client_max_body_size
            )
        };

        format!(
            "# Auto-generated by StackyDeck (host #{id})\nserver {{\n    listen 80;\n    listen [::]:80;\n    server_name {server_names};\n\n    location /.well-known/acme-challenge/ {{\n        root /var/www/certbot;\n    }}\n\n{http_body}}}\n\nserver {{\n    listen 443 ssl;\n    listen [::]:443 ssl;\n    http2 on;\n    server_name {server_names};\n\n    ssl_certificate /etc/letsencrypt/live/{primary}/fullchain.pem;\n    ssl_certificate_key /etc/letsencrypt/live/{primary}/privkey.pem;\n    ssl_protocols TLSv1.2 TLSv1.3;\n    ssl_prefer_server_ciphers off;\n    ssl_session_cache shared:SSL:10m;\n    ssl_session_timeout 1d;\n\n{access_log_line}    resolver 127.0.0.11 valid=30s ipv6=off;\n    client_max_body_size {max_body};\n\n{location_block}{custom}}}\n",
            id = host.id,
            max_body = host.client_max_body_size,
        )
    } else {
        format!(
            "# Auto-generated by StackyDeck (host #{id})\nserver {{\n    listen 80;\n    listen [::]:80;\n    server_name {server_names};\n\n    location /.well-known/acme-challenge/ {{\n        root /var/www/certbot;\n    }}\n\n{access_log_line}    resolver 127.0.0.11 valid=30s ipv6=off;\n    client_max_body_size {max_body};\n\n{location_block}{custom}}}\n",
            id = host.id,
            max_body = host.client_max_body_size,
        )
    }
}

fn load_host_by_id(state: &AppState, id: i64) -> Result<Option<ProxyHost>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.query_row(
        "SELECT id, domains, scheme, forward_host, forward_port, ssl_enabled, force_ssl, websockets, client_max_body_size, custom_nginx, enabled, ssl_email, created_at, updated_at, fail2ban_enabled, authelia_policy, authelia_access, authelia_bypass_paths
         FROM proxy_hosts WHERE id = ?1",
        [id],
        |row| {
            let domains_str: String = row.get(1)?;
            let domains: Vec<String> = domains_str
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let primary = domains.first().cloned().unwrap_or_default();
            let cert_exists = !primary.is_empty()
                && cert_path(&state.config.letsencrypt_dir, &primary).exists();
            let forward_host: String = row.get(3)?;
            let forward_port = row.get::<_, i64>(4)? as u16;
            let is_protected = is_stackydeck_proxy_host(&forward_host, forward_port);
            Ok(ProxyHost {
                id: row.get(0)?,
                domains,
                scheme: row.get(2)?,
                forward_host,
                forward_port,
                ssl_enabled: row.get::<_, i64>(5)? != 0,
                force_ssl: row.get::<_, i64>(6)? != 0,
                websockets: row.get::<_, i64>(7)? != 0,
                client_max_body_size: row.get(8)?,
                custom_nginx: row.get(9)?,
                enabled: row.get::<_, i64>(10)? != 0,
                ssl_email: row.get(11)?,
                fail2ban_enabled: row.get::<_, i64>(14)? != 0,
                authelia_policy: row.get::<_, String>(15).unwrap_or_else(|_| "none".to_string()),
                authelia_access: row.get::<_, String>(16).unwrap_or_else(|_| "all".to_string()),
                authelia_bypass_paths: row.get::<_, String>(17).unwrap_or_default(),
                cert_exists,
                is_protected,
                created_at: row.get(12)?,
                updated_at: row.get(13)?,
            })
        },
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub fn load_all_hosts(state: &AppState) -> Result<Vec<ProxyHost>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, domains, scheme, forward_host, forward_port, ssl_enabled, force_ssl, websockets, client_max_body_size, custom_nginx, enabled, ssl_email, created_at, updated_at, fail2ban_enabled, authelia_policy, authelia_access, authelia_bypass_paths
             FROM proxy_hosts ORDER BY id ASC",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            let domains_str: String = row.get(1)?;
            let domains: Vec<String> = domains_str
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let primary = domains.first().cloned().unwrap_or_default();
            let cert_exists = !primary.is_empty()
                && cert_path(&state.config.letsencrypt_dir, &primary).exists();
            let forward_host: String = row.get(3)?;
            let forward_port = row.get::<_, i64>(4)? as u16;
            let is_protected = is_stackydeck_proxy_host(&forward_host, forward_port);
            Ok(ProxyHost {
                id: row.get(0)?,
                domains,
                scheme: row.get(2)?,
                forward_host,
                forward_port,
                ssl_enabled: row.get::<_, i64>(5)? != 0,
                force_ssl: row.get::<_, i64>(6)? != 0,
                websockets: row.get::<_, i64>(7)? != 0,
                client_max_body_size: row.get(8)?,
                custom_nginx: row.get(9)?,
                enabled: row.get::<_, i64>(10)? != 0,
                ssl_email: row.get(11)?,
                fail2ban_enabled: row.get::<_, i64>(14)? != 0,
                authelia_policy: row.get::<_, String>(15).unwrap_or_else(|_| "none".to_string()),
                authelia_access: row.get::<_, String>(16).unwrap_or_else(|_| "all".to_string()),
                authelia_bypass_paths: row.get::<_, String>(17).unwrap_or_default(),
                cert_exists,
                is_protected,
                created_at: row.get(12)?,
                updated_at: row.get(13)?,
            })
        })
        .map_err(|e| e.to_string())?;

    let list: Vec<ProxyHost> = rows.filter_map(Result::ok).collect();
    Ok(list)
}

async fn test_and_reload_nginx(state: &AppState) -> Result<String, String> {
    let Some(docker) = state.docker.as_ref() else {
        return Ok("Docker unavailable (Nginx reload skipped in local mode).".to_string());
    };

    let (code, test_out) = exec_in_container(
        docker,
        &state.config.nginx_container,
        vec!["nginx".into(), "-t".into()],
    )
    .await?;

    if code != 0 {
        return Err(format!("Nginx config validation (nginx -t) failed:\n{test_out}"));
    }

    let (rc, reload_out) = exec_in_container(
        docker,
        &state.config.nginx_container,
        vec!["nginx".into(), "-s".into(), "reload".into()],
    )
    .await?;

    if rc != 0 {
        return Err(format!("Nginx reload failed:\n{reload_out}"));
    }

    Ok(format!("{test_out}\n{reload_out}").trim().to_string())
}

async fn write_and_apply_host(state: &AppState, host: &ProxyHost) -> Result<String, String> {
    let path = conf_path(&state.config.nginx_conf_dir, host.id);
    let previous = fs::read_to_string(&path).ok();
    let authelia_active = crate::authelia::effective_authelia_enabled(state);
    let rendered = render_nginx_config_with_authelia(host, authelia_active);

    fs::write(&path, &rendered).map_err(|e| format!("Failed to write Nginx config: {e}"))?;

    match test_and_reload_nginx(state).await {
        Ok(out) => Ok(out),
        Err(err) => {
            // Rollback immediately so Nginx never stays broken
            match previous {
                Some(old) => {
                    let _ = fs::write(&path, old);
                }
                None => {
                    let _ = fs::remove_file(&path);
                }
            }
            Err(err)
        }
    }
}

/// Regenerates all proxy and redirect host files on startup to guarantee disk matches SQLite.
pub async fn sync_all_configs(state: &AppState) {
    let authelia_active = crate::authelia::effective_authelia_enabled(state);
    if let Ok(hosts) = load_all_hosts(state) {
        for h in &hosts {
            let path = conf_path(&state.config.nginx_conf_dir, h.id);
            let _ = fs::write(&path, render_nginx_config_with_authelia(h, authelia_active));
        }
    }
    if let Ok(redirects) = load_all_redirects(state) {
        for r in &redirects {
            let path = redirect_conf_path(&state.config.nginx_conf_dir, r.id);
            let _ = fs::write(&path, render_redirect_nginx_config(r));
        }
    }
    let _ = test_and_reload_nginx(state).await;
}

/// Automatically registers the StackyDeck admin domain (e.g. `deck.example.be`) as a Nginx Proxy Host
/// and provisions its Let's Encrypt HTTPS certificate if `STACKYDECK_ADMIN_EMAIL` is configured.
pub async fn bootstrap_admin_host(state: AppState) {
    let Some(domain) = state.config.admin_domain.clone() else {
        return;
    };
    if !domain_regex().is_match(&domain) {
        tracing::warn!("Invalid STACKYDECK_ADMIN_DOMAIN ignored: {domain}");
        return;
    }

    let email = state.config.admin_email.clone().unwrap_or_default();

    // Reuse existing protected non-homepage admin host (including after base_domain migration)
    // instead of recreating a stale STACKYDECK_ADMIN_DOMAIN entry.
    let homepage_id = crate::settings::read_homepage_proxy_host_id(&state);
    let authelia_id = crate::authelia::read_authelia_proxy_host_id(&state);
    let existing_id = load_all_hosts(&state).ok().and_then(|hosts| {
        hosts
            .iter()
            .find(|h| h.domains.iter().any(|d| d == &domain))
            .or_else(|| {
                hosts
                    .iter()
                    .find(|h| is_admin_deck_host(h, homepage_id, authelia_id))
            })
            .map(|h| h.id)
    });

    let host_id = match existing_id {
        Some(id) => id,
        None => {
            let now = Utc::now().timestamp();
            let conn = match state.db.lock() {
                Ok(c) => c,
                Err(_) => return,
            };
            if let Err(e) = conn.execute(
                "INSERT INTO proxy_hosts (domains, scheme, forward_host, forward_port, ssl_enabled, force_ssl, websockets, client_max_body_size, custom_nginx, enabled, ssl_email, created_at, updated_at)
                 VALUES (?1, 'http', 'stackydeck', 3001, 0, 1, 1, '50m', '', 1, ?2, ?3, ?3)",
                rusqlite::params![domain, email, now],
            ) {
                tracing::warn!("Failed to create admin host {domain}: {e}");
                return;
            }
            conn.last_insert_rowid()
        }
    };

    let Ok(Some(mut host)) = load_host_by_id(&state, host_id) else {
        return;
    };

    // If certificate already exists on disk, ensure SSL is enabled right away
    if host.cert_exists && !host.ssl_enabled {
        host.ssl_enabled = true;
        host.force_ssl = true;
        if let Ok(conn) = state.db.lock() {
            let _ = conn.execute(
                "UPDATE proxy_hosts SET ssl_enabled = 1, force_ssl = 1 WHERE id = ?1",
                [host_id],
            );
        }
    }

    if let Err(e) = write_and_apply_host(&state, &host).await {
        tracing::warn!("Failed to apply admin Nginx config ({}): {e}", host.domains.join(", "));
        return;
    }
    tracing::info!("Admin proxy host configured for {} -> stackydeck:3001", host.domains.join(", "));

    // Provision Let's Encrypt certificate asynchronously if email is valid and cert not yet issued
    if !host.cert_exists && email_regex().is_match(&email) {
        let domains = host.domains.clone();
        spawn_background_certbot(state.clone(), host_id, domains, email, "admin");
    }
}

pub fn effective_admin_domain(state: &AppState) -> Option<String> {
    let homepage_id = crate::settings::read_homepage_proxy_host_id(state);
    let authelia_id = crate::authelia::read_authelia_proxy_host_id(state);
    let base_dom = crate::settings::effective_base_domain(state);
    if let Ok(hosts) = load_all_hosts(state) {
        let candidates: Vec<ProxyHost> = hosts
            .into_iter()
            .filter(|h| is_admin_deck_host(h, homepage_id, authelia_id))
            .collect();
        let chosen = base_dom
            .as_deref()
            .and_then(|b| {
                candidates
                    .iter()
                    .find(|h| host_matches_base_domain(&h.domains, b))
            })
            .or_else(|| candidates.first());
        if let Some(h) = chosen {
            if let Some(dom) = h.domains.first().map(|d| d.trim().to_lowercase()) {
                if !dom.is_empty() {
                    return Some(dom);
                }
            }
        }
    }
    state
        .config
        .admin_domain
        .as_deref()
        .map(|d| d.trim().to_lowercase())
        .filter(|d| !d.is_empty())
}

pub async fn migrate_protected_admin_hosts(
    state: &AppState,
    old_base: &str,
    new_base: &str,
    sync_ssl: bool,
) -> Vec<DomainMigrationCandidate> {
    let homepage_id = crate::settings::read_homepage_proxy_host_id(state);
    let authelia_id = crate::authelia::read_authelia_proxy_host_id(state);
    let email = crate::settings::effective_ssl_email(state).unwrap_or_default();
    let Ok(hosts) = load_all_hosts(state) else {
        return Vec::new();
    };
    let mut updated = Vec::new();
    for mut host in hosts {
        if !is_admin_deck_host(&host, homepage_id, authelia_id) {
            continue;
        }
        let Some(new_domains) = rewrite_host_domains(&host.domains, old_base, new_base) else {
            continue;
        };
        let old_domains = host.domains.clone();
        let had_ssl = host.ssl_enabled && host.cert_exists;
        let primary = new_domains.first().cloned().unwrap_or_default();
        let cert_exists = !primary.is_empty()
            && cert_path(&state.config.letsencrypt_dir, &primary).exists();
        let joined = new_domains.join(",");
        let next_email = if email.is_empty() {
            host.ssl_email.clone()
        } else {
            email.clone()
        };
        let now = Utc::now().timestamp();
        let updated_ok = state
            .db
            .lock()
            .ok()
            .and_then(|conn| {
                conn.execute(
                    "UPDATE proxy_hosts SET domains = ?1, ssl_enabled = ?2, ssl_email = ?3, updated_at = ?4 WHERE id = ?5",
                    rusqlite::params![
                        joined,
                        if cert_exists { 1 } else { 0 },
                        next_email,
                        now,
                        host.id
                    ],
                )
                .ok()
            })
            .is_some();
        if !updated_ok {
            continue;
        }
        host.domains = new_domains.clone();
        host.cert_exists = cert_exists;
        host.ssl_enabled = cert_exists;
        host.ssl_email = next_email.clone();
        host.updated_at = now;
        if let Err(e) = write_and_apply_host(state, &host).await {
            tracing::warn!(
                "Failed to apply migrated admin Nginx config ({}): {e}",
                host.domains.join(", ")
            );
        }
        if !cert_exists && email_regex().is_match(&next_email) && state.docker.is_some() {
            if sync_ssl {
                let (ok, msg) = issue_cert_for_host_sync(state, host.id, &next_email).await;
                if ok {
                    tracing::info!("SSL certificate enabled for migrated admin host: {msg}");
                } else {
                    tracing::warn!("SSL issuance failed for migrated admin host (HTTP remains active): {msg}");
                }
            } else {
                spawn_background_certbot(
                    state.clone(),
                    host.id,
                    new_domains.clone(),
                    next_email,
                    "migrated admin",
                );
            }
        }
        updated.push(DomainMigrationCandidate {
            host_id: host.id,
            forward_target: format!("{}:{}", host.forward_host, host.forward_port),
            old_domains,
            new_domains,
            had_ssl,
        });
    }
    updated
}

pub fn find_app_domain_migration_candidates(
    state: &AppState,
    old_base: &str,
    new_base: &str,
) -> Vec<DomainMigrationCandidate> {
    let Ok(hosts) = load_all_hosts(state) else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    for host in hosts {
        if host.is_protected {
            continue;
        }
        if let Some(new_domains) = rewrite_host_domains(&host.domains, old_base, new_base) {
            candidates.push(DomainMigrationCandidate {
                host_id: host.id,
                forward_target: format!("{}:{}", host.forward_host, host.forward_port),
                old_domains: host.domains,
                new_domains,
                had_ssl: host.ssl_enabled && host.cert_exists,
            });
        }
    }
    candidates
}

pub fn detect_pending_base_domain_migrations(state: &AppState) -> Vec<BaseDomainMigrationInfo> {
    let Some(new_base) = crate::settings::effective_base_domain(state) else {
        return Vec::new();
    };
    let new_base = new_base.trim().to_lowercase();
    if new_base.is_empty() {
        return Vec::new();
    }
    let Ok(hosts) = load_all_hosts(state) else {
        return Vec::new();
    };

    let mut old_bases: HashSet<String> = HashSet::new();
    if let Some(adm_base) = derive_base_domain(state.config.admin_domain.as_deref()) {
        if adm_base != new_base && domain_regex().is_match(&adm_base) {
            old_bases.insert(adm_base);
        }
    }
    for host in &hosts {
        for raw_d in &host.domains {
            let dl = raw_d.trim().to_lowercase();
            if host_matches_base_domain(&[dl.clone()], &new_base) {
                continue;
            }
            if let Some((_, rest)) = dl.split_once('.') {
                if rest != new_base && rest.contains('.') && domain_regex().is_match(rest) {
                    old_bases.insert(rest.to_string());
                }
            }
        }
    }

    let mut results = Vec::new();
    for old_base in old_bases {
        let mut protected_pending = Vec::new();
        let mut app_candidates = Vec::new();
        for host in &hosts {
            if let Some(new_domains) = rewrite_host_domains(&host.domains, &old_base, &new_base) {
                let cand = DomainMigrationCandidate {
                    host_id: host.id,
                    forward_target: format!("{}:{}", host.forward_host, host.forward_port),
                    old_domains: host.domains.clone(),
                    new_domains,
                    had_ssl: host.ssl_enabled && host.cert_exists,
                };
                if host.is_protected {
                    protected_pending.push(cand);
                } else {
                    app_candidates.push(cand);
                }
            }
        }
        if !protected_pending.is_empty() || !app_candidates.is_empty() {
            results.push(BaseDomainMigrationInfo {
                old_base_domain: old_base,
                new_base_domain: new_base.clone(),
                protected_updated: Vec::new(),
                protected_pending,
                app_candidates,
            });
        }
    }

    results.sort_by(|a, b| {
        let count_a = a.protected_pending.len() + a.app_candidates.len();
        let count_b = b.protected_pending.len() + b.app_candidates.len();
        count_b
            .cmp(&count_a)
            .then_with(|| a.old_base_domain.cmp(&b.old_base_domain))
    });
    results
}

pub async fn pending_migrations(State(state): State<AppState>) -> Response {
    Json(detect_pending_base_domain_migrations(&state)).into_response()
}

pub async fn migrate_base_domain_hosts(
    State(state): State<AppState>,
    Json(payload): Json<MigrateBaseDomainPayload>,
) -> Response {
    let old_base = payload.old_base_domain.trim().to_lowercase();
    let new_base = payload.new_base_domain.trim().to_lowercase();
    if !domain_regex().is_match(&old_base)
        || !domain_regex().is_match(&new_base)
        || old_base == new_base
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "Provide two distinct valid base domains."
            })),
        )
            .into_response();
    }

    let mut logs: Vec<String> = Vec::new();
    let mut migrated_count = 0usize;
    let mut migration_errors = 0usize;
    let mut migrated_host_ids: Vec<i64> = Vec::new();
    let mut migrated_admin_host = false;
    let mut seen_ids = HashSet::new();
    let homepage_id = crate::settings::read_homepage_proxy_host_id(&state);
    let default_email = crate::settings::effective_ssl_email(&state).unwrap_or_default();

    for host_id in payload.host_ids {
        if !seen_ids.insert(host_id) {
            continue;
        }
        let Ok(Some(mut host)) = load_host_by_id(&state, host_id) else {
            logs.push(format!("[host #{host_id}] Skipped: proxy host not found."));
            migration_errors += 1;
            continue;
        };
        if host.is_protected && !payload.include_protected_hosts {
            continue;
        }
        let Some(new_domains) = rewrite_host_domains(&host.domains, &old_base, &new_base) else {
            continue;
        };

        // Ensure rewritten domains don't collide with another host
        let conflict = load_all_hosts(&state).ok().and_then(|all| {
            all.into_iter().find_map(|other| {
                if other.id == host.id {
                    return None;
                }
                other
                    .domains
                    .iter()
                    .find(|d| new_domains.iter().any(|nd| nd.eq_ignore_ascii_case(d)))
                    .cloned()
            })
        });
        if let Some(dup) = conflict {
            logs.push(format!(
                "[{}] Conflict: domain '{dup}' is already used by another proxy host.",
                host.domains.join(", ")
            ));
            migration_errors += 1;
            continue;
        }

        let old_label = host.domains.join(", ");
        let new_label = new_domains.join(", ");
        let primary = new_domains.first().cloned().unwrap_or_default();
        let cert_exists = !primary.is_empty()
            && cert_path(&state.config.letsencrypt_dir, &primary).exists();
        let next_email = if default_email.is_empty() {
            host.ssl_email.clone()
        } else {
            default_email.clone()
        };
        let now = Utc::now().timestamp();
        let db_res = state.db.lock().map_err(|e| e.to_string()).and_then(|conn| {
            conn.execute(
                "UPDATE proxy_hosts SET domains = ?1, ssl_enabled = ?2, ssl_email = ?3, updated_at = ?4 WHERE id = ?5",
                rusqlite::params![
                    new_domains.join(","),
                    if cert_exists { 1 } else { 0 },
                    next_email,
                    now,
                    host.id
                ],
            )
            .map_err(|e| e.to_string())
        });
        if let Err(e) = db_res {
            logs.push(format!("[{old_label} -> {new_label}] DB update failed: {e}"));
            migration_errors += 1;
            continue;
        }
        host.domains = new_domains;
        host.cert_exists = cert_exists;
        host.ssl_enabled = cert_exists;
        host.ssl_email = next_email;
        host.updated_at = now;
        if let Err(err) = write_and_apply_host(&state, &host).await {
            logs.push(format!(
                "[{old_label} -> {new_label}] Nginx reload failed: {err}"
            ));
            migration_errors += 1;
            continue;
        }
        if is_admin_deck_host(&host, homepage_id, crate::authelia::read_authelia_proxy_host_id(&state)) {
            migrated_admin_host = true;
        }
        logs.push(format!("[{old_label} -> {new_label}] Proxy host updated."));
        migrated_count += 1;
        migrated_host_ids.push(host.id);
    }

    let mut ssl_succeeded = 0usize;
    let mut ssl_failed = 0usize;
    if payload.issue_ssl {
        let mut ssl_targets: Vec<i64> = migrated_host_ids.clone();
        if payload.include_protected_ssl {
            if let Ok(all) = load_all_hosts(&state) {
                for h in all {
                    if h.is_protected
                        && h.enabled
                        && host_matches_base_domain(&h.domains, &new_base)
                        && !ssl_targets.contains(&h.id)
                    {
                        ssl_targets.push(h.id);
                    }
                }
            }
        }
        if !ssl_targets.is_empty() {
            if !email_regex().is_match(&default_email) {
                logs.push(
                    "SSL issuance skipped: configure a valid default SSL email in Settings."
                        .to_string(),
                );
            } else if state.docker.is_none() {
                logs.push("SSL issuance skipped: Docker is unavailable.".to_string());
            } else {
                for target_id in ssl_targets {
                    let (ok, msg) =
                        issue_cert_for_host_sync(&state, target_id, &default_email).await;
                    if ok {
                        ssl_succeeded += 1;
                    } else {
                        ssl_failed += 1;
                    }
                    logs.push(msg);
                }
            }
        }
    }

    let new_admin_url = if migrated_admin_host {
        effective_admin_deck_url(&state)
    } else {
        None
    };
    if let Some(ref url) = new_admin_url {
        logs.push(format!("StackyDeck admin URL: {url}"));
    }

    Json(serde_json::json!({
        "ok": migration_errors == 0 && ssl_failed == 0,
        "migrated_count": migrated_count,
        "ssl_succeeded": ssl_succeeded,
        "ssl_failed": ssl_failed,
        "new_admin_url": new_admin_url,
        "output": logs.join("\n\n"),
    }))
    .into_response()
}

pub fn cli_list_domains(state: &AppState) -> String {
    let mut lines = Vec::new();
    let base = crate::settings::effective_base_domain(state).unwrap_or_else(|| "(unset)".to_string());
    let hp_enabled = crate::settings::effective_homepage_enabled(state);
    let hp_dom =
        crate::settings::effective_homepage_domain(state).unwrap_or_else(|| "(unset)".to_string());
    lines.push(format!("base_domain: {base}"));
    lines.push(format!(
        "homepage: {} ({hp_dom})",
        if hp_enabled { "enabled" } else { "disabled" }
    ));
    lines.push("proxy_hosts:".to_string());
    match load_all_hosts(state) {
        Ok(hosts) if !hosts.is_empty() => {
            for h in hosts {
                let kind = if h.is_protected { "protected" } else { "app" };
                let ssl = if h.ssl_enabled && h.cert_exists {
                    "https"
                } else {
                    "http"
                };
                let state_str = if h.enabled { "enabled" } else { "disabled" };
                lines.push(format!(
                    "  #{} [{}] {} -> {}://{}:{} ({}, {})",
                    h.id,
                    kind,
                    h.domains.join(", "),
                    h.scheme,
                    h.forward_host,
                    h.forward_port,
                    ssl,
                    state_str
                ));
            }
        }
        Ok(_) => lines.push("  (none)".to_string()),
        Err(e) => lines.push(format!("  (error: {e})")),
    }
    lines.join("\n")
}

pub async fn cli_recover_domain(
    state: &AppState,
    raw_domain: &str,
    email_override: Option<&str>,
    no_ssl: bool,
) -> Result<String, String> {
    let domain = raw_domain.trim().to_lowercase();
    if !domain_regex().is_match(&domain) {
        return Err(format!(
            "Invalid domain '{raw_domain}'. Example: deck.example.com"
        ));
    }

    let mut report = Vec::new();

    // Update base_domain in settings from recovered admin domain
    if let Some(base) = derive_base_domain(Some(&domain)) {
        crate::settings::set_setting(&state.db, "base_domain", &base)?;
        report.push(format!("Set base_domain = {base}"));
    }

    // Update ssl_email if provided
    if let Some(raw_email) = email_override {
        let trimmed = raw_email.trim();
        if !trimmed.is_empty() {
            if !email_regex().is_match(trimmed) {
                return Err(format!("Invalid email address '{raw_email}'."));
            }
            crate::settings::set_setting(&state.db, "ssl_email", trimmed)?;
            report.push(format!("Set ssl_email = {trimmed}"));
        }
    }

    let email = crate::settings::effective_ssl_email(state).unwrap_or_default();
    let homepage_id = crate::settings::read_homepage_proxy_host_id(state);
    let authelia_id = crate::authelia::read_authelia_proxy_host_id(state);
    let cert_exists = cert_path(&state.config.letsencrypt_dir, &domain).exists();
    let ssl_enabled = !no_ssl && cert_exists;
    let force_ssl = !no_ssl;
    let now = Utc::now().timestamp();

    let existing_id = load_all_hosts(state).ok().and_then(|hosts| {
        hosts
            .iter()
            .find(|h| is_admin_deck_host(h, homepage_id, authelia_id))
            .map(|h| h.id)
    });

    let host_id = match existing_id {
        Some(id) => {
            let conn = state.db.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE proxy_hosts
                 SET domains = ?1, scheme = 'http', forward_host = 'stackydeck', forward_port = 3001,
                     ssl_enabled = ?2, force_ssl = ?3, websockets = 1, enabled = 1, ssl_email = ?4, updated_at = ?5
                 WHERE id = ?6",
                rusqlite::params![
                    domain,
                    if ssl_enabled { 1 } else { 0 },
                    if force_ssl { 1 } else { 0 },
                    email,
                    now,
                    id
                ],
            )
            .map_err(|e| format!("Failed to update admin proxy host: {e}"))?;
            report.push(format!("Updated admin proxy host #{id} -> {domain}"));
            id
        }
        None => {
            let conn = state.db.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO proxy_hosts (domains, scheme, forward_host, forward_port, ssl_enabled, force_ssl, websockets, client_max_body_size, custom_nginx, enabled, ssl_email, created_at, updated_at)
                 VALUES (?1, 'http', 'stackydeck', 3001, ?2, ?3, 1, '50m', '', 1, ?4, ?5, ?5)",
                rusqlite::params![
                    domain,
                    if ssl_enabled { 1 } else { 0 },
                    if force_ssl { 1 } else { 0 },
                    email,
                    now
                ],
            )
            .map_err(|e| format!("Failed to create admin proxy host: {e}"))?;
            let id = conn.last_insert_rowid();
            report.push(format!("Created admin proxy host #{id} -> {domain}"));
            id
        }
    };

    let host = load_host_by_id(state, host_id)?
        .ok_or_else(|| "Admin proxy host disappeared after save.".to_string())?;

    // Write Nginx config file directly and reload if Docker is available
    let path = conf_path(&state.config.nginx_conf_dir, host_id);
    fs::write(&path, render_nginx_config(&host))
        .map_err(|e| format!("Failed to write Nginx config {}: {e}", path.display()))?;
    if state.docker.is_some() {
        match test_and_reload_nginx(state).await {
            Ok(_) => report.push("Nginx config validated and reloaded.".to_string()),
            Err(e) => report.push(format!("Warning: Nginx reload failed: {e}")),
        }
    } else {
        report.push(format!("Wrote Nginx config {} (Docker unavailable; skipped reload).", path.display()));
    }

    if !no_ssl && !cert_exists && state.docker.is_some() && email_regex().is_match(&email) {
        let (ok, msg) = issue_cert_for_host_sync(state, host_id, &email).await;
        if ok {
            report.push("SSL certificate issued and enabled.".to_string());
        } else {
            // Non-fatal: keep HTTP accessible so browser access is still restored
            report.push(format!(
                "Warning: Certbot failed (HTTP remains accessible):\n{msg}"
            ));
        }
    }

    if crate::settings::effective_homepage_enabled(state) {
        match sync_homepage_host(state).await {
            Ok(()) => {
                if let Some(hp) = crate::settings::effective_homepage_domain(state) {
                    report.push(format!("Standalone homepage synced -> {hp}"));
                }
            }
            Err(e) => report.push(format!("Warning: homepage sync failed: {e}")),
        }
    }

    let final_scheme = load_host_by_id(state, host_id)
        .ok()
        .flatten()
        .map(|h| if h.ssl_enabled && h.cert_exists { "https" } else { "http" })
        .unwrap_or("http");
    report.push(format!("Access URL: {final_scheme}://{domain}"));

    Ok(report.join("\n"))
}

pub fn homepage_host_ssl_active(state: &AppState) -> bool {
    let host_opt = crate::settings::read_homepage_proxy_host_id(state)
        .and_then(|id| load_host_by_id(state, id).ok().flatten())
        .or_else(|| {
            let dom = crate::settings::effective_homepage_domain(state)?;
            load_all_hosts(state).ok()?.into_iter().find(|h| {
                h.is_protected && h.domains.iter().any(|d| d.eq_ignore_ascii_case(&dom))
            })
        });
    match host_opt {
        Some(h) => h.enabled && h.ssl_enabled && h.cert_exists,
        None => false,
    }
}

pub fn effective_admin_deck_url(state: &AppState) -> Option<String> {
    let homepage_id = crate::settings::read_homepage_proxy_host_id(state);
    let authelia_id = crate::authelia::read_authelia_proxy_host_id(state);
    let homepage_dom = crate::settings::effective_homepage_domain(state);
    let admin_dom_cfg = state
        .config
        .admin_domain
        .as_deref()
        .map(|d| d.trim().to_lowercase())
        .filter(|d| !d.is_empty());

    let base_dom = crate::settings::effective_base_domain(state);
    if let Ok(hosts) = load_all_hosts(state) {
        let candidates: Vec<ProxyHost> = hosts
            .into_iter()
            .filter(|h| is_admin_deck_host(h, homepage_id, authelia_id))
            .collect();
        let chosen = base_dom
            .as_deref()
            .and_then(|b| {
                candidates
                    .iter()
                    .find(|h| host_matches_base_domain(&h.domains, b))
            })
            .or_else(|| {
                admin_dom_cfg.as_deref().and_then(|adm| {
                    candidates
                        .iter()
                        .find(|h| h.domains.iter().any(|d| d.eq_ignore_ascii_case(adm)))
                })
            })
            .or_else(|| {
                candidates.iter().find(|h| match homepage_dom.as_deref() {
                    Some(hp) => !h.domains.iter().any(|d| d.eq_ignore_ascii_case(hp)),
                    None => true,
                })
            });
        if let Some(h) = chosen {
            if let Some(dom) = h.domains.first().map(|d| d.trim().to_lowercase()) {
                if !dom.is_empty() {
                    let scheme = if h.ssl_enabled && h.cert_exists {
                        "https"
                    } else {
                        "http"
                    };
                    return Some(format!("{scheme}://{dom}"));
                }
            }
        }
    }

    let fallback_dom = admin_dom_cfg
        .or_else(|| crate::settings::effective_base_domain(state).map(|b| format!("deck.{b}")))?;
    if homepage_dom
        .as_deref()
        .map(|hp| hp.eq_ignore_ascii_case(&fallback_dom))
        .unwrap_or(false)
    {
        return None;
    }
    let scheme = if cert_path(&state.config.letsencrypt_dir, &fallback_dom).exists() {
        "https"
    } else {
        "http"
    };
    Some(format!("{scheme}://{fallback_dom}"))
}

pub fn homepage_domain_conflicts_with_other_host(state: &AppState, domain: &str) -> bool {
    let needle = domain.trim().to_lowercase();
    let managed_id = crate::settings::read_homepage_proxy_host_id(state);
    load_all_hosts(state)
        .ok()
        .map(|hosts| {
            hosts.into_iter().any(|h| {
                Some(h.id) != managed_id
                    && !h.is_protected
                    && h.domains.iter().any(|d| d.eq_ignore_ascii_case(&needle))
            })
        })
        .unwrap_or(false)
}

/// Synchronizes the optional standalone Homepage Nginx proxy host (e.g. `apps.example.be -> stackydeck:3001`)
/// and provisions its Let's Encrypt certificate asynchronously when an SSL email is configured.
pub async fn sync_homepage_host(state: &AppState) -> Result<(), String> {
    let enabled = crate::settings::effective_homepage_enabled(state);
    let domain_opt = crate::settings::effective_homepage_domain(state);
    let admin_dom_eff = effective_admin_domain(state);
    let is_admin_domain = |d: &str| {
        admin_dom_eff
            .as_deref()
            .map(|a| a.eq_ignore_ascii_case(d))
            .unwrap_or(false)
    };

    if !enabled || domain_opt.is_none() {
        if let Some(host_id) = crate::settings::read_homepage_proxy_host_id(state) {
            if let Ok(Some(host)) = load_host_by_id(state, host_id) {
                let touches_admin = host.domains.iter().any(|d| is_admin_domain(d));
                if !touches_admin {
                    let path = conf_path(&state.config.nginx_conf_dir, host_id);
                    let _ = fs::remove_file(&path);
                    if let Ok(conn) = state.db.lock() {
                        let _ = conn.execute("DELETE FROM proxy_hosts WHERE id = ?1", [host_id]);
                    }
                    let _ = crate::settings::write_homepage_proxy_host_id(state, None);
                    let _ = test_and_reload_nginx(state).await;
                }
            } else {
                let _ = crate::settings::write_homepage_proxy_host_id(state, None);
            }
        }
        return Ok(());
    }

    let domain = domain_opt.unwrap();
    if is_admin_domain(&domain) {
        return Err("Homepage domain cannot match the StackyDeck admin domain.".to_string());
    }
    if homepage_domain_conflicts_with_other_host(state, &domain) {
        return Err(format!(
            "Domain '{domain}' is already used by another proxy host."
        ));
    }

    let email = crate::settings::effective_ssl_email(state).unwrap_or_default();
    let cert_exists = cert_path(&state.config.letsencrypt_dir, &domain).exists();
    let now = Utc::now().timestamp();

    let existing_id = crate::settings::read_homepage_proxy_host_id(state)
        .and_then(|id| load_host_by_id(state, id).ok().flatten())
        .filter(|h| !h.domains.iter().any(|d| is_admin_domain(d)))
        .map(|h| h.id)
        .or_else(|| {
            load_all_hosts(state).ok().and_then(|hosts| {
                hosts
                    .into_iter()
                    .find(|h| {
                        h.is_protected
                            && !is_authelia_proxy_host(&h.forward_host, h.forward_port)
                            && !h.domains.iter().any(|d| is_admin_domain(d))
                            && h.domains.iter().any(|d| d.eq_ignore_ascii_case(&domain))
                    })
                    .map(|h| h.id)
            })
        });

    let host_id = match existing_id {
        Some(id) => {
            let conn = state.db.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE proxy_hosts
                 SET domains = ?1, scheme = 'http', forward_host = 'stackydeck', forward_port = 3001,
                     ssl_enabled = ?2, force_ssl = 1, enabled = 1, ssl_email = ?3, updated_at = ?4
                 WHERE id = ?5",
                rusqlite::params![domain, if cert_exists { 1 } else { 0 }, email, now, id],
            )
            .map_err(|e| format!("Failed to update homepage proxy host: {e}"))?;
            id
        }
        None => {
            let conn = state.db.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO proxy_hosts (domains, scheme, forward_host, forward_port, ssl_enabled, force_ssl, websockets, client_max_body_size, custom_nginx, enabled, ssl_email, created_at, updated_at)
                 VALUES (?1, 'http', 'stackydeck', 3001, ?2, 1, 0, '10m', '', 1, ?3, ?4, ?4)",
                rusqlite::params![domain, if cert_exists { 1 } else { 0 }, email, now],
            )
            .map_err(|e| format!("Failed to create homepage proxy host: {e}"))?;
            conn.last_insert_rowid()
        }
    };

    crate::settings::write_homepage_proxy_host_id(state, Some(host_id))?;

    let host = load_host_by_id(state, host_id)
        .map_err(|e| e)?
        .ok_or_else(|| "Homepage proxy host disappeared after save.".to_string())?;

    write_and_apply_host(state, &host).await?;
    tracing::info!("Standalone homepage proxy host configured for {domain} -> stackydeck:3001");

    if !host.cert_exists && email_regex().is_match(&email) && state.docker.is_some() {
        spawn_background_certbot(
            state.clone(),
            host_id,
            vec![domain.clone()],
            email,
            "homepage",
        );
    }

    Ok(())
}

pub fn authelia_host_ssl_active(state: &AppState) -> bool {
    let host_opt = crate::authelia::read_authelia_proxy_host_id(state)
        .and_then(|id| load_host_by_id(state, id).ok().flatten())
        .or_else(|| {
            let dom = crate::authelia::effective_authelia_domain(state)?;
            load_all_hosts(state).ok()?.into_iter().find(|h| {
                is_authelia_proxy_host(&h.forward_host, h.forward_port)
                    && h.domains.iter().any(|d| d.eq_ignore_ascii_case(&dom))
            })
        });
    match host_opt {
        Some(h) => h.enabled && h.ssl_enabled && h.cert_exists,
        None => false,
    }
}

pub fn authelia_domain_conflicts_with_other_host(state: &AppState, domain: &str) -> bool {
    let needle = domain.trim().to_lowercase();
    let managed_id = crate::authelia::read_authelia_proxy_host_id(state);
    load_all_hosts(state)
        .ok()
        .map(|hosts| {
            hosts.into_iter().any(|h| {
                Some(h.id) != managed_id
                    && !is_authelia_proxy_host(&h.forward_host, h.forward_port)
                    && h.domains.iter().any(|d| d.eq_ignore_ascii_case(&needle))
            })
        })
        .unwrap_or(false)
}

pub async fn sync_authelia_proxy_host(state: &AppState) -> Result<(), String> {
    let enabled = crate::authelia::effective_authelia_enabled(state);
    let domain_opt = crate::authelia::effective_authelia_domain(state);
    let admin_dom_eff = effective_admin_domain(state);
    let hp_dom_eff = crate::settings::effective_homepage_domain(state);

    if !enabled || domain_opt.is_none() {
        if let Some(host_id) = crate::authelia::read_authelia_proxy_host_id(state) {
            if let Ok(Some(host)) = load_host_by_id(state, host_id) {
                if is_authelia_proxy_host(&host.forward_host, host.forward_port) {
                    let path = conf_path(&state.config.nginx_conf_dir, host_id);
                    let _ = fs::remove_file(&path);
                    if let Ok(conn) = state.db.lock() {
                        let _ = conn.execute("DELETE FROM proxy_hosts WHERE id = ?1", [host_id]);
                    }
                }
            }
            let _ = crate::authelia::write_authelia_proxy_host_id(state, None);
            let _ = test_and_reload_nginx(state).await;
        }
        return Ok(());
    }

    let domain = domain_opt.unwrap();
    if admin_dom_eff
        .as_deref()
        .map(|a| a.eq_ignore_ascii_case(&domain))
        .unwrap_or(false)
    {
        return Err("Authelia domain cannot match the StackyDeck admin domain.".to_string());
    }
    if crate::settings::effective_homepage_enabled(state)
        && hp_dom_eff
            .as_deref()
            .map(|h| h.eq_ignore_ascii_case(&domain))
            .unwrap_or(false)
    {
        return Err("Authelia domain cannot match the standalone homepage domain.".to_string());
    }
    if authelia_domain_conflicts_with_other_host(state, &domain) {
        return Err(format!(
            "Domain '{domain}' is already used by another proxy host."
        ));
    }

    let email = crate::settings::effective_ssl_email(state).unwrap_or_default();
    let cert_exists = cert_path(&state.config.letsencrypt_dir, &domain).exists();
    let now = Utc::now().timestamp();
    let target_host = crate::authelia::AUTHELIA_CONTAINER_NAME;
    let target_port = crate::authelia::AUTHELIA_PORT as i64;

    let existing_id = crate::authelia::read_authelia_proxy_host_id(state)
        .and_then(|id| load_host_by_id(state, id).ok().flatten())
        .filter(|h| is_authelia_proxy_host(&h.forward_host, h.forward_port))
        .map(|h| h.id)
        .or_else(|| {
            load_all_hosts(state).ok().and_then(|hosts| {
                hosts
                    .into_iter()
                    .find(|h| is_authelia_proxy_host(&h.forward_host, h.forward_port))
                    .map(|h| h.id)
            })
        });

    let host_id = match existing_id {
        Some(id) => {
            let conn = state.db.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE proxy_hosts
                 SET domains = ?1, scheme = 'http', forward_host = ?2, forward_port = ?3,
                     ssl_enabled = ?4, force_ssl = 1, enabled = 1, ssl_email = ?5,
                     authelia_policy = 'none', authelia_access = 'all', authelia_bypass_paths = '',
                     updated_at = ?6
                 WHERE id = ?7",
                rusqlite::params![
                    domain,
                    target_host,
                    target_port,
                    if cert_exists { 1 } else { 0 },
                    email,
                    now,
                    id
                ],
            )
            .map_err(|e| format!("Failed to update Authelia proxy host: {e}"))?;
            id
        }
        None => {
            let conn = state.db.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO proxy_hosts (domains, scheme, forward_host, forward_port, ssl_enabled, force_ssl, websockets, client_max_body_size, custom_nginx, enabled, ssl_email, authelia_policy, authelia_access, authelia_bypass_paths, created_at, updated_at)
                 VALUES (?1, 'http', ?2, ?3, ?4, 1, 0, '10m', '', 1, ?5, 'none', 'all', '', ?6, ?6)",
                rusqlite::params![
                    domain,
                    target_host,
                    target_port,
                    if cert_exists { 1 } else { 0 },
                    email,
                    now
                ],
            )
            .map_err(|e| format!("Failed to create Authelia proxy host: {e}"))?;
            conn.last_insert_rowid()
        }
    };

    crate::authelia::write_authelia_proxy_host_id(state, Some(host_id))?;

    let host = load_host_by_id(state, host_id)?
        .ok_or_else(|| "Authelia proxy host disappeared after save.".to_string())?;

    write_and_apply_host(state, &host).await?;
    tracing::info!("Authelia SSO proxy host configured for {domain} -> {target_host}:{target_port}");

    if !host.cert_exists && email_regex().is_match(&email) && state.docker.is_some() {
        spawn_background_certbot(
            state.clone(),
            host_id,
            vec![domain.clone()],
            email,
            "authelia",
        );
    }

    Ok(())
}

fn fallback_404_conf_path(dir: &std::path::Path) -> PathBuf {
    dir.join("fallback-404.conf")
}

fn default_site_html_path(dir: &std::path::Path) -> PathBuf {
    dir.join("default-site.html")
}

fn default_site_dummy_cert_paths(dir: &std::path::Path) -> (PathBuf, PathBuf) {
    (dir.join("default-site.crt"), dir.join("default-site.key"))
}

fn ensure_default_site_dummy_cert(dir: &std::path::Path) -> bool {
    let (crt, key) = default_site_dummy_cert_paths(dir);
    if crt.exists() && key.exists() {
        return true;
    }
    let status = std::process::Command::new("openssl")
        .args([
            "req",
            "-x509",
            "-nodes",
            "-newkey",
            "rsa:2048",
            "-days",
            "3650",
            "-subj",
            "/CN=localhost",
            "-keyout",
        ])
        .arg(&key)
        .arg("-out")
        .arg(&crt)
        .status();
    match status {
        Ok(s) if s.success() && crt.exists() && key.exists() => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&crt, fs::Permissions::from_mode(0o644));
                let _ = fs::set_permissions(&key, fs::Permissions::from_mode(0o600));
            }
            true
        }
        Ok(s) => {
            tracing::warn!("openssl exited with status {s} while generating default-site dummy cert");
            false
        }
        Err(e) => {
            tracing::warn!("Failed to run openssl for default-site dummy cert: {e}");
            false
        }
    }
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub fn render_builtin_404_html(
    title: Option<&str>,
    message: Option<&str>,
    apps_url: Option<&str>,
) -> String {
    let heading = escape_html(
        title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Page not found"),
    );
    let body = escape_html(
        message
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("The address you requested is not configured on this server."),
    )
    .replace('\n', "<br />");
    let button = match apps_url.map(str::trim).filter(|s| !s.is_empty()) {
        Some(url) => {
            let safe_url = escape_html(url);
            format!(r#"<a class="btn" href="{safe_url}">Go to Apps</a>"#)
        }
        None => String::new(),
    };
    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>404 — {heading}</title>
<style>
  :root {{ color-scheme: light dark; --bg:#020617; --card:#0f172a; --border:#1e293b; --text:#f8fafc; --muted:#94a3b8; --accent:#0284c7; --accent-hover:#0ea5e9; --badge-bg:rgba(245,158,11,.12); --badge-border:rgba(245,158,11,.35); --badge-text:#fcd34d; }}
  @media (prefers-color-scheme: light) {{
    :root {{ --bg:#f8fafc; --card:#ffffff; --border:#e2e8f0; --text:#0f172a; --muted:#475569; --badge-bg:#fef3c7; --badge-border:#fcd34d; --badge-text:#92400e; }}
  }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:1rem; font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text); }}
  .card {{ width:100%; max-width:28rem; padding:2rem; border-radius:1rem; border:1px solid var(--border); background:var(--card); text-align:center; box-shadow:0 20px 50px rgba(0,0,0,.2); }}
  .badge {{ display:inline-block; padding:.25rem .75rem; border-radius:9999px; font-size:.7rem; font-weight:700; letter-spacing:.06em; text-transform:uppercase; background:var(--badge-bg); border:1px solid var(--badge-border); color:var(--badge-text); }}
  .code {{ margin:.75rem 0 0; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:4rem; font-weight:800; line-height:1; }}
  h1 {{ margin:.75rem 0 0; font-size:1.25rem; font-weight:700; }}
  p {{ margin:.5rem 0 0; font-size:.9rem; line-height:1.5; color:var(--muted); }}
  .btn {{ display:inline-block; margin-top:1.5rem; padding:.6rem 1.1rem; border-radius:.5rem; background:var(--accent); color:#fff; text-decoration:none; font-size:.875rem; font-weight:600; }}
  .btn:hover {{ background:var(--accent-hover); }}
</style>
</head>
<body>
  <main class="card">
    <span class="badge">Unknown host</span>
    <div class="code">404</div>
    <h1>{heading}</h1>
    <p>{body}</p>
    {button}
  </main>
</body>
</html>
"#
    )
}

pub fn fallback_404_ssl_active(state: &AppState) -> bool {
    let Some(dom) = crate::settings::effective_fallback_404_domain(state) else {
        return false;
    };
    cert_path(&state.config.letsencrypt_dir, &dom).exists()
}

fn render_port_443_default_server(
    action_body: &str,
    fallback_tls_cert: Option<(&str, &str)>,
) -> String {
    let Some((cert_file, key_file)) = fallback_tls_cert else {
        return "\nserver {\n    listen 443 ssl default_server;\n    listen [::]:443 ssl default_server;\n    server_name _;\n\n    ssl_reject_handshake on;\n}\n".to_string();
    };
    format!(
        "\nserver {{\n    listen 443 ssl default_server;\n    listen [::]:443 ssl default_server;\n    http2 on;\n    server_name _;\n\n    ssl_certificate {cert_file};\n    ssl_certificate_key {key_file};\n    ssl_protocols TLSv1.2 TLSv1.3;\n    ssl_prefer_server_ciphers off;\n\n{action_body}}}\n"
    )
}

/// Renders the Nginx configuration for unknown hosts on BOTH port 80 and port 443
/// matching NPM's Default Site modes: `444` (reject/drop), `404` (direct or `404.<base>`),
/// `redirect`, and `html`.
/// Note: NEVER emits `default_server` on port 80 because `/etc/nginx/nginx.conf` already declares it.
pub fn render_fallback_404_nginx_config(
    mode: &str,
    base_domain: Option<&str>,
    use_subdomain: bool,
    custom_url: Option<&str>,
    cert_exists: bool,
    fallback_tls_cert: Option<(&str, &str)>,
) -> String {
    let mode_norm = mode.trim().to_lowercase();
    match mode_norm.as_str() {
        "redirect" => {
            let target = custom_url.map(str::trim).unwrap_or("");
            if target.is_empty() {
                return render_port_443_default_server("", None).trim_start().to_string();
            }
            let action = format!("    location / {{\n        return 302 {target};\n    }}\n");
            let mut out = format!(
                "# Auto-generated by StackyDeck (Default Site: redirect)\nserver {{\n    listen 80;\n    listen [::]:80;\n    server_name ~^.+$; \n\n    location /.well-known/acme-challenge/ {{\n        root /var/www/certbot;\n    }}\n\n{action}}}\n"
            )
            .replace("server_name ~^.+$; ", "server_name ~^.+$;");
            out.push_str(&render_port_443_default_server(&action, fallback_tls_cert));
            out
        }
        "html" => {
            let action = "    location / {\n        rewrite ^ /_stackydeck_default.html last;\n    }\n\n    location = /_stackydeck_default.html {\n        internal;\n        root /etc/nginx/conf.d;\n        default_type \"text/html; charset=utf-8\";\n        try_files /default-site.html =404;\n    }\n";
            let mut out = format!(
                "# Auto-generated by StackyDeck (Default Site: custom HTML)\nserver {{\n    listen 80;\n    listen [::]:80;\n    server_name ~^.+$; \n\n    location /.well-known/acme-challenge/ {{\n        root /var/www/certbot;\n    }}\n\n{action}}}\n"
            )
            .replace("server_name ~^.+$; ", "server_name ~^.+$;");
            out.push_str(&render_port_443_default_server(action, fallback_tls_cert));
            out
        }
        "404" if use_subdomain => {
            let Some(base) = base_domain.map(str::trim).filter(|s| !s.is_empty()).map(|s| s.to_lowercase()) else {
                return render_port_443_default_server("", None).trim_start().to_string();
            };
            let domain_404 = format!("404.{base}");
            let target_url = if cert_exists {
                format!("https://{domain_404}")
            } else {
                format!("http://{domain_404}")
            };
            let redirect_action = format!("    location / {{\n        return 302 {target_url};\n    }}\n");
            let proxy_location = "    location / {\n        set $upstream http://stackydeck:3001;\n        proxy_pass $upstream;\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;\n    }\n";
            let mut out = format!(
                "# Auto-generated by StackyDeck (Default Site: 404 subdomain redirect)\nserver {{\n    listen 80;\n    listen [::]:80;\n    server_name ~^.+$; \n\n    location /.well-known/acme-challenge/ {{\n        root /var/www/certbot;\n    }}\n\n{redirect_action}}}\n"
            )
            .replace("server_name ~^.+$; ", "server_name ~^.+$;");
            out.push_str(&render_port_443_default_server(&redirect_action, fallback_tls_cert));
            if cert_exists {
                out.push_str(&format!(
                    "\nserver {{\n    listen 80;\n    listen [::]:80;\n    server_name {domain_404};\n\n    location /.well-known/acme-challenge/ {{\n        root /var/www/certbot;\n    }}\n\n    location / {{\n        return 301 https://$host$request_uri;\n    }}\n}}\n\nserver {{\n    listen 443 ssl;\n    listen [::]:443 ssl;\n    http2 on;\n    server_name {domain_404};\n\n    ssl_certificate /etc/letsencrypt/live/{domain_404}/fullchain.pem;\n    ssl_certificate_key /etc/letsencrypt/live/{domain_404}/privkey.pem;\n    ssl_protocols TLSv1.2 TLSv1.3;\n    ssl_prefer_server_ciphers off;\n    ssl_session_cache shared:SSL:10m;\n    ssl_session_timeout 1d;\n\n    resolver 127.0.0.11 valid=30s ipv6=off;\n\n{proxy_location}}}\n"
                ));
            } else {
                out.push_str(&format!(
                    "\nserver {{\n    listen 80;\n    listen [::]:80;\n    server_name {domain_404};\n\n    location /.well-known/acme-challenge/ {{\n        root /var/www/certbot;\n    }}\n\n    resolver 127.0.0.11 valid=30s ipv6=off;\n\n{proxy_location}}}\n"
                ));
            }
            out
        }
        "404" => {
            let action = "    error_page 404 /_stackydeck_default.html;\n\n    location / {\n        return 404;\n    }\n\n    location = /_stackydeck_default.html {\n        internal;\n        root /etc/nginx/conf.d;\n        default_type \"text/html; charset=utf-8\";\n        try_files /default-site.html =404;\n    }\n";
            let mut out = format!(
                "# Auto-generated by StackyDeck (Default Site: 404 page)\nserver {{\n    listen 80;\n    listen [::]:80;\n    server_name ~^.+$; \n\n    location /.well-known/acme-challenge/ {{\n        root /var/www/certbot;\n    }}\n\n{action}}}\n"
            )
            .replace("server_name ~^.+$; ", "server_name ~^.+$;");
            out.push_str(&render_port_443_default_server(action, fallback_tls_cert));
            out
        }
        _ => format!(
            "# Auto-generated by StackyDeck (Default Site: 444 reject on port 443)\n{}",
            render_port_443_default_server("", None).trim_start()
        ),
    }
}

fn spawn_background_fallback_404_certbot(state: AppState, domain: String, email: String) {
    if domain.is_empty() || !email_regex().is_match(&email) || state.docker.is_none() {
        return;
    }
    tokio::spawn(async move {
        let _guard = certbot_lock().lock().await;
        let Some(docker) = state.docker.as_ref() else {
            return;
        };
        tracing::info!("Automatically provisioning Let's Encrypt SSL certificate for 404 fallback ({domain})...");
        let cmd = vec![
            "certbot".to_string(),
            "certonly".to_string(),
            "--webroot".to_string(),
            "-w".to_string(),
            "/var/www/certbot".to_string(),
            "--email".to_string(),
            email,
            "--agree-tos".to_string(),
            "--non-interactive".to_string(),
            "--keep-until-expiring".to_string(),
            "--expand".to_string(),
            "-d".to_string(),
            domain.clone(),
        ];
        match exec_in_container(docker, &state.config.certbot_container, cmd).await {
            Ok((0, _)) => {
                if cert_path(&state.config.letsencrypt_dir, &domain).exists() {
                    let _ = sync_fallback_404_config(&state, false).await;
                    tracing::info!("SSL certificate enabled for 404 fallback ({domain})");
                }
            }
            Ok((_, out)) => {
                tracing::warn!("Automatic Certbot issuance failed for 404 fallback ({domain}): {out}");
            }
            Err(e) => {
                tracing::warn!("Certbot exec error for 404 fallback ({domain}): {e}");
            }
        }
    });
}

/// Synchronizes `/etc/nginx/conf.d/fallback-404.conf` and `/etc/nginx/conf.d/default-site.html`
/// for all NPM-style Default Site modes (`444`, `404`, `redirect`, `html`) on both port 80 and 443.
pub async fn sync_fallback_404_config(state: &AppState, sync_ssl: bool) -> Result<(), String> {
    let conf_path = fallback_404_conf_path(&state.config.nginx_conf_dir);
    let html_path = default_site_html_path(&state.config.nginx_conf_dir);
    let mode = crate::settings::effective_fallback_404_mode(state);
    let use_subdomain = crate::settings::effective_fallback_404_use_subdomain(state);
    let base_opt = crate::settings::effective_base_domain(state);
    let custom_url = crate::settings::effective_fallback_404_url(state);

    // Prefer a trusted wildcard TLS cert (/etc/letsencrypt/live/wildcard.<base_domain>/)
    // if provisioned externally via DNS-01; otherwise fall back to the self-signed dummy cert.
    let fallback_tls_cert: Option<(String, String)> = if mode == "444" {
        None
    } else if let Some(wc_name) = base_opt
        .as_ref()
        .map(|b| format!("wildcard.{b}"))
        .filter(|name| cert_path(&state.config.letsencrypt_dir, name).exists())
    {
        Some((
            format!("/etc/letsencrypt/live/{wc_name}/fullchain.pem"),
            format!("/etc/letsencrypt/live/{wc_name}/privkey.pem"),
        ))
    } else {
        let dummy_ok = if state.docker.is_some() {
            ensure_default_site_dummy_cert(&state.config.nginx_conf_dir)
        } else {
            let (crt, key) = default_site_dummy_cert_paths(&state.config.nginx_conf_dir);
            crt.exists() && key.exists()
        };
        if dummy_ok {
            Some((
                "/etc/nginx/conf.d/default-site.crt".to_string(),
                "/etc/nginx/conf.d/default-site.key".to_string(),
            ))
        } else {
            None
        }
    };
    let fallback_tls_ref = fallback_tls_cert
        .as_ref()
        .map(|(c, k)| (c.as_str(), k.as_str()));

    let domain_404 = if mode == "404" && use_subdomain {
        base_opt.as_ref().map(|b| format!("404.{b}"))
    } else {
        None
    };
    let cert_exists = domain_404
        .as_deref()
        .map(|dom| cert_path(&state.config.letsencrypt_dir, dom).exists())
        .unwrap_or(false);

    let rendered = render_fallback_404_nginx_config(
        &mode,
        base_opt.as_deref(),
        use_subdomain,
        custom_url.as_deref(),
        cert_exists,
        fallback_tls_ref,
    );

    let prev_conf = fs::read_to_string(&conf_path).ok();
    let prev_html = fs::read_to_string(&html_path).ok();

    let next_html: Option<String> = match mode.as_str() {
        "404" if !use_subdomain => Some(render_builtin_404_html(
            crate::settings::effective_fallback_404_title(state).as_deref(),
            crate::settings::effective_fallback_404_message(state).as_deref(),
            None,
        )),
        "html" => {
            let raw = crate::settings::effective_fallback_404_html(state);
            if raw.trim().is_empty() {
                Some(render_builtin_404_html(None, None, None))
            } else {
                Some(raw)
            }
        }
        _ => None,
    };

    match next_html {
        Some(ref content) => {
            fs::write(&html_path, content)
                .map_err(|e| format!("Failed to write default-site.html: {e}"))?;
        }
        None => {
            if html_path.exists() {
                let _ = fs::remove_file(&html_path);
            }
        }
    }

    fs::write(&conf_path, &rendered)
        .map_err(|e| format!("Failed to write fallback 404 Nginx config: {e}"))?;

    if let Err(err) = test_and_reload_nginx(state).await {
        match prev_conf {
            Some(old) => {
                let _ = fs::write(&conf_path, old);
            }
            None => {
                let _ = fs::remove_file(&conf_path);
            }
        }
        match prev_html {
            Some(old) => {
                let _ = fs::write(&html_path, old);
            }
            None => {
                let _ = fs::remove_file(&html_path);
            }
        }
        return Err(err);
    }

    if let Some(dom) = domain_404 {
        if !cert_exists {
            let email = crate::settings::effective_ssl_email(state).unwrap_or_default();
            if email_regex().is_match(&email) && state.docker.is_some() {
                if sync_ssl {
                    let _guard = certbot_lock().lock().await;
                    let docker = state.docker.as_ref().unwrap();
                    let cmd = vec![
                        "certbot".to_string(),
                        "certonly".to_string(),
                        "--webroot".to_string(),
                        "-w".to_string(),
                        "/var/www/certbot".to_string(),
                        "--email".to_string(),
                        email,
                        "--agree-tos".to_string(),
                        "--non-interactive".to_string(),
                        "--keep-until-expiring".to_string(),
                        "--expand".to_string(),
                        "-d".to_string(),
                        dom.clone(),
                    ];
                    match exec_in_container(docker, &state.config.certbot_container, cmd).await {
                        Ok((0, _)) => {
                            if cert_path(&state.config.letsencrypt_dir, &dom).exists() {
                                let upgraded = render_fallback_404_nginx_config(
                                    &mode,
                                    base_opt.as_deref(),
                                    use_subdomain,
                                    custom_url.as_deref(),
                                    true,
                                    fallback_tls_ref,
                                );
                                fs::write(&conf_path, &upgraded)
                                    .map_err(|e| format!("Failed to update fallback 404 SSL config: {e}"))?;
                                test_and_reload_nginx(state).await?;
                            }
                        }
                        Ok((_, out)) => {
                            return Err(format!(
                                "HTTP {dom} is active, but Let's Encrypt SSL failed: {}",
                                out.trim()
                            ));
                        }
                        Err(e) => {
                            return Err(format!(
                                "HTTP {dom} is active, but Certbot execution failed: {e}"
                            ));
                        }
                    }
                } else {
                    spawn_background_fallback_404_certbot(state.clone(), dom, email);
                }
            }
        }
    }

    Ok(())
}

pub async fn list_hosts(State(state): State<AppState>) -> Response {
    match load_all_hosts(&state) {
        Ok(hosts) => Json(hosts).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

async fn attach_container_to_proxy_net(state: &AppState, container: &str) -> Result<(), String> {
    let Some(docker) = state.docker.as_ref() else {
        return Ok(());
    };
    let opts = bollard::network::ConnectNetworkOptions {
        container,
        endpoint_config: Default::default(),
    };
    match docker.connect_network("stackydeck-net", opts).await {
        Ok(_) => Ok(()),
        Err(e) => {
            let msg = e.to_string().to_lowercase();
            if msg.contains("already exists in network") {
                Ok(())
            } else {
                Err(format!(
                    "Failed to attach container '{container}' to stackydeck-net: {e}"
                ))
            }
        }
    }
}

pub async fn create_host_internal(
    state: &AppState,
    payload: ProxyHostPayload,
) -> Result<ProxyHost, String> {
    let domains = validate_payload(&payload)?;

    if let Some(container) = payload
        .attach_container
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        attach_container_to_proxy_net(state, container).await?;
    }

    let now = Utc::now().timestamp();
    let domains_csv = domains.join(",");
    let scheme = payload.scheme.unwrap_or_else(|| "http".to_string());
    let forward_host = payload.forward_host.trim().to_string();
    let force_ssl = payload.force_ssl.unwrap_or(false);
    let websockets = payload.websockets.unwrap_or(false);
    let max_body = payload
        .client_max_body_size
        .unwrap_or_else(|| "50m".to_string())
        .trim()
        .to_string();
    let custom_nginx = payload.custom_nginx.unwrap_or_default();
    let enabled = payload.enabled.unwrap_or(true);
    let ssl_email = payload.ssl_email.unwrap_or_default().trim().to_string();
    let fail2ban_enabled = payload.fail2ban_enabled.unwrap_or(false);
    let is_protected_new = is_stackydeck_proxy_host(&forward_host, payload.forward_port);
    let authelia_policy = if is_protected_new {
        "none".to_string()
    } else {
        crate::authelia::validate_authelia_policy(
            payload.authelia_policy.as_deref().unwrap_or("none"),
        )?
        .to_string()
    };
    let authelia_access = if is_protected_new {
        "all".to_string()
    } else {
        crate::authelia::validate_authelia_access(
            payload.authelia_access.as_deref().unwrap_or("all"),
        )?
        .to_string()
    };
    let authelia_bypass_paths = if is_protected_new {
        String::new()
    } else {
        crate::authelia::normalize_bypass_paths(
            payload.authelia_bypass_paths.as_deref().unwrap_or(""),
        )?
    };

    let id: i64 = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO proxy_hosts (domains, scheme, forward_host, forward_port, ssl_enabled, force_ssl, websockets, client_max_body_size, custom_nginx, enabled, ssl_email, fail2ban_enabled, authelia_policy, authelia_access, authelia_bypass_paths, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15)",
            rusqlite::params![
                domains_csv,
                scheme,
                forward_host,
                payload.forward_port as i64,
                if force_ssl { 1 } else { 0 },
                if websockets { 1 } else { 0 },
                max_body,
                custom_nginx,
                if enabled { 1 } else { 0 },
                ssl_email,
                if fail2ban_enabled { 1 } else { 0 },
                authelia_policy,
                authelia_access,
                authelia_bypass_paths,
                now
            ],
        )
        .map_err(|e| e.to_string())?;
        conn.last_insert_rowid()
    };

    let host = load_host_by_id(state, id)?
        .ok_or_else(|| "Failed to reload created host.".to_string())?;

    if let Err(err) = write_and_apply_host(state, &host).await {
        // Delete DB row if Nginx validation failed on creation
        if let Ok(conn) = state.db.lock() {
            let _ = conn.execute("DELETE FROM proxy_hosts WHERE id = ?1", [id]);
        }
        return Err(err);
    }

    let _ = remove_ignored_container_internal(&state.db, &forward_host);

    if !is_protected_new
        && host.authelia_policy != "none"
        && crate::authelia::effective_authelia_enabled(state)
    {
        let _ = crate::authelia::sync_authelia(state, true).await;
    }

    Ok(host)
}

pub async fn create_host(
    State(state): State<AppState>,
    Json(payload): Json<ProxyHostPayload>,
) -> Response {
    match create_host_internal(&state, payload).await {
        Ok(host) => (StatusCode::CREATED, Json(host)).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
    }
}

pub async fn update_host(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(payload): Json<ProxyHostPayload>,
) -> Response {
    let domains = match validate_payload(&payload) {
        Ok(d) => d,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    };

    let Ok(Some(existing)) = load_host_by_id(&state, id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Proxy host not found." })),
        )
            .into_response();
    };

    let forward_host = payload.forward_host.trim().to_string();
    let forward_port = payload.forward_port;
    let is_protected = is_stackydeck_proxy_host(&forward_host, forward_port);
    let authelia_policy = if is_protected {
        "none".to_string()
    } else {
        match crate::authelia::validate_authelia_policy(
            payload
                .authelia_policy
                .as_deref()
                .unwrap_or(&existing.authelia_policy),
        ) {
            Ok(v) => v.to_string(),
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": e })),
                )
                    .into_response();
            }
        }
    };
    let authelia_access = if is_protected {
        "all".to_string()
    } else {
        match crate::authelia::validate_authelia_access(
            payload
                .authelia_access
                .as_deref()
                .unwrap_or(&existing.authelia_access),
        ) {
            Ok(v) => v.to_string(),
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": e })),
                )
                    .into_response();
            }
        }
    };
    let authelia_bypass_paths = if is_protected {
        String::new()
    } else {
        match crate::authelia::normalize_bypass_paths(
            payload
                .authelia_bypass_paths
                .as_deref()
                .unwrap_or(&existing.authelia_bypass_paths),
        ) {
            Ok(v) => v,
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": e })),
                )
                    .into_response();
            }
        }
    };
    let now = Utc::now().timestamp();
    let updated = ProxyHost {
        id,
        domains: domains.clone(),
        scheme: payload.scheme.unwrap_or(existing.scheme.clone()),
        forward_host,
        forward_port,
        ssl_enabled: existing.ssl_enabled,
        force_ssl: payload.force_ssl.unwrap_or(existing.force_ssl),
        websockets: payload.websockets.unwrap_or(existing.websockets),
        client_max_body_size: payload
            .client_max_body_size
            .unwrap_or(existing.client_max_body_size.clone())
            .trim()
            .to_string(),
        custom_nginx: payload
            .custom_nginx
            .unwrap_or(existing.custom_nginx.clone()),
        enabled: payload.enabled.unwrap_or(existing.enabled),
        ssl_email: payload
            .ssl_email
            .unwrap_or(existing.ssl_email.clone())
            .trim()
            .to_string(),
        fail2ban_enabled: payload.fail2ban_enabled.unwrap_or(existing.fail2ban_enabled),
        authelia_policy,
        authelia_access,
        authelia_bypass_paths,
        cert_exists: !domains.is_empty()
            && cert_path(&state.config.letsencrypt_dir, &domains[0]).exists(),
        is_protected,
        created_at: existing.created_at,
        updated_at: now,
    };

    if let Err(err) = write_and_apply_host(&state, &updated).await {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response();
    }

    {
        let conn = state.db.lock().unwrap();
        let _ = conn.execute(
            "UPDATE proxy_hosts
             SET domains = ?1, scheme = ?2, forward_host = ?3, forward_port = ?4, force_ssl = ?5, websockets = ?6, client_max_body_size = ?7, custom_nginx = ?8, enabled = ?9, ssl_email = ?10, fail2ban_enabled = ?11, authelia_policy = ?12, authelia_access = ?13, authelia_bypass_paths = ?14, updated_at = ?15
             WHERE id = ?16",
            rusqlite::params![
                updated.domains.join(","),
                updated.scheme,
                updated.forward_host,
                updated.forward_port as i64,
                if updated.force_ssl { 1 } else { 0 },
                if updated.websockets { 1 } else { 0 },
                updated.client_max_body_size,
                updated.custom_nginx,
                if updated.enabled { 1 } else { 0 },
                updated.ssl_email,
                if updated.fail2ban_enabled { 1 } else { 0 },
                updated.authelia_policy,
                updated.authelia_access,
                updated.authelia_bypass_paths,
                now,
                id
            ],
        );
    }

    if !is_protected && crate::authelia::effective_authelia_enabled(&state) {
        let authelia_changed = existing.authelia_policy != updated.authelia_policy
            || existing.authelia_access != updated.authelia_access
            || existing.authelia_bypass_paths != updated.authelia_bypass_paths
            || existing.domains != updated.domains
            || existing.enabled != updated.enabled;
        if authelia_changed {
            let _ = crate::authelia::sync_authelia(&state, true).await;
        }
    }

    Json(updated).into_response()
}

pub async fn delete_host(State(state): State<AppState>, Path(id): Path<i64>) -> Response {
    if let Ok(Some(host)) = load_host_by_id(&state, id) {
        if host.is_protected {
            return (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "error": "The default StackyDeck proxy host (port 3001) is protected and cannot be deleted."
                })),
            )
                .into_response();
        }
    }

    let path = conf_path(&state.config.nginx_conf_dir, id);
    let _ = fs::remove_file(&path);
    {
        let conn = state.db.lock().unwrap();
        let _ = conn.execute("DELETE FROM proxy_hosts WHERE id = ?1", [id]);
    }
    let _ = test_and_reload_nginx(&state).await;
    if crate::authelia::effective_authelia_enabled(&state) {
        let _ = crate::authelia::sync_authelia(&state, true).await;
    }
    Json(serde_json::json!({ "ok": true })).into_response()
}

#[derive(Deserialize)]
pub struct BulkProxyActionPayload {
    pub ids: Vec<i64>,
    pub action: String, // enable | disable | delete
}

fn normalize_bulk_proxy_payload(
    payload: &BulkProxyActionPayload,
) -> Result<(&'static str, Vec<i64>), String> {
    let action = match payload.action.trim().to_ascii_lowercase().as_str() {
        "enable" => "enable",
        "disable" => "disable",
        "delete" => "delete",
        other => {
            return Err(format!(
                "Invalid bulk action '{other}'. Expected enable, disable, or delete."
            ));
        }
    };
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for &id in &payload.ids {
        if id > 0 && seen.insert(id) {
            ids.push(id);
        }
    }
    if ids.is_empty() {
        return Err("Select at least one item.".to_string());
    }
    if ids.len() > 200 {
        return Err("Too many items selected (max 200).".to_string());
    }
    Ok((action, ids))
}

pub async fn bulk_hosts_action(
    State(state): State<AppState>,
    Json(payload): Json<BulkProxyActionPayload>,
) -> Response {
    let (action, ids) = match normalize_bulk_proxy_payload(&payload) {
        Ok(v) => v,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };

    let mut backups: Vec<(PathBuf, Option<String>)> = Vec::new();
    let mut db_ids: Vec<i64> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    for id in ids {
        match load_host_by_id(&state, id) {
            Ok(Some(mut host)) => {
                if host.is_protected {
                    errors.push(format!(
                        "Host #{id} is protected and cannot be modified in bulk."
                    ));
                    continue;
                }
                let path = conf_path(&state.config.nginx_conf_dir, id);
                let prev = fs::read_to_string(&path).ok();
                if action == "delete" {
                    let _ = fs::remove_file(&path);
                    backups.push((path, prev));
                    db_ids.push(id);
                } else {
                    host.enabled = action == "enable";
                    let authelia_active = crate::authelia::effective_authelia_enabled(&state);
                    if let Err(e) = fs::write(
                        &path,
                        render_nginx_config_with_authelia(&host, authelia_active),
                    ) {
                        errors.push(format!("Host #{id}: failed to write Nginx config: {e}"));
                        continue;
                    }
                    backups.push((path, prev));
                    db_ids.push(id);
                }
            }
            Ok(None) => errors.push(format!("Host #{id} not found.")),
            Err(e) => errors.push(format!("Host #{id}: {e}")),
        }
    }

    if !db_ids.is_empty() {
        if let Err(err) = test_and_reload_nginx(&state).await {
            for (path, prev) in backups {
                match prev {
                    Some(old) => {
                        let _ = fs::write(&path, old);
                    }
                    None => {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": err })),
            )
                .into_response();
        }

        let now = Utc::now().timestamp();
        if let Ok(conn) = state.db.lock() {
            for id in &db_ids {
                if action == "delete" {
                    let _ = conn.execute("DELETE FROM proxy_hosts WHERE id = ?1", [id]);
                } else {
                    let enabled_val = if action == "enable" { 1 } else { 0 };
                    let _ = conn.execute(
                        "UPDATE proxy_hosts SET enabled = ?1, updated_at = ?2 WHERE id = ?3",
                        rusqlite::params![enabled_val, now, id],
                    );
                }
            }
        }
        if crate::authelia::effective_authelia_enabled(&state) {
            let _ = crate::authelia::sync_authelia(&state, true).await;
        }
    }

    Json(serde_json::json!({
        "ok": errors.is_empty(),
        "action": action,
        "count": db_ids.len(),
        "errors": errors,
    }))
    .into_response()
}

pub async fn issue_ssl(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(payload): Json<IssueSslPayload>,
) -> Response {
    let email = payload.email.trim().to_string();
    if !email_regex().is_match(&email) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Invalid email address for Let's Encrypt." })),
        )
            .into_response();
    }

    let Ok(Some(mut host)) = load_host_by_id(&state, id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Proxy host not found." })),
        )
            .into_response();
    };

    let Some(docker) = state.docker.as_ref() else {
        return (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": "Docker unavailable." })),
        )
            .into_response();
    };

    // 1. Ensure HTTP block with ACME challenge location is active in Nginx first
    host.enabled = true;
    if !host.cert_exists {
        host.ssl_enabled = false;
    }
    if let Err(err) = write_and_apply_host(&state, &host).await {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response();
    }

    // 2. Run certbot certonly inside certbot container (serialized via certbot_lock)
    let _certbot_guard = certbot_lock().lock().await;
    let mut cmd = vec![
        "certbot".to_string(),
        "certonly".to_string(),
        "--webroot".to_string(),
        "-w".to_string(),
        "/var/www/certbot".to_string(),
        "--email".to_string(),
        email.clone(),
        "--agree-tos".to_string(),
        "--non-interactive".to_string(),
        "--keep-until-expiring".to_string(),
        "--expand".to_string(),
    ];
    for d in &host.domains {
        cmd.push("-d".to_string());
        cmd.push(d.clone());
    }

    let (exit_code, certbot_out) =
        match exec_in_container(docker, &state.config.certbot_container, cmd).await {
            Ok(res) => res,
            Err(e) => {
                return (
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({ "error": e })),
                )
                    .into_response();
            }
        };

    if exit_code != 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!("Certbot failed (make sure DNS points to your VPS and port 80 is open):\n{certbot_out}")
            })),
        )
            .into_response();
    }

    // 3. Enable SSL in DB and regenerate Nginx config
    let primary = host.domains.first().cloned().unwrap_or_default();
    host.cert_exists = cert_path(&state.config.letsencrypt_dir, &primary).exists();
    host.ssl_enabled = host.cert_exists;
    host.force_ssl = payload.force_ssl.unwrap_or(true);
    host.ssl_email = email.clone();
    host.updated_at = Utc::now().timestamp();

    if let Err(err) = write_and_apply_host(&state, &host).await {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response();
    }

    {
        let conn = state.db.lock().unwrap();
        let _ = conn.execute(
            "UPDATE proxy_hosts SET ssl_enabled = ?1, force_ssl = ?2, ssl_email = ?3, enabled = 1, updated_at = ?4 WHERE id = ?5",
            rusqlite::params![
                if host.ssl_enabled { 1 } else { 0 },
                if host.force_ssl { 1 } else { 0 },
                host.ssl_email,
                host.updated_at,
                id
            ],
        );
    }

    Json(serde_json::json!({
        "ok": true,
        "host": host,
        "output": certbot_out
    }))
    .into_response()
}

pub async fn list_redirects(State(state): State<AppState>) -> Response {
    match load_all_redirects(&state) {
        Ok(list) => Json(list).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

pub async fn create_redirect(
    State(state): State<AppState>,
    Json(payload): Json<RedirectHostPayload>,
) -> Response {
    let (domains, forward_scheme, forward_domain, http_code, preserve_path) =
        match validate_redirect_payload(&payload) {
            Ok(v) => v,
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": e })),
                )
                    .into_response();
            }
        };

    if let Some(dup) = find_conflicting_domain(&state, &domains, None, None) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!("Domain '{dup}' is already used by another proxy or redirect host.")
            })),
        )
            .into_response();
    }

    let now = Utc::now().timestamp();
    let force_ssl = payload.force_ssl.unwrap_or(true);
    let custom_nginx = payload.custom_nginx.unwrap_or_default();
    let enabled = payload.enabled.unwrap_or(true);
    let ssl_email = payload.ssl_email.unwrap_or_default().trim().to_string();

    let id: i64 = match state.db.lock().map_err(|e| e.to_string()).and_then(|conn| {
        conn.execute(
            "INSERT INTO redirect_hosts (domains, forward_scheme, forward_domain, http_code, preserve_path, ssl_enabled, force_ssl, custom_nginx, enabled, ssl_email, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, ?8, ?9, ?10, ?10)",
            rusqlite::params![
                domains.join(","),
                forward_scheme,
                forward_domain,
                http_code as i64,
                if preserve_path { 1 } else { 0 },
                if force_ssl { 1 } else { 0 },
                custom_nginx,
                if enabled { 1 } else { 0 },
                ssl_email,
                now
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(conn.last_insert_rowid())
    }) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    };

    let Ok(Some(redirect)) = load_redirect_by_id(&state, id) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": "Failed to reload created redirect host." })),
        )
            .into_response();
    };

    if let Err(err) = write_and_apply_redirect(&state, &redirect).await {
        if let Ok(conn) = state.db.lock() {
            let _ = conn.execute("DELETE FROM redirect_hosts WHERE id = ?1", [id]);
        }
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response();
    }

    (StatusCode::CREATED, Json(redirect)).into_response()
}

pub async fn update_redirect(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(payload): Json<RedirectHostPayload>,
) -> Response {
    let (domains, forward_scheme, forward_domain, http_code, preserve_path) =
        match validate_redirect_payload(&payload) {
            Ok(v) => v,
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": e })),
                )
                    .into_response();
            }
        };

    let Ok(Some(existing)) = load_redirect_by_id(&state, id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Redirect host not found." })),
        )
            .into_response();
    };

    if let Some(dup) = find_conflicting_domain(&state, &domains, None, Some(id)) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!("Domain '{dup}' is already used by another proxy or redirect host.")
            })),
        )
            .into_response();
    }

    let now = Utc::now().timestamp();
    let cert_exists = !domains.is_empty()
        && cert_path(&state.config.letsencrypt_dir, &domains[0]).exists();
    let updated = RedirectHost {
        id,
        domains: domains.clone(),
        forward_scheme,
        forward_domain,
        http_code,
        preserve_path,
        ssl_enabled: existing.ssl_enabled && cert_exists,
        force_ssl: payload.force_ssl.unwrap_or(existing.force_ssl),
        custom_nginx: payload
            .custom_nginx
            .unwrap_or_else(|| existing.custom_nginx.clone()),
        enabled: payload.enabled.unwrap_or(existing.enabled),
        ssl_email: payload
            .ssl_email
            .unwrap_or_else(|| existing.ssl_email.clone())
            .trim()
            .to_string(),
        cert_exists,
        created_at: existing.created_at,
        updated_at: now,
    };

    if let Err(err) = write_and_apply_redirect(&state, &updated).await {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response();
    }

    if let Ok(conn) = state.db.lock() {
        let _ = conn.execute(
            "UPDATE redirect_hosts
             SET domains = ?1, forward_scheme = ?2, forward_domain = ?3, http_code = ?4, preserve_path = ?5,
                 ssl_enabled = ?6, force_ssl = ?7, custom_nginx = ?8, enabled = ?9, ssl_email = ?10, updated_at = ?11
             WHERE id = ?12",
            rusqlite::params![
                updated.domains.join(","),
                updated.forward_scheme,
                updated.forward_domain,
                updated.http_code as i64,
                if updated.preserve_path { 1 } else { 0 },
                if updated.ssl_enabled { 1 } else { 0 },
                if updated.force_ssl { 1 } else { 0 },
                updated.custom_nginx,
                if updated.enabled { 1 } else { 0 },
                updated.ssl_email,
                now,
                id
            ],
        );
    }

    Json(updated).into_response()
}

pub async fn delete_redirect(State(state): State<AppState>, Path(id): Path<i64>) -> Response {
    let Ok(Some(_)) = load_redirect_by_id(&state, id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Redirect host not found." })),
        )
            .into_response();
    };

    let path = redirect_conf_path(&state.config.nginx_conf_dir, id);
    let _ = fs::remove_file(&path);
    if let Ok(conn) = state.db.lock() {
        let _ = conn.execute("DELETE FROM redirect_hosts WHERE id = ?1", [id]);
    }
    let _ = test_and_reload_nginx(&state).await;

    Json(serde_json::json!({ "ok": true })).into_response()
}

pub async fn bulk_redirects_action(
    State(state): State<AppState>,
    Json(payload): Json<BulkProxyActionPayload>,
) -> Response {
    let (action, ids) = match normalize_bulk_proxy_payload(&payload) {
        Ok(v) => v,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };

    let mut backups: Vec<(PathBuf, Option<String>)> = Vec::new();
    let mut db_ids: Vec<i64> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    for id in ids {
        match load_redirect_by_id(&state, id) {
            Ok(Some(mut redir)) => {
                let path = redirect_conf_path(&state.config.nginx_conf_dir, id);
                let prev = fs::read_to_string(&path).ok();
                if action == "delete" {
                    let _ = fs::remove_file(&path);
                    backups.push((path, prev));
                    db_ids.push(id);
                } else {
                    redir.enabled = action == "enable";
                    if let Err(e) = fs::write(&path, render_redirect_nginx_config(&redir)) {
                        errors.push(format!("Redirect #{id}: failed to write Nginx config: {e}"));
                        continue;
                    }
                    backups.push((path, prev));
                    db_ids.push(id);
                }
            }
            Ok(None) => errors.push(format!("Redirect #{id} not found.")),
            Err(e) => errors.push(format!("Redirect #{id}: {e}")),
        }
    }

    if !db_ids.is_empty() {
        if let Err(err) = test_and_reload_nginx(&state).await {
            for (path, prev) in backups {
                match prev {
                    Some(old) => {
                        let _ = fs::write(&path, old);
                    }
                    None => {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": err })),
            )
                .into_response();
        }

        let now = Utc::now().timestamp();
        if let Ok(conn) = state.db.lock() {
            for id in &db_ids {
                if action == "delete" {
                    let _ = conn.execute("DELETE FROM redirect_hosts WHERE id = ?1", [id]);
                } else {
                    let enabled_val = if action == "enable" { 1 } else { 0 };
                    let _ = conn.execute(
                        "UPDATE redirect_hosts SET enabled = ?1, updated_at = ?2 WHERE id = ?3",
                        rusqlite::params![enabled_val, now, id],
                    );
                }
            }
        }
    }

    Json(serde_json::json!({
        "ok": errors.is_empty(),
        "action": action,
        "count": db_ids.len(),
        "errors": errors,
    }))
    .into_response()
}

pub async fn issue_redirect_ssl(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Json(payload): Json<IssueSslPayload>,
) -> Response {
    let email = payload.email.trim().to_string();
    if !email_regex().is_match(&email) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Invalid email address for Let's Encrypt." })),
        )
            .into_response();
    }

    let Ok(Some(mut redirect)) = load_redirect_by_id(&state, id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Redirect host not found." })),
        )
            .into_response();
    };

    let Some(docker) = state.docker.as_ref() else {
        return (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": "Docker unavailable." })),
        )
            .into_response();
    };

    // 1. Ensure HTTP block with ACME challenge location is active in Nginx first
    redirect.enabled = true;
    if !redirect.cert_exists {
        redirect.ssl_enabled = false;
    }
    if let Err(err) = write_and_apply_redirect(&state, &redirect).await {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response();
    }

    // 2. Run certbot certonly inside certbot container (serialized via certbot_lock)
    let _certbot_guard = certbot_lock().lock().await;
    let mut cmd = vec![
        "certbot".to_string(),
        "certonly".to_string(),
        "--webroot".to_string(),
        "-w".to_string(),
        "/var/www/certbot".to_string(),
        "--email".to_string(),
        email.clone(),
        "--agree-tos".to_string(),
        "--non-interactive".to_string(),
        "--keep-until-expiring".to_string(),
        "--expand".to_string(),
    ];
    for d in &redirect.domains {
        cmd.push("-d".to_string());
        cmd.push(d.clone());
    }

    let (exit_code, certbot_out) =
        match exec_in_container(docker, &state.config.certbot_container, cmd).await {
            Ok(res) => res,
            Err(e) => {
                return (
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({ "error": e })),
                )
                    .into_response();
            }
        };

    if exit_code != 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!("Certbot failed (make sure DNS points to your VPS and port 80 is open):\n{certbot_out}")
            })),
        )
            .into_response();
    }

    // 3. Enable SSL in DB and regenerate Nginx config
    let primary = redirect.domains.first().cloned().unwrap_or_default();
    redirect.cert_exists = cert_path(&state.config.letsencrypt_dir, &primary).exists();
    redirect.ssl_enabled = redirect.cert_exists;
    redirect.force_ssl = payload.force_ssl.unwrap_or(true);
    redirect.ssl_email = email.clone();
    redirect.updated_at = Utc::now().timestamp();

    if let Err(err) = write_and_apply_redirect(&state, &redirect).await {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response();
    }

    if let Ok(conn) = state.db.lock() {
        let _ = conn.execute(
            "UPDATE redirect_hosts SET ssl_enabled = ?1, force_ssl = ?2, ssl_email = ?3, enabled = 1, updated_at = ?4 WHERE id = ?5",
            rusqlite::params![
                if redirect.ssl_enabled { 1 } else { 0 },
                if redirect.force_ssl { 1 } else { 0 },
                redirect.ssl_email,
                redirect.updated_at,
                id
            ],
        );
    }

    Json(serde_json::json!({
        "ok": true,
        "redirect": redirect,
        "output": certbot_out
    }))
    .into_response()
}

pub async fn reload_nginx(State(state): State<AppState>) -> Response {
    match test_and_reload_nginx(&state).await {
        Ok(out) => Json(serde_json::json!({ "ok": true, "output": out })).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

pub async fn renew_all_ssl(State(state): State<AppState>) -> Response {
    let Some(docker) = state.docker.as_ref() else {
        return (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": "Docker unavailable." })),
        )
            .into_response();
    };

    let _certbot_guard = certbot_lock().lock().await;
    let (code, out) = match exec_in_container(
        docker,
        &state.config.certbot_container,
        vec![
            "certbot".into(),
            "renew".into(),
            "--webroot".into(),
            "-w".into(),
            "/var/www/certbot".into(),
        ],
    )
    .await
    {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    };

    if code != 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": out })),
        )
            .into_response();
    }

    let _ = test_and_reload_nginx(&state).await;
    Json(serde_json::json!({ "ok": true, "output": out })).into_response()
}

pub async fn fail2ban_info(State(state): State<AppState>) -> Response {
    let enabled_hosts_count = load_all_hosts(&state)
        .map(|hosts| hosts.iter().filter(|h| h.enabled && h.fail2ban_enabled).count())
        .unwrap_or(0);
    let log_dir_mounted = std::path::Path::new("/host/var/log/stackydeck-nginx").is_dir();
    let log_file_exists =
        std::path::Path::new("/host/var/log/stackydeck-nginx/fail2ban-access.log").is_file();
    let fail2ban_detected =
        std::path::Path::new("/host/var/lib/fail2ban/fail2ban.sqlite3").exists()
            || std::path::Path::new("/host/var/log/fail2ban.log").exists();

    Json(serde_json::json!({
        "log_dir_mounted": log_dir_mounted,
        "log_file_exists": log_file_exists,
        "log_file_path": "/var/log/stackydeck-nginx/fail2ban-access.log",
        "fail2ban_detected": fail2ban_detected,
        "enabled_hosts_count": enabled_hosts_count,
    }))
    .into_response()
}

const PROXY_IGNORED_CONTAINERS_KEY: &str = "proxy_ignored_containers";
const MAX_IGNORED_CONTAINERS: usize = 200;
const MAX_IGNORED_CONTAINER_NAME_LEN: usize = 128;

#[derive(Deserialize)]
pub struct IgnoreContainerPayload {
    pub name: String,
}

fn normalize_ignored_container_name(raw: &str) -> Result<String, String> {
    let cleaned = raw.trim().trim_start_matches('/').to_ascii_lowercase();
    if cleaned.is_empty() {
        return Err("Container name cannot be empty.".to_string());
    }
    if cleaned.chars().count() > MAX_IGNORED_CONTAINER_NAME_LEN {
        return Err(format!(
            "Container name must be at most {MAX_IGNORED_CONTAINER_NAME_LEN} characters."
        ));
    }
    if cleaned.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Container name cannot contain whitespace or control characters.".to_string());
    }
    Ok(cleaned)
}

fn read_ignored_containers(db: &crate::db::DbPool) -> Vec<String> {
    let Some(raw) = crate::settings::read_setting(db, PROXY_IGNORED_CONTAINERS_KEY) else {
        return Vec::new();
    };
    let Ok(items) = serde_json::from_str::<Vec<String>>(&raw) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        if let Ok(norm) = normalize_ignored_container_name(&item) {
            if seen.insert(norm.clone()) {
                out.push(norm);
            }
        }
    }
    out.sort();
    out
}

fn write_ignored_containers(
    db: &crate::db::DbPool,
    items: &[String],
) -> Result<Vec<String>, String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let norm = normalize_ignored_container_name(item)?;
        if seen.insert(norm.clone()) {
            out.push(norm);
        }
    }
    if out.len() > MAX_IGNORED_CONTAINERS {
        return Err(format!(
            "You can ignore at most {MAX_IGNORED_CONTAINERS} containers."
        ));
    }
    out.sort();
    if out.is_empty() {
        crate::settings::write_setting(db, PROXY_IGNORED_CONTAINERS_KEY, "")?;
    } else {
        let json = serde_json::to_string(&out).map_err(|e| e.to_string())?;
        crate::settings::write_setting(db, PROXY_IGNORED_CONTAINERS_KEY, &json)?;
    }
    Ok(out)
}

fn remove_ignored_container_internal(
    db: &crate::db::DbPool,
    name: &str,
) -> Result<Vec<String>, String> {
    let norm = normalize_ignored_container_name(name)?;
    let current = read_ignored_containers(db);
    let filtered: Vec<String> = current
        .iter()
        .filter(|entry| *entry != &norm)
        .cloned()
        .collect();
    if filtered.len() != current.len() {
        return write_ignored_containers(db, &filtered);
    }
    Ok(current)
}

pub async fn list_ignored_containers(State(state): State<AppState>) -> Response {
    Json(read_ignored_containers(&state.db)).into_response()
}

pub async fn ignore_container(
    State(state): State<AppState>,
    Json(payload): Json<IgnoreContainerPayload>,
) -> Response {
    let norm = match normalize_ignored_container_name(&payload.name) {
        Ok(n) => n,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };
    let mut current = read_ignored_containers(&state.db);
    if !current.contains(&norm) {
        current.push(norm);
    }
    match write_ignored_containers(&state.db, &current) {
        Ok(updated) => Json(serde_json::json!({
            "ok": true,
            "ignored": updated,
        }))
        .into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": msg })),
        )
            .into_response(),
    }
}

pub async fn unignore_container(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> Response {
    match remove_ignored_container_internal(&state.db, &name) {
        Ok(updated) => Json(serde_json::json!({
            "ok": true,
            "ignored": updated,
        }))
        .into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": msg })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_http_and_https_nginx_blocks() {
        let host = ProxyHost {
            id: 42,
            domains: vec!["app.example.be".into()],
            scheme: "http".into(),
            forward_host: "my-app".into(),
            forward_port: 8080,
            ssl_enabled: true,
            force_ssl: true,
            websockets: true,
            client_max_body_size: "100m".into(),
            custom_nginx: "".into(),
            enabled: true,
            ssl_email: "admin@example.be".into(),
            fail2ban_enabled: false,
            authelia_policy: "none".into(),
            authelia_access: "all".into(),
            authelia_bypass_paths: String::new(),
            cert_exists: true,
            is_protected: false,
            created_at: 0,
            updated_at: 0,
        };
        let conf = render_nginx_config(&host);
        assert!(conf.contains("listen 443 ssl;"));
        assert!(conf.contains("return 301 https://$host$request_uri;"));
        assert!(conf.contains("set $upstream http://my-app:8080;"));
        assert!(conf.contains("resolver 127.0.0.11"));
        assert!(conf.contains("/etc/letsencrypt/live/app.example.be/fullchain.pem"));
        assert!(!conf.contains("fail2ban-access.log"));
        assert!(!conf.contains("auth_request /internal/authelia/authz;"));
    }

    #[test]
    fn renders_nginx_config_with_authelia_forward_auth() {
        let host = ProxyHost {
            id: 99,
            domains: vec!["notes.example.be".into()],
            scheme: "http".into(),
            forward_host: "memos".into(),
            forward_port: 5230,
            ssl_enabled: true,
            force_ssl: true,
            websockets: true,
            client_max_body_size: "50m".into(),
            custom_nginx: "".into(),
            enabled: true,
            ssl_email: "admin@example.be".into(),
            fail2ban_enabled: false,
            authelia_policy: "two_factor".into(),
            authelia_access: "admins".into(),
            authelia_bypass_paths: "/api/".into(),
            cert_exists: true,
            is_protected: false,
            created_at: 0,
            updated_at: 0,
        };
        let active_conf = render_nginx_config_with_authelia(&host, true);
        assert!(active_conf.contains("location /internal/authelia/authz"));
        assert!(active_conf.contains("auth_request /internal/authelia/authz;"));
        assert!(active_conf.contains("proxy_set_header Remote-User $authelia_user;"));
        assert!(active_conf.contains("proxy_set_header Remote-Groups $authelia_groups;"));
        assert!(active_conf.contains("error_page 401 =302 $authelia_redirection_url;"));

        let disabled_conf = render_nginx_config_with_authelia(&host, false);
        assert!(!disabled_conf.contains("auth_request /internal/authelia/authz;"));

        let protected_host = ProxyHost {
            is_protected: true,
            ..host.clone()
        };
        assert!(!render_nginx_config_with_authelia(&protected_host, true)
            .contains("auth_request /internal/authelia/authz;"));

        let portal_host = ProxyHost {
            forward_host: "stackydeck-authelia".into(),
            forward_port: 9091,
            authelia_policy: "none".into(),
            is_protected: true,
            ..host
        };
        assert!(render_nginx_config_with_authelia(&portal_host, true)
            .contains("proxy_buffer_size 128k;"));
    }

    #[test]
    fn renders_fail2ban_access_log_when_enabled() {
        let https_force = ProxyHost {
            id: 7,
            domains: vec!["webdav.example.be".into()],
            scheme: "http".into(),
            forward_host: "webdav".into(),
            forward_port: 80,
            ssl_enabled: true,
            force_ssl: true,
            websockets: false,
            client_max_body_size: "50m".into(),
            custom_nginx: "".into(),
            enabled: true,
            ssl_email: "admin@example.be".into(),
            fail2ban_enabled: true,
            authelia_policy: "none".into(),
            authelia_access: "all".into(),
            authelia_bypass_paths: String::new(),
            cert_exists: true,
            is_protected: false,
            created_at: 0,
            updated_at: 0,
        };
        let conf_ssl = render_nginx_config(&https_force);
        assert_eq!(
            conf_ssl.matches("access_log /var/log/nginx/fail2ban-access.log;").count(),
            1,
            "expected access_log only in HTTPS server block when force_ssl is enabled"
        );

        let http_only = ProxyHost {
            id: 8,
            ssl_enabled: false,
            cert_exists: false,
            ..https_force
        };
        let conf_http = render_nginx_config(&http_only);
        assert_eq!(
            conf_http.matches("access_log /var/log/nginx/fail2ban-access.log;").count(),
            1,
            "expected access_log in HTTP server block when SSL is disabled"
        );
    }

    #[test]
    fn derives_base_domain_from_admin_domain() {
        assert_eq!(
            derive_base_domain(Some("deck.example.be")),
            Some("example.be".to_string())
        );
        assert_eq!(
            derive_base_domain(Some("DECK.1.2.3.4.sslip.io")),
            Some("1.2.3.4.sslip.io".to_string())
        );
        assert_eq!(
            derive_base_domain(Some("panel.example.org")),
            Some("panel.example.org".to_string())
        );
        assert_eq!(derive_base_domain(Some("  ")), None);
        assert_eq!(derive_base_domain(None), None);
    }

    #[test]
    fn detects_protected_stackydeck_proxy_host() {
        assert!(is_stackydeck_proxy_host("stackydeck", 3001));
        assert!(is_stackydeck_proxy_host("StackyDeck", 3001));
        assert!(is_stackydeck_proxy_host("127.0.0.1", 3001));
        assert!(is_stackydeck_proxy_host("localhost", 3001));
        assert!(is_stackydeck_proxy_host("host.docker.internal", 3001));
        assert!(!is_stackydeck_proxy_host("stackydeck", 8080));
        assert!(!is_stackydeck_proxy_host("uptime-kuma", 3001));
    }

    #[test]
    fn rewrites_domains_for_base_domain_migration() {
        assert_eq!(
            rewrite_domain_base("old.be", "old.be", "new.be"),
            Some("new.be".to_string())
        );
        assert_eq!(
            rewrite_domain_base("deck.old.be", "old.be", "new.be"),
            Some("deck.new.be".to_string())
        );
        assert_eq!(
            rewrite_domain_base("a.b.OLD.BE", "old.be", "new.be"),
            Some("a.b.new.be".to_string())
        );
        assert_eq!(rewrite_domain_base("notold.be", "old.be", "new.be"), None);
        assert_eq!(rewrite_domain_base("app.other.org", "old.be", "new.be"), None);
        assert_eq!(rewrite_domain_base("deck.old.be", "old.be", "old.be"), None);

        let rewritten = rewrite_host_domains(
            &[
                "app.old.be".to_string(),
                "alias.other.org".to_string(),
                "APP.OLD.BE".to_string(),
            ],
            "old.be",
            "new.be",
        );
        assert_eq!(
            rewritten,
            Some(vec!["app.new.be".to_string(), "alias.other.org".to_string()])
        );
        assert_eq!(
            rewrite_host_domains(&["app.other.org".to_string()], "old.be", "new.be"),
            None
        );
    }

    #[test]
    fn renders_redirect_nginx_configs_and_validates_payload() {
        let ok = validate_redirect_payload(&RedirectHostPayload {
            domains: vec!["abobier.be".into(), "WWW.ABOBIER.BE".into(), "abobier.be".into()],
            forward_scheme: Some("https".into()),
            forward_domain: "https://apps.abobier.be/".into(),
            http_code: Some(301),
            preserve_path: Some(true),
            force_ssl: Some(true),
            custom_nginx: None,
            enabled: Some(true),
            ssl_email: None,
        })
        .expect("valid redirect payload");
        assert_eq!(ok.0, vec!["abobier.be", "www.abobier.be"]);
        assert_eq!(ok.1, "https");
        assert_eq!(ok.2, "apps.abobier.be");
        assert_eq!(ok.3, 301);
        assert!(ok.4);

        // Reject invalid status code and Nginx injection attempts
        assert!(validate_redirect_payload(&RedirectHostPayload {
            domains: vec!["a.example.be".into()],
            forward_scheme: Some("https".into()),
            forward_domain: "b.example.be".into(),
            http_code: Some(200),
            preserve_path: Some(true),
            force_ssl: None,
            custom_nginx: None,
            enabled: None,
            ssl_email: None,
        })
        .is_err());

        for bad_target in ["b.example.be; evil", "b.example.be/$var", "b.example.be path"] {
            assert!(
                validate_redirect_payload(&RedirectHostPayload {
                    domains: vec!["a.example.be".into()],
                    forward_scheme: Some("https".into()),
                    forward_domain: bad_target.into(),
                    http_code: Some(301),
                    preserve_path: Some(true),
                    force_ssl: None,
                    custom_nginx: None,
                    enabled: None,
                    ssl_email: None,
                })
                .is_err(),
                "expected rejection for {bad_target}"
            );
        }

        let http_host = RedirectHost {
            id: 7,
            domains: vec!["abobier.be".into(), "www.abobier.be".into()],
            forward_scheme: "https".into(),
            forward_domain: "apps.abobier.be".into(),
            http_code: 301,
            preserve_path: true,
            ssl_enabled: false,
            force_ssl: true,
            custom_nginx: "".into(),
            enabled: true,
            ssl_email: "".into(),
            cert_exists: false,
            created_at: 0,
            updated_at: 0,
        };
        let conf_http = render_redirect_nginx_config(&http_host);
        assert!(conf_http.contains("server_name abobier.be www.abobier.be;"));
        assert!(conf_http.contains("return 301 https://apps.abobier.be$request_uri;"));
        assert!(conf_http.contains("location /.well-known/acme-challenge/"));

        let https_host = RedirectHost {
            ssl_enabled: true,
            cert_exists: true,
            preserve_path: false,
            http_code: 302,
            forward_domain: "apps.abobier.be/welcome".into(),
            ..http_host
        };
        let conf_https = render_redirect_nginx_config(&https_host);
        assert!(conf_https.contains("listen 443 ssl;"));
        assert!(conf_https.contains("return 301 https://$host$request_uri;"));
        assert!(conf_https.contains("return 302 https://apps.abobier.be/welcome;"));
    }

    #[test]
    fn renders_fallback_404_nginx_config_for_builtin_and_custom_url() {
        let dummy = Some((
            "/etc/nginx/conf.d/default-site.crt",
            "/etc/nginx/conf.d/default-site.key",
        ));
        let wildcard = Some((
            "/etc/letsencrypt/live/wildcard.abobier.be/fullchain.pem",
            "/etc/letsencrypt/live/wildcard.abobier.be/privkey.pem",
        ));

        // Mode 444 -> port 443 ssl_reject_handshake default_server (never port 80 default_server)
        let rej = render_fallback_404_nginx_config("444", Some("abobier.be"), false, None, false, None);
        assert!(rej.contains("listen 443 ssl default_server;"));
        assert!(rej.contains("ssl_reject_handshake on;"));
        assert!(!rej.contains("listen 80 default_server;"));

        // Mode 404 direct (with dummy cert on 443)
        let direct_404 = render_fallback_404_nginx_config("404", Some("abobier.be"), false, None, false, dummy);
        assert!(direct_404.contains("server_name ~^.+$;"));
        assert!(direct_404.contains("error_page 404 /_stackydeck_default.html;"));
        assert!(direct_404.contains("return 404;"));
        assert!(direct_404.contains("try_files /default-site.html =404;"));
        assert!(direct_404.contains("location /.well-known/acme-challenge/"));
        assert!(direct_404.contains("listen 443 ssl default_server;"));
        assert!(direct_404.contains("/etc/nginx/conf.d/default-site.crt"));
        assert!(!direct_404.contains("listen 80 default_server;"));

        // Mode 404 direct without cert -> ssl_reject_handshake on 443
        let direct_no_cert = render_fallback_404_nginx_config("404", Some("abobier.be"), false, None, false, None);
        assert!(direct_no_cert.contains("ssl_reject_handshake on;"));
        assert!(!direct_no_cert.contains("listen 80 default_server;"));

        // Mode 404 subdomain HTTP (with wildcard cert on 443 default_server)
        let builtin_http = render_fallback_404_nginx_config("404", Some("abobier.be"), true, None, false, wildcard);
        assert!(builtin_http.contains("server_name ~^.+$;"));
        assert!(builtin_http.contains("return 302 http://404.abobier.be;"));
        assert!(builtin_http.contains("server_name 404.abobier.be;"));
        assert!(builtin_http.contains("set $upstream http://stackydeck:3001;"));
        assert!(builtin_http.contains("listen 443 ssl default_server;"));
        assert!(builtin_http.contains("/etc/letsencrypt/live/wildcard.abobier.be/fullchain.pem"));
        assert!(!builtin_http.contains("listen 80 default_server;"));

        // Mode 404 subdomain HTTPS
        let builtin_https = render_fallback_404_nginx_config("404", Some("abobier.be"), true, None, true, dummy);
        assert!(builtin_https.contains("server_name ~^.+$;"));
        assert!(builtin_https.contains("return 302 https://404.abobier.be;"));
        assert!(builtin_https.contains("listen 443 ssl;"));
        assert!(builtin_https.contains("/etc/letsencrypt/live/404.abobier.be/fullchain.pem"));
        assert!(builtin_https.contains("listen 443 ssl default_server;"));
        assert!(!builtin_https.contains("listen 80 default_server;"));

        // Mode redirect
        let custom = render_fallback_404_nginx_config(
            "redirect",
            Some("abobier.be"),
            false,
            Some("https://apps.abobier.be"),
            false,
            dummy,
        );
        assert!(custom.contains("server_name ~^.+$;"));
        assert!(custom.contains("return 302 https://apps.abobier.be;"));
        assert!(custom.contains("listen 443 ssl default_server;"));
        assert!(!custom.contains("server_name 404.abobier.be;"));
        assert!(!custom.contains("listen 80 default_server;"));

        // Mode html
        let html_conf = render_fallback_404_nginx_config("html", Some("abobier.be"), false, None, false, dummy);
        assert!(html_conf.contains("server_name ~^.+$;"));
        assert!(html_conf.contains("rewrite ^ /_stackydeck_default.html last;"));
        assert!(html_conf.contains("try_files /default-site.html =404;"));
        assert!(html_conf.contains("listen 443 ssl default_server;"));
        assert!(!html_conf.contains("listen 80 default_server;"));

        // HTML escaping without Apps link
        let html = render_builtin_404_html(
            Some("<script>alert(1)</script>"),
            Some("Line 1\nLine 2 & \"more\""),
            None,
        );
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(html.contains("Line 1<br />Line 2 &amp; &quot;more&quot;"));
        assert!(!html.contains("Go to Apps"));
    }

    #[test]
    fn normalizes_and_persists_ignored_proxy_containers() {
        let pool = crate::db::init_db(std::path::Path::new(":memory:")).expect("init db");
        assert!(read_ignored_containers(&pool).is_empty());

        assert!(normalize_ignored_container_name("").is_err());
        assert!(normalize_ignored_container_name("   ").is_err());
        assert!(normalize_ignored_container_name("bad name").is_err());
        assert_eq!(
            normalize_ignored_container_name("  /Postgres-DB  ").unwrap(),
            "postgres-db"
        );

        let saved = write_ignored_containers(
            &pool,
            &[
                "/Redis".to_string(),
                "postgres-db".to_string(),
                "REDIS".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(saved, vec!["postgres-db", "redis"]);
        assert_eq!(read_ignored_containers(&pool), vec!["postgres-db", "redis"]);

        let after_remove = remove_ignored_container_internal(&pool, "/POSTGRES-DB").unwrap();
        assert_eq!(after_remove, vec!["redis"]);
        assert_eq!(read_ignored_containers(&pool), vec!["redis"]);

        let after_clear = remove_ignored_container_internal(&pool, "redis").unwrap();
        assert!(after_clear.is_empty());
        assert!(read_ignored_containers(&pool).is_empty());
    }
}
