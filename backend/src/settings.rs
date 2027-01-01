use crate::db::DbPool;
use crate::state::AppState;
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use regex::Regex;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};
use std::sync::{OnceLock, RwLock};

static DETECTED_HOST: OnceLock<RwLock<(String, String)>> = OnceLock::new();
static CACHED_SERVER_NAME: OnceLock<RwLock<Option<String>>> = OnceLock::new();

fn detected_host_lock() -> &'static RwLock<(String, String)> {
    DETECTED_HOST.get_or_init(|| RwLock::new(("vps".to_string(), "Linux".to_string())))
}

fn server_name_lock() -> &'static RwLock<Option<String>> {
    CACHED_SERVER_NAME.get_or_init(|| RwLock::new(None))
}

fn email_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[^\s@;]+@[^\s@;]+\.[^\s@;]+$").unwrap())
}

fn domain_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$",
        )
        .unwrap()
    })
}

fn subdomain_label_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$").unwrap())
}

pub fn resolve_homepage_domain(
    configured: Option<&str>,
    base_domain: Option<&str>,
) -> Option<String> {
    let trimmed = configured.unwrap_or("").trim().to_lowercase();
    if trimmed.is_empty() {
        return base_domain.map(|b| format!("apps.{b}"));
    }
    if domain_regex().is_match(&trimmed) {
        Some(trimmed)
    } else if subdomain_label_regex().is_match(&trimmed) {
        base_domain.map(|b| format!("{trimmed}.{b}"))
    } else {
        None
    }
}

fn env_key_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").unwrap())
}

fn normalize_abs_path(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.len() > 255 || trimmed.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("Directory path must be at most 255 characters without control characters.");
    }
    if !trimmed.starts_with('/') {
        return Err("Directory path must be an absolute path starting with '/'.");
    }
    let normalized = trimmed.trim_end_matches('/');
    if normalized.is_empty() {
        return Err("Directory path cannot be '/'.");
    }
    if Path::new(normalized)
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("Directory path cannot contain '..'.");
    }
    Ok(normalized.to_string())
}

fn validate_global_env(raw: &str) -> Result<(), String> {
    if raw.len() > 65_536 {
        return Err("Global .env content must be at most 64 KB.".to_string());
    }
    if raw.contains('\0') {
        return Err("Global .env content cannot contain null characters.".to_string());
    }
    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((key, _)) = trimmed.split_once('=') else {
            return Err(format!(
                "Invalid global .env syntax on line {} (expected KEY=VALUE).",
                idx + 1
            ));
        };
        let key_trimmed = key.trim();
        if !env_key_regex().is_match(key_trimmed) {
            return Err(format!(
                "Invalid environment variable name '{}' on line {}.",
                key_trimmed,
                idx + 1
            ));
        }
    }
    Ok(())
}

fn read_setting_raw(db: &DbPool, key: &str) -> Option<String> {
    let conn = db.lock().ok()?;
    conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
        row.get::<_, String>(0)
    })
    .optional()
    .ok()
    .flatten()
    .filter(|v| !v.trim().is_empty())
}

fn write_setting_raw(db: &DbPool, key: &str, value: &str) -> Result<(), String> {
    let conn = db.lock().map_err(|e| e.to_string())?;
    if value.trim().is_empty() {
        conn.execute("DELETE FROM settings WHERE key = ?1", [key])
            .map_err(|e| e.to_string())?;
    } else {
        let cleaned = value.replace("\r\n", "\n");
        let stored = cleaned.trim_end();
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            rusqlite::params![key, stored],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(crate) fn read_setting(db: &DbPool, key: &str) -> Option<String> {
    let conn = db.lock().ok()?;
    conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
        row.get::<_, String>(0)
    })
    .optional()
    .ok()
    .flatten()
    .map(|v| v.trim().to_string())
    .filter(|v| !v.is_empty())
}

pub(crate) fn write_setting(db: &DbPool, key: &str, value: &str) -> Result<(), String> {
    let conn = db.lock().map_err(|e| e.to_string())?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        conn.execute("DELETE FROM settings WHERE key = ?1", [key])
            .map_err(|e| e.to_string())?;
    } else {
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            rusqlite::params![key, trimmed],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn set_setting(db: &DbPool, key: &str, value: &str) -> Result<(), String> {
    write_setting(db, key, value)
}

pub fn init_cache(db: &DbPool) {
    let name = read_setting(db, "server_name");
    if let Ok(mut guard) = server_name_lock().write() {
        *guard = name;
    }
}

pub fn set_detected_host(hostname: String, os: String) {
    if let Ok(mut guard) = detected_host_lock().write() {
        *guard = (hostname, os);
    }
}

pub fn get_detected_host() -> (String, String) {
    detected_host_lock()
        .read()
        .map(|g| g.clone())
        .unwrap_or_else(|_| ("vps".to_string(), "Linux".to_string()))
}

pub fn effective_server_name(detected_hostname: &str) -> String {
    if let Ok(guard) = server_name_lock().read() {
        if let Some(custom) = guard.as_deref() {
            if !custom.trim().is_empty() {
                return custom.trim().to_string();
            }
        }
    }
    if !detected_hostname.trim().is_empty() {
        detected_hostname.trim().to_string()
    } else {
        "vps".to_string()
    }
}

pub fn effective_login_show_hostname(state: &AppState) -> bool {
    matches!(
        read_setting(&state.db, "login_show_hostname").as_deref(),
        Some("true" | "1" | "yes")
    )
}

pub const DEFAULT_PAGE_FALLBACK: &str = "dashboard";
pub const VALID_DEFAULT_PAGES: &[&str] = &[
    "dashboard",
    "apps",
    "containers",
    "stacks",
    "proxy",
    "security",
    "settings",
];

pub fn is_valid_default_page(value: &str) -> bool {
    VALID_DEFAULT_PAGES.contains(&value)
}

pub fn effective_default_page(state: &AppState) -> String {
    if let Some(raw) = read_setting(&state.db, "default_page") {
        let normalized = raw.trim().to_lowercase();
        if is_valid_default_page(&normalized) {
            return normalized;
        }
    }
    DEFAULT_PAGE_FALLBACK.to_string()
}

pub const MAX_APP_CATEGORIES: usize = 50;
pub const MAX_APP_CATEGORY_LEN: usize = 32;

pub fn normalize_app_categories(raw: &[String]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for item in raw {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_APP_CATEGORY_LEN
            || trimmed.chars().any(|c| c.is_control())
        {
            return Err(format!(
                "App category must be at most {MAX_APP_CATEGORY_LEN} characters without control characters."
            ));
        }
        let lower = trimmed.to_lowercase();
        if seen.insert(lower) {
            out.push(trimmed.to_string());
        }
    }
    if out.len() > MAX_APP_CATEGORIES {
        return Err(format!(
            "You can configure at most {MAX_APP_CATEGORIES} app categories."
        ));
    }
    Ok(out)
}

fn read_app_categories_from_db(db: &DbPool) -> Vec<String> {
    let Some(raw) = read_setting(db, "app_categories") else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<String>>(&raw)
        .ok()
        .and_then(|list| normalize_app_categories(&list).ok())
        .unwrap_or_default()
}

pub fn effective_app_categories(state: &AppState) -> Vec<String> {
    read_app_categories_from_db(&state.db)
}

pub fn canonicalize_and_register_app_category(db: &DbPool, category: &str) -> Result<String, String> {
    let trimmed = category.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.chars().count() > MAX_APP_CATEGORY_LEN || trimmed.chars().any(|c| c.is_control()) {
        return Err(format!(
            "Category must be at most {MAX_APP_CATEGORY_LEN} characters without control characters."
        ));
    }
    let mut list = read_app_categories_from_db(db);
    let target_lower = trimmed.to_lowercase();
    if let Some(existing) = list.iter().find(|c| c.to_lowercase() == target_lower) {
        return Ok(existing.clone());
    }
    if list.len() < MAX_APP_CATEGORIES {
        list.push(trimmed.to_string());
        let json = serde_json::to_string(&list).map_err(|e| e.to_string())?;
        write_setting(db, "app_categories", &json)?;
    }
    Ok(trimmed.to_string())
}

#[derive(Deserialize, Debug, Clone)]
pub struct AppCategoryRename {
    pub from: String,
    pub to: String,
}

pub fn validate_app_category_renames(
    renames: &[AppCategoryRename],
) -> Result<Vec<(String, String)>, String> {
    if renames.len() > MAX_APP_CATEGORIES {
        return Err(format!(
            "You can submit at most {MAX_APP_CATEGORIES} category renames at once."
        ));
    }
    let mut out = Vec::new();
    for item in renames {
        let from = item.from.trim();
        let to = item.to.trim();
        if from.is_empty() || to.is_empty() {
            return Err("Category rename source and target cannot be empty.".to_string());
        }
        if from.chars().count() > MAX_APP_CATEGORY_LEN
            || to.chars().count() > MAX_APP_CATEGORY_LEN
            || from.chars().any(|c| c.is_control())
            || to.chars().any(|c| c.is_control())
        {
            return Err(format!(
                "Category name must be at most {MAX_APP_CATEGORY_LEN} characters without control characters."
            ));
        }
        if from != to {
            out.push((from.to_string(), to.to_string()));
        }
    }
    Ok(out)
}

pub fn apply_app_category_renames(
    db: &DbPool,
    renames: &[(String, String)],
) -> Result<usize, String> {
    if renames.is_empty() {
        return Ok(0);
    }
    let conn = db.lock().map_err(|e| e.to_string())?;
    let rows: Vec<(String, String)> = {
        let mut stmt = conn
            .prepare("SELECT tile_key, category FROM app_tiles WHERE category != ''")
            .map_err(|e| e.to_string())?;
        let collected = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        collected
    };
    let mut updated = 0usize;
    for (tile_key, current_cat) in rows {
        let mut next_cat = current_cat.trim().to_string();
        let mut changed = false;
        for (from, to) in renames {
            if next_cat.to_lowercase() == from.to_lowercase() && next_cat != *to {
                next_cat = to.clone();
                changed = true;
            }
        }
        if changed {
            conn.execute(
                "UPDATE app_tiles SET category = ?1 WHERE tile_key = ?2",
                rusqlite::params![next_cat, tile_key],
            )
            .map_err(|e| e.to_string())?;
            updated += 1;
        }
    }
    Ok(updated)
}

pub fn effective_server_name_for_state(state: &AppState) -> String {
    if let Some(custom) = read_setting(&state.db, "server_name") {
        let t = custom.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    let (detected_hostname, _) = get_detected_host();
    if !detected_hostname.trim().is_empty() {
        detected_hostname.trim().to_string()
    } else {
        "vps".to_string()
    }
}

pub fn effective_base_domain(state: &AppState) -> Option<String> {
    read_setting(&state.db, "base_domain")
        .map(|s| s.to_lowercase())
        .or_else(|| crate::proxy::derive_base_domain(state.config.admin_domain.as_deref()))
}

pub fn effective_ssl_email(state: &AppState) -> Option<String> {
    read_setting(&state.db, "ssl_email").or_else(|| state.config.admin_email.clone())
}

pub fn effective_include_prereleases(state: &AppState) -> bool {
    matches!(
        read_setting(&state.db, "include_prereleases").as_deref(),
        Some("true" | "1" | "yes")
    )
}

pub fn effective_homepage_enabled(state: &AppState) -> bool {
    matches!(
        read_setting(&state.db, "homepage_enabled").as_deref(),
        Some("true" | "1" | "yes")
    )
}

pub fn effective_homepage_require_auth(state: &AppState) -> bool {
    matches!(
        read_setting(&state.db, "homepage_require_auth").as_deref(),
        Some("true" | "1" | "yes")
    )
}

pub const DEFAULT_SECURITY_PROTECTED_PORTS: &str = "22, 80, 443";
pub const DEFAULT_SECURITY_F2B_BANTIME: &str = "1h";
pub const DEFAULT_SECURITY_F2B_FINDTIME: &str = "10m";
pub const DEFAULT_SECURITY_F2B_MAXRETRY: u32 = 10;
pub const DEFAULT_SECURITY_F2B_IGNOREIP: &str =
    "127.0.0.1/8 ::1 172.16.0.0/12 10.0.0.0/8 192.168.0.0/16";

pub fn effective_security_management_enabled(state: &AppState) -> bool {
    !matches!(
        read_setting(&state.db, "security_management_enabled")
            .as_deref()
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("false" | "0" | "no")
    )
}

pub fn effective_security_protected_ports(state: &AppState) -> String {
    read_setting(&state.db, "security_protected_ports")
        .unwrap_or_else(|| DEFAULT_SECURITY_PROTECTED_PORTS.to_string())
}

pub fn effective_security_f2b_bantime(state: &AppState) -> String {
    read_setting(&state.db, "security_f2b_bantime")
        .unwrap_or_else(|| DEFAULT_SECURITY_F2B_BANTIME.to_string())
}

pub fn effective_security_f2b_findtime(state: &AppState) -> String {
    read_setting(&state.db, "security_f2b_findtime")
        .unwrap_or_else(|| DEFAULT_SECURITY_F2B_FINDTIME.to_string())
}

pub fn effective_security_f2b_maxretry(state: &AppState) -> u32 {
    read_setting(&state.db, "security_f2b_maxretry")
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|v| (1..=1000).contains(v))
        .unwrap_or(DEFAULT_SECURITY_F2B_MAXRETRY)
}

pub fn effective_security_f2b_ignoreip(state: &AppState) -> String {
    read_setting(&state.db, "security_f2b_ignoreip")
        .unwrap_or_else(|| DEFAULT_SECURITY_F2B_IGNOREIP.to_string())
}

pub fn effective_homepage_domain(state: &AppState) -> Option<String> {
    let configured = read_setting(&state.db, "homepage_domain");
    let base = effective_base_domain(state);
    resolve_homepage_domain(configured.as_deref(), base.as_deref())
}

pub fn read_homepage_proxy_host_id(state: &AppState) -> Option<i64> {
    read_setting(&state.db, "homepage_proxy_host_id").and_then(|v| v.parse::<i64>().ok())
}

pub fn write_homepage_proxy_host_id(state: &AppState, id: Option<i64>) -> Result<(), String> {
    match id {
        Some(v) => write_setting(&state.db, "homepage_proxy_host_id", &v.to_string()),
        None => write_setting(&state.db, "homepage_proxy_host_id", ""),
    }
}

pub fn effective_fallback_404_mode(state: &AppState) -> String {
    if let Some(m) = read_setting(&state.db, "fallback_404_mode") {
        let low = m.trim().to_lowercase();
        if matches!(low.as_str(), "444" | "404" | "redirect" | "html") {
            return low;
        }
    }
    let legacy_enabled = matches!(
        read_setting(&state.db, "fallback_404_enabled").as_deref(),
        Some("true" | "1" | "yes")
    );
    if legacy_enabled {
        if effective_fallback_404_url(state).is_some() {
            "redirect".to_string()
        } else {
            "404".to_string()
        }
    } else {
        "444".to_string()
    }
}

pub fn effective_fallback_404_use_subdomain(state: &AppState) -> bool {
    match read_setting(&state.db, "fallback_404_use_subdomain").as_deref() {
        Some("true" | "1" | "yes") => true,
        Some("false" | "0" | "no") => false,
        _ => effective_base_domain(state).is_some(),
    }
}

pub fn effective_fallback_404_html(state: &AppState) -> String {
    read_setting_raw(&state.db, "fallback_404_html").unwrap_or_default()
}

pub fn effective_fallback_404_enabled(state: &AppState) -> bool {
    effective_fallback_404_mode(state) != "444"
}

pub fn effective_fallback_404_url(state: &AppState) -> Option<String> {
    read_setting(&state.db, "fallback_404_url")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn effective_fallback_404_domain(state: &AppState) -> Option<String> {
    if effective_fallback_404_mode(state) != "404" || !effective_fallback_404_use_subdomain(state) {
        return None;
    }
    effective_base_domain(state).map(|b| format!("404.{b}"))
}

pub fn effective_fallback_404_title(state: &AppState) -> Option<String> {
    read_setting(&state.db, "fallback_404_title")
}

pub fn effective_fallback_404_message(state: &AppState) -> Option<String> {
    read_setting_raw(&state.db, "fallback_404_message")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn validate_fallback_404_url(raw: &str) -> Result<(), String> {
    let t = raw.trim();
    if t.is_empty() {
        return Ok(());
    }
    if t.len() > 512
        || t.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, ';' | '{' | '}' | '\'' | '"' | '\\' | '$')
        })
    {
        return Err(
            "Invalid 404 redirect URL (must be at most 512 characters without spaces or special characters)."
                .to_string(),
        );
    }
    let rest = t
        .strip_prefix("https://")
        .or_else(|| t.strip_prefix("http://"))
        .ok_or_else(|| "404 redirect URL must start with http:// or https://.".to_string())?;
    let host_part = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    let bare_host = match host_part.rsplit_once(':') {
        Some((h, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => h,
        _ => host_part,
    };
    if bare_host.is_empty() || !domain_regex().is_match(bare_host) {
        return Err(format!(
            "Invalid host '{bare_host}' in 404 redirect URL (example: https://apps.example.com)."
        ));
    }
    Ok(())
}

pub const DEFAULT_STACK_LOGS_REFRESH_SECS: i64 = 10;

pub fn effective_stack_logs_refresh_secs(state: &AppState) -> i64 {
    read_setting(&state.db, "stack_logs_refresh_secs")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|s| *s == 0 || (2..=300).contains(s))
        .unwrap_or(DEFAULT_STACK_LOGS_REFRESH_SECS)
}

pub fn effective_retention_hours(state: &AppState) -> i64 {
    read_setting(&state.db, "metrics_retention_hours")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|h| (24..=720).contains(h))
        .unwrap_or(state.config.metrics_retention_hours)
}

pub fn resolve_storage_mode(db: &DbPool) -> String {
    match read_setting(db, "storage_mode").as_deref() {
        Some("unified") => "unified".to_string(),
        Some("separate") => "separate".to_string(),
        _ => {
            if read_setting(db, "configs_dir").is_some() || read_setting(db, "data_dir").is_some() {
                "separate".to_string()
            } else {
                "unified".to_string()
            }
        }
    }
}

pub fn effective_storage_mode(state: &AppState) -> String {
    resolve_storage_mode(&state.db)
}

pub fn effective_stacks_dir(state: &AppState) -> PathBuf {
    read_setting(&state.db, "stacks_dir")
        .and_then(|s| normalize_abs_path(&s).ok())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state.config.stacks_dir.clone())
}

pub fn effective_configs_dir(state: &AppState) -> PathBuf {
    read_setting(&state.db, "configs_dir")
        .and_then(|s| normalize_abs_path(&s).ok())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state.config.configs_dir.clone())
}

pub fn effective_data_dir(state: &AppState) -> PathBuf {
    read_setting(&state.db, "data_dir")
        .and_then(|s| normalize_abs_path(&s).ok())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state.config.data_root_dir.clone())
}

fn detect_tz() -> String {
    if let Ok(tz) = std::env::var("TZ") {
        let trimmed = tz.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(content) = std::fs::read_to_string("/etc/timezone") {
        if let Some(line) = content.lines().map(str::trim).find(|l| !l.is_empty()) {
            return line.to_string();
        }
    }
    "UTC".to_string()
}

fn detect_uid_gid(stacks_root: &Path) -> (u32, u32) {
    let env_puid = std::env::var("PUID")
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .filter(|&v| v > 0);
    let env_pgid = std::env::var("PGID")
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok());
    if let Some(puid) = env_puid {
        return (puid, env_pgid.unwrap_or(puid));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Ok(meta) = std::fs::metadata(stacks_root) {
            if meta.uid() > 0 {
                return (meta.uid(), meta.gid());
            }
        }
    }

    (1000, 1000)
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct DetectedEnvDefaults {
    pub tz: String,
    pub puid: u32,
    pub pgid: u32,
    pub uid: u32,
    pub gid: u32,
    pub stacks_dir: String,
    pub configs_dir: Option<String>,
    pub data_dir: Option<String>,
    pub base_domain: Option<String>,
}

pub fn detect_env_defaults(state: &AppState) -> DetectedEnvDefaults {
    let (uid, gid) = detect_uid_gid(&state.config.stacks_dir);
    let is_separate = effective_storage_mode(state) == "separate";
    DetectedEnvDefaults {
        tz: detect_tz(),
        puid: uid,
        pgid: gid,
        uid,
        gid,
        stacks_dir: effective_stacks_dir(state).to_string_lossy().to_string(),
        configs_dir: is_separate
            .then(|| effective_configs_dir(state).to_string_lossy().to_string()),
        data_dir: is_separate.then(|| effective_data_dir(state).to_string_lossy().to_string()),
        base_domain: effective_base_domain(state),
    }
}

pub fn build_effective_global_env_content(
    defaults: &DetectedEnvDefaults,
    custom_env: &str,
) -> String {
    let mut entries: Vec<(String, String)> = vec![
        ("TZ".to_string(), defaults.tz.clone()),
        ("PUID".to_string(), defaults.puid.to_string()),
        ("PGID".to_string(), defaults.pgid.to_string()),
        ("UID".to_string(), defaults.uid.to_string()),
        ("GID".to_string(), defaults.gid.to_string()),
        ("STACKS_DIR".to_string(), defaults.stacks_dir.clone()),
    ];
    if let Some(configs_dir) = defaults.configs_dir.as_deref() {
        if !configs_dir.trim().is_empty() {
            entries.push(("CONFIGS_DIR".to_string(), configs_dir.trim().to_string()));
        }
    }
    if let Some(data_dir) = defaults.data_dir.as_deref() {
        if !data_dir.trim().is_empty() {
            entries.push(("DATA_DIR".to_string(), data_dir.trim().to_string()));
        }
    }
    if let Some(domain) = defaults.base_domain.as_deref() {
        if !domain.trim().is_empty() {
            entries.push(("BASE_DOMAIN".to_string(), domain.trim().to_string()));
        }
    }

    for line in custom_env.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((key, val)) = trimmed.split_once('=') {
            let k = key.trim();
            if env_key_regex().is_match(k) {
                if let Some(existing) = entries.iter_mut().find(|(ek, _)| ek == k) {
                    existing.1 = val.to_string();
                } else {
                    entries.push((k.to_string(), val.to_string()));
                }
            }
        }
    }

    let mut out = String::from("# Auto-generated by StackyDeck (detected defaults + custom global .env)\n");
    for (k, v) in entries {
        out.push_str(&format!("{k}={v}\n"));
    }
    out
}

pub fn write_effective_global_env_file(state: &AppState) -> Result<PathBuf, String> {
    let defaults = detect_env_defaults(state);
    let custom_env = read_setting_raw(&state.db, "global_env").unwrap_or_default();
    let content = build_effective_global_env_content(&defaults, &custom_env);
    let path = state.config.data_dir.join("global.env");
    std::fs::write(&path, content).map_err(|e| format!("Failed to write global.env: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(path)
}

#[derive(Serialize)]
pub struct SettingsResponse {
    pub server_name: String,
    pub detected_hostname: String,
    pub detected_os: String,
    pub login_show_hostname: bool,
    pub default_page: String,
    pub app_categories: Vec<String>,
    pub base_domain: String,
    pub effective_base_domain: Option<String>,
    pub ssl_email: String,
    pub effective_ssl_email: Option<String>,
    pub metrics_retention_hours: i64,
    pub stack_logs_refresh_secs: i64,
    pub include_prereleases: bool,
    pub homepage_enabled: bool,
    pub homepage_domain: String,
    pub effective_homepage_domain: Option<String>,
    pub homepage_require_auth: bool,
    pub homepage_ssl_active: bool,
    pub homepage_url: Option<String>,
    pub homepage_proxy_warning: Option<String>,
    pub fallback_404_mode: String,
    pub fallback_404_use_subdomain: bool,
    pub fallback_404_html: String,
    pub fallback_404_enabled: bool,
    pub fallback_404_url: String,
    pub fallback_404_domain: Option<String>,
    pub fallback_404_ssl_active: bool,
    pub fallback_404_effective_target: Option<String>,
    pub fallback_404_title: String,
    pub fallback_404_message: String,
    pub fallback_404_warning: Option<String>,
    pub base_domain_migration: Option<crate::proxy::BaseDomainMigrationInfo>,
    pub pending_domain_migrations: Vec<crate::proxy::BaseDomainMigrationInfo>,
    pub new_admin_url: Option<String>,
    pub app_version: String,
    pub github_repo: String,
    pub storage_mode: String,
    pub stacks_dir: String,
    pub mounted_stacks_root: String,
    pub stacks_dir_mounted: bool,
    pub configs_dir: String,
    pub data_dir: String,
    pub global_env: String,
    pub detected_env: DetectedEnvDefaults,
    pub security_management_enabled: bool,
    pub security_protected_ports: String,
    pub security_f2b_bantime: String,
    pub security_f2b_findtime: String,
    pub security_f2b_maxretry: u32,
    pub security_f2b_ignoreip: String,
    pub authelia_enabled: bool,
    pub authelia_domain: String,
    pub effective_authelia_domain: Option<String>,
    pub authelia_default_policy: String,
    pub authelia_ssl_active: bool,
    pub authelia_url: Option<String>,
    pub authelia_warning: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct UpdateSettingsPayload {
    pub server_name: Option<String>,
    pub login_show_hostname: Option<bool>,
    pub default_page: Option<String>,
    pub app_categories: Option<Vec<String>>,
    pub app_category_renames: Option<Vec<AppCategoryRename>>,
    pub base_domain: Option<String>,
    pub ssl_email: Option<String>,
    pub metrics_retention_hours: Option<i64>,
    pub stack_logs_refresh_secs: Option<i64>,
    pub include_prereleases: Option<bool>,
    pub homepage_enabled: Option<bool>,
    pub homepage_domain: Option<String>,
    pub homepage_require_auth: Option<bool>,
    pub fallback_404_mode: Option<String>,
    pub fallback_404_use_subdomain: Option<bool>,
    pub fallback_404_html: Option<String>,
    pub fallback_404_enabled: Option<bool>,
    pub fallback_404_url: Option<String>,
    pub fallback_404_title: Option<String>,
    pub fallback_404_message: Option<String>,
    pub storage_mode: Option<String>,
    pub stacks_dir: Option<String>,
    pub configs_dir: Option<String>,
    pub data_dir: Option<String>,
    pub global_env: Option<String>,
    pub security_management_enabled: Option<bool>,
    pub security_protected_ports: Option<String>,
    pub security_f2b_bantime: Option<String>,
    pub security_f2b_findtime: Option<String>,
    pub security_f2b_maxretry: Option<i64>,
    pub security_f2b_ignoreip: Option<String>,
    pub authelia_enabled: Option<bool>,
    pub authelia_domain: Option<String>,
    pub authelia_default_policy: Option<String>,
}

fn build_response(
    state: &AppState,
    homepage_proxy_warning: Option<String>,
    fallback_404_warning: Option<String>,
    authelia_warning: Option<String>,
    base_domain_migration: Option<crate::proxy::BaseDomainMigrationInfo>,
    new_admin_url: Option<String>,
) -> SettingsResponse {
    let (detected_hostname, detected_os) = get_detected_host();
    let eff_stacks = effective_stacks_dir(state);
    let eff_configs = effective_configs_dir(state);
    let eff_data = effective_data_dir(state);
    let stacks_dir_mounted = eff_stacks.starts_with(&state.config.stacks_dir);
    let detected_env = detect_env_defaults(state);
    let homepage_enabled = effective_homepage_enabled(state);
    let effective_homepage_domain = effective_homepage_domain(state);
    let homepage_ssl_active = crate::proxy::homepage_host_ssl_active(state);
    let homepage_url = if homepage_enabled {
        effective_homepage_domain.as_ref().map(|dom| {
            let scheme = if homepage_ssl_active { "https" } else { "http" };
            format!("{scheme}://{dom}")
        })
    } else {
        None
    };
    let fallback_404_mode = effective_fallback_404_mode(state);
    let fallback_404_use_subdomain = effective_fallback_404_use_subdomain(state);
    let fallback_404_html = effective_fallback_404_html(state);
    let fallback_404_enabled = fallback_404_mode != "444";
    let fallback_404_url_opt = effective_fallback_404_url(state);
    let fallback_404_domain = effective_fallback_404_domain(state);
    let fallback_404_ssl_active = crate::proxy::fallback_404_ssl_active(state);
    let fallback_404_effective_target = match fallback_404_mode.as_str() {
        "redirect" => fallback_404_url_opt.clone(),
        "404" if fallback_404_use_subdomain => fallback_404_domain.as_ref().map(|dom| {
            let scheme = if fallback_404_ssl_active {
                "https"
            } else {
                "http"
            };
            format!("{scheme}://{dom}")
        }),
        _ => None,
    };
    SettingsResponse {
        server_name: read_setting(&state.db, "server_name").unwrap_or_default(),
        detected_hostname,
        detected_os,
        login_show_hostname: effective_login_show_hostname(state),
        default_page: effective_default_page(state),
        app_categories: effective_app_categories(state),
        base_domain: read_setting(&state.db, "base_domain").unwrap_or_default(),
        effective_base_domain: effective_base_domain(state),
        ssl_email: read_setting(&state.db, "ssl_email").unwrap_or_default(),
        effective_ssl_email: effective_ssl_email(state),
        metrics_retention_hours: effective_retention_hours(state),
        stack_logs_refresh_secs: effective_stack_logs_refresh_secs(state),
        include_prereleases: effective_include_prereleases(state),
        homepage_enabled,
        homepage_domain: read_setting(&state.db, "homepage_domain").unwrap_or_default(),
        effective_homepage_domain,
        homepage_require_auth: effective_homepage_require_auth(state),
        homepage_ssl_active,
        homepage_url,
        homepage_proxy_warning,
        fallback_404_mode,
        fallback_404_use_subdomain,
        fallback_404_html,
        fallback_404_enabled,
        fallback_404_url: fallback_404_url_opt.unwrap_or_default(),
        fallback_404_domain,
        fallback_404_ssl_active,
        fallback_404_effective_target,
        fallback_404_title: effective_fallback_404_title(state).unwrap_or_default(),
        fallback_404_message: effective_fallback_404_message(state).unwrap_or_default(),
        fallback_404_warning,
        base_domain_migration,
        pending_domain_migrations: crate::proxy::detect_pending_base_domain_migrations(state),
        new_admin_url,
        app_version: state.config.app_version.clone(),
        github_repo: state.config.github_repo.clone(),
        storage_mode: effective_storage_mode(state),
        stacks_dir: eff_stacks.to_string_lossy().to_string(),
        mounted_stacks_root: state.config.stacks_dir.to_string_lossy().to_string(),
        stacks_dir_mounted,
        configs_dir: eff_configs.to_string_lossy().to_string(),
        data_dir: eff_data.to_string_lossy().to_string(),
        global_env: read_setting_raw(&state.db, "global_env").unwrap_or_default(),
        detected_env,
        security_management_enabled: effective_security_management_enabled(state),
        security_protected_ports: effective_security_protected_ports(state),
        security_f2b_bantime: effective_security_f2b_bantime(state),
        security_f2b_findtime: effective_security_f2b_findtime(state),
        security_f2b_maxretry: effective_security_f2b_maxretry(state),
        security_f2b_ignoreip: effective_security_f2b_ignoreip(state),
        authelia_enabled: crate::authelia::effective_authelia_enabled(state),
        authelia_domain: crate::authelia::raw_authelia_domain(state),
        effective_authelia_domain: crate::authelia::effective_authelia_domain(state),
        authelia_default_policy: crate::authelia::effective_authelia_default_policy(state),
        authelia_ssl_active: crate::proxy::authelia_host_ssl_active(state),
        authelia_url: if crate::authelia::effective_authelia_enabled(state) {
            crate::authelia::effective_authelia_domain(state).map(|dom| {
                let scheme = if crate::proxy::authelia_host_ssl_active(state) {
                    "https"
                } else {
                    "http"
                };
                format!("{scheme}://{dom}")
            })
        } else {
            None
        },
        authelia_warning,
    }
}

pub fn validate_settings_payload(p: &UpdateSettingsPayload) -> Result<(), String> {
    if let Some(name) = p.server_name.as_deref() {
        let t = name.trim();
        if t.len() > 64 || t.chars().any(|c| c.is_control()) {
            return Err(
                "Server name must be at most 64 characters without control characters.".to_string(),
            );
        }
    }
    if let Some(page) = p.default_page.as_deref() {
        let t = page.trim().to_lowercase();
        if !t.is_empty() && !is_valid_default_page(&t) {
            return Err(
                "Invalid default page (expected dashboard, apps, containers, stacks, proxy, security, or settings)."
                    .to_string(),
            );
        }
    }
    if let Some(cats) = p.app_categories.as_ref() {
        normalize_app_categories(cats)?;
    }
    if let Some(renames) = p.app_category_renames.as_ref() {
        validate_app_category_renames(renames)?;
    }
    if let Some(domain) = p.base_domain.as_deref() {
        let t = domain.trim();
        if !t.is_empty() && !domain_regex().is_match(t) {
            return Err("Invalid base domain (e.g. example.com).".to_string());
        }
    }
    if let Some(domain) = p.homepage_domain.as_deref() {
        let t = domain.trim();
        if !t.is_empty() && !domain_regex().is_match(t) && !subdomain_label_regex().is_match(t) {
            return Err(
                "Invalid homepage domain or subdomain (e.g. apps.example.com or apps)."
                    .to_string(),
            );
        }
    }
    if let Some(domain) = p.authelia_domain.as_deref() {
        crate::authelia::validate_authelia_domain_input(domain)?;
    }
    if let Some(policy) = p.authelia_default_policy.as_deref() {
        crate::authelia::validate_authelia_default_policy(policy)?;
    }
    if let Some(mode) = p.fallback_404_mode.as_deref() {
        let t = mode.trim().to_lowercase();
        if !matches!(t.as_str(), "444" | "404" | "redirect" | "html") {
            return Err(
                "Invalid default site mode (expected '444', '404', 'redirect', or 'html')."
                    .to_string(),
            );
        }
    }
    if let Some(html) = p.fallback_404_html.as_deref() {
        if html.len() > 65_536 || html.contains('\0') {
            return Err(
                "Custom HTML must be at most 64 KB without null characters.".to_string(),
            );
        }
    }
    if let Some(url) = p.fallback_404_url.as_deref() {
        validate_fallback_404_url(url)?;
    }
    if let Some(title) = p.fallback_404_title.as_deref() {
        let t = title.trim();
        if t.chars().count() > 120 || t.chars().any(|c| c.is_control()) {
            return Err(
                "404 page title must be at most 120 characters without control characters."
                    .to_string(),
            );
        }
    }
    if let Some(msg) = p.fallback_404_message.as_deref() {
        let t = msg.trim();
        if t.chars().count() > 400
            || t.chars()
                .any(|c| c == '\0' || (c.is_control() && c != '\n' && c != '\r'))
        {
            return Err(
                "404 page message must be at most 400 characters without control characters."
                    .to_string(),
            );
        }
    }
    if let Some(email) = p.ssl_email.as_deref() {
        let t = email.trim();
        if !t.is_empty() && !email_regex().is_match(t) {
            return Err("Invalid default SSL email address.".to_string());
        }
    }
    if let Some(hours) = p.metrics_retention_hours {
        if !(24..=720).contains(&hours) {
            return Err("Metrics retention must be between 24 and 720 hours.".to_string());
        }
    }
    if let Some(secs) = p.stack_logs_refresh_secs {
        if !(secs == 0 || (2..=300).contains(&secs)) {
            return Err(
                "Stack logs refresh interval must be 0 (manual) or between 2 and 300 seconds."
                    .to_string(),
            );
        }
    }
    if let Some(mode) = p.storage_mode.as_deref() {
        let t = mode.trim();
        if t != "unified" && t != "separate" {
            return Err("Invalid storage mode (expected 'unified' or 'separate').".to_string());
        }
    }
    if let Some(dir) = p.stacks_dir.as_deref() {
        normalize_abs_path(dir).map_err(|e| e.to_string())?;
    }
    if let Some(dir) = p.configs_dir.as_deref() {
        normalize_abs_path(dir).map_err(|e| e.to_string())?;
    }
    if let Some(dir) = p.data_dir.as_deref() {
        normalize_abs_path(dir).map_err(|e| e.to_string())?;
    }
    if let Some(env_raw) = p.global_env.as_deref() {
        validate_global_env(env_raw)?;
    }
    if let Some(ports_raw) = p.security_protected_ports.as_deref() {
        crate::security_admin::normalize_protected_ports(ports_raw)?;
    }
    if let Some(bantime) = p.security_f2b_bantime.as_deref() {
        crate::security_admin::validate_duration(bantime, true)?;
    }
    if let Some(findtime) = p.security_f2b_findtime.as_deref() {
        crate::security_admin::validate_duration(findtime, false)?;
    }
    if let Some(maxretry) = p.security_f2b_maxretry {
        if !(1..=1000).contains(&maxretry) {
            return Err("Fail2ban maxretry must be between 1 and 1000.".to_string());
        }
    }
    if let Some(ignoreip) = p.security_f2b_ignoreip.as_deref() {
        crate::security_admin::normalize_ignoreip(ignoreip)?;
    }
    Ok(())
}

pub async fn get_settings(State(state): State<AppState>) -> Response {
    Json(build_response(&state, None, None, None, None, None)).into_response()
}

pub async fn update_settings(
    State(state): State<AppState>,
    Json(payload): Json<UpdateSettingsPayload>,
) -> Response {
    if let Err(msg) = validate_settings_payload(&payload) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": msg })),
        )
            .into_response();
    }

    // Capture previous domain state before mutating settings to detect base_domain migrations
    let prev_base_domain = effective_base_domain(&state);
    let prev_homepage_domain = effective_homepage_domain(&state);
    let prev_homepage_ssl = crate::proxy::homepage_host_ssl_active(&state);
    let prev_homepage_enabled = effective_homepage_enabled(&state);

    // Validate prospective standalone homepage domain before mutating settings
    let next_homepage_enabled = payload
        .homepage_enabled
        .unwrap_or_else(|| effective_homepage_enabled(&state));
    let next_base_domain = match payload.base_domain.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim().to_lowercase();
            if trimmed.is_empty() {
                crate::proxy::derive_base_domain(state.config.admin_domain.as_deref())
            } else {
                Some(trimmed)
            }
        }
        None => effective_base_domain(&state),
    };
    let next_homepage_domain = match payload.homepage_domain.as_deref() {
        Some(raw) => resolve_homepage_domain(Some(raw), next_base_domain.as_deref()),
        None => {
            let existing = read_setting(&state.db, "homepage_domain");
            resolve_homepage_domain(existing.as_deref(), next_base_domain.as_deref())
        }
    };
    if next_homepage_enabled {
        let Some(ref dom) = next_homepage_domain else {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "Configure a base domain or a custom homepage domain before enabling the homepage."
                })),
            )
                .into_response();
        };
        if crate::proxy::effective_admin_domain(&state)
            .as_deref()
            .map(|a| a.eq_ignore_ascii_case(dom))
            .unwrap_or(false)
        {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "Homepage domain must be different from the StackyDeck admin domain."
                })),
            )
                .into_response();
        }
        if crate::proxy::homepage_domain_conflicts_with_other_host(&state, dom) {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": format!("Domain '{dom}' is already used by another Nginx proxy host.")
                })),
            )
                .into_response();
        }
    }

    // Validate prospective 404 / Default Site configuration before mutating settings
    let next_fallback_404_url = match payload.fallback_404_url.as_deref() {
        Some(raw) => {
            let t = raw.trim().to_string();
            if t.is_empty() { None } else { Some(t) }
        }
        None => effective_fallback_404_url(&state),
    };
    let next_fallback_404_mode = match payload.fallback_404_mode.as_deref() {
        Some(raw) => raw.trim().to_lowercase(),
        None => match payload.fallback_404_enabled {
            Some(false) => "444".to_string(),
            Some(true) => {
                if next_fallback_404_url.is_some() {
                    "redirect".to_string()
                } else {
                    "404".to_string()
                }
            }
            None => effective_fallback_404_mode(&state),
        },
    };
    let next_fallback_404_use_subdomain = payload
        .fallback_404_use_subdomain
        .unwrap_or_else(|| effective_fallback_404_use_subdomain(&state));

    if next_fallback_404_mode == "redirect" && next_fallback_404_url.is_none() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "Enter a destination URL for unknown host redirection."
            })),
        )
            .into_response();
    }
    if next_fallback_404_mode == "404" && next_fallback_404_use_subdomain {
        let Some(ref base) = next_base_domain else {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "Configure a base domain before enabling unknown subdomain 404 redirection."
                })),
            )
                .into_response();
        };
        let dom_404 = format!("404.{base}");
        if crate::proxy::effective_admin_domain(&state)
            .as_deref()
            .map(|a| a.eq_ignore_ascii_case(&dom_404))
            .unwrap_or(false)
        {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": format!("Built-in 404 domain '{dom_404}' conflicts with the StackyDeck admin domain.")
                })),
            )
                .into_response();
        }
        if next_homepage_enabled
            && next_homepage_domain
                .as_deref()
                .map(|h| h.eq_ignore_ascii_case(&dom_404))
                .unwrap_or(false)
        {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": format!("Built-in 404 domain '{dom_404}' conflicts with the standalone homepage domain.")
                })),
            )
                .into_response();
        }
        if crate::proxy::find_conflicting_domain(&state, &[dom_404.clone()], None, None).is_some() {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": format!("Built-in 404 domain '{dom_404}' is already used by another proxy or redirect host.")
                })),
            )
                .into_response();
        }
    }

    if let Some(name) = payload.server_name.as_deref() {
        if let Err(e) = write_setting(&state.db, "server_name", name) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
        let cleaned = name.trim().to_string();
        if let Ok(mut guard) = server_name_lock().write() {
            *guard = if cleaned.is_empty() {
                None
            } else {
                Some(cleaned)
            };
        }
    }

    if let Some(show_host) = payload.login_show_hostname {
        let val = if show_host { "true" } else { "false" };
        if let Err(e) = write_setting(&state.db, "login_show_hostname", val) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(page) = payload.default_page.as_deref() {
        let normalized = page.trim().to_lowercase();
        let val = if normalized.is_empty() {
            DEFAULT_PAGE_FALLBACK
        } else {
            normalized.as_str()
        };
        if let Err(e) = write_setting(&state.db, "default_page", val) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(cats) = payload.app_categories.as_ref() {
        match normalize_app_categories(cats) {
            Ok(normalized) => {
                let stored = if normalized.is_empty() {
                    String::new()
                } else {
                    match serde_json::to_string(&normalized) {
                        Ok(s) => s,
                        Err(e) => {
                            return (
                                StatusCode::INTERNAL_SERVER_ERROR,
                                Json(serde_json::json!({ "error": e.to_string() })),
                            )
                                .into_response();
                        }
                    }
                };
                if let Err(e) = write_setting(&state.db, "app_categories", &stored) {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(serde_json::json!({ "error": e })),
                    )
                        .into_response();
                }
            }
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": e })),
                )
                    .into_response();
            }
        }
    }

    if let Some(renames) = payload.app_category_renames.as_ref() {
        match validate_app_category_renames(renames) {
            Ok(validated) => {
                if let Err(e) = apply_app_category_renames(&state.db, &validated) {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(serde_json::json!({ "error": e })),
                    )
                        .into_response();
                }
            }
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": e })),
                )
                    .into_response();
            }
        }
    }

    if let Some(domain) = payload.base_domain.as_deref() {
        if let Err(e) = write_setting(&state.db, "base_domain", &domain.trim().to_lowercase()) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(email) = payload.ssl_email.as_deref() {
        if let Err(e) = write_setting(&state.db, "ssl_email", email) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(hours) = payload.metrics_retention_hours {
        if let Err(e) = write_setting(&state.db, "metrics_retention_hours", &hours.to_string()) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(secs) = payload.stack_logs_refresh_secs {
        if let Err(e) = write_setting(&state.db, "stack_logs_refresh_secs", &secs.to_string()) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(enabled) = payload.include_prereleases {
        let val = if enabled { "true" } else { "false" };
        if let Err(e) = write_setting(&state.db, "include_prereleases", val) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
        *state.update_cache.write().await = None;
    }

    if let Some(enabled) = payload.homepage_enabled {
        let val = if enabled { "true" } else { "false" };
        if let Err(e) = write_setting(&state.db, "homepage_enabled", val) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(domain) = payload.homepage_domain.as_deref() {
        if let Err(e) = write_setting(&state.db, "homepage_domain", &domain.trim().to_lowercase()) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(require_auth) = payload.homepage_require_auth {
        let val = if require_auth { "true" } else { "false" };
        if let Err(e) = write_setting(&state.db, "homepage_require_auth", val) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if payload.fallback_404_mode.is_some() || payload.fallback_404_enabled.is_some() {
        if let Err(e) = write_setting(&state.db, "fallback_404_mode", &next_fallback_404_mode) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
        let legacy_val = if next_fallback_404_mode != "444" {
            "true"
        } else {
            "false"
        };
        if let Err(e) = write_setting(&state.db, "fallback_404_enabled", legacy_val) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(use_sub) = payload.fallback_404_use_subdomain {
        let val = if use_sub { "true" } else { "false" };
        if let Err(e) = write_setting(&state.db, "fallback_404_use_subdomain", val) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(html) = payload.fallback_404_html.as_deref() {
        if let Err(e) = write_setting_raw(&state.db, "fallback_404_html", html) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(url) = payload.fallback_404_url.as_deref() {
        if let Err(e) = write_setting(&state.db, "fallback_404_url", url) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(title) = payload.fallback_404_title.as_deref() {
        if let Err(e) = write_setting(&state.db, "fallback_404_title", title) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(msg) = payload.fallback_404_message.as_deref() {
        if let Err(e) = write_setting_raw(&state.db, "fallback_404_message", msg.trim()) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(mode) = payload.storage_mode.as_deref() {
        let normalized = mode.trim();
        if let Err(e) = write_setting(&state.db, "storage_mode", normalized) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(dir) = payload.stacks_dir.as_deref() {
        let normalized = normalize_abs_path(dir).unwrap_or_default();
        if let Err(e) = write_setting(&state.db, "stacks_dir", &normalized) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(dir) = payload.configs_dir.as_deref() {
        let normalized = normalize_abs_path(dir).unwrap_or_default();
        if let Err(e) = write_setting(&state.db, "configs_dir", &normalized) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(dir) = payload.data_dir.as_deref() {
        let normalized = normalize_abs_path(dir).unwrap_or_default();
        if let Err(e) = write_setting(&state.db, "data_dir", &normalized) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(enabled) = payload.security_management_enabled {
        let val = if enabled { "true" } else { "false" };
        if let Err(e) = write_setting(&state.db, "security_management_enabled", val) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(ports_raw) = payload.security_protected_ports.as_deref() {
        let normalized = crate::security_admin::normalize_protected_ports(ports_raw).unwrap_or_default();
        if let Err(e) = write_setting(&state.db, "security_protected_ports", &normalized) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(bantime) = payload.security_f2b_bantime.as_deref() {
        let normalized = crate::security_admin::validate_duration(bantime, true).unwrap_or_default();
        if let Err(e) = write_setting(&state.db, "security_f2b_bantime", &normalized) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(findtime) = payload.security_f2b_findtime.as_deref() {
        let normalized = crate::security_admin::validate_duration(findtime, false).unwrap_or_default();
        if let Err(e) = write_setting(&state.db, "security_f2b_findtime", &normalized) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(maxretry) = payload.security_f2b_maxretry {
        if let Err(e) = write_setting(&state.db, "security_f2b_maxretry", &maxretry.to_string()) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(ignoreip) = payload.security_f2b_ignoreip.as_deref() {
        let normalized = crate::security_admin::normalize_ignoreip(ignoreip).unwrap_or_default();
        if let Err(e) = write_setting(&state.db, "security_f2b_ignoreip", &normalized) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    // Validate Authelia enablement preconditions before persisting
    let target_authelia_enabled = payload
        .authelia_enabled
        .unwrap_or_else(|| crate::authelia::effective_authelia_enabled(&state));
    let target_base_domain = effective_base_domain(&state);
    if target_authelia_enabled {
        let Some(base_b) = target_base_domain.as_deref() else {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "Base domain must be configured before enabling Authelia SSO."
                })),
            )
                .into_response();
        };
        let raw_auth_dom = payload
            .authelia_domain
            .clone()
            .unwrap_or_else(|| crate::authelia::raw_authelia_domain(&state));
        let Some(resolved_auth_dom) =
            crate::authelia::resolve_authelia_domain(&raw_auth_dom, Some(base_b))
        else {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "Invalid Authelia domain configuration."
                })),
            )
                .into_response();
        };
        if crate::proxy::authelia_domain_conflicts_with_other_host(&state, &resolved_auth_dom) {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": format!("Domain '{resolved_auth_dom}' is already used by another proxy host.")
                })),
            )
                .into_response();
        }
    }

    if let Some(enabled) = payload.authelia_enabled {
        let val = if enabled { "true" } else { "false" };
        if let Err(e) = write_setting(&state.db, "authelia_enabled", val) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(dom) = payload.authelia_domain.as_deref() {
        if let Err(e) = write_setting(&state.db, "authelia_domain", &dom.trim().to_ascii_lowercase())
        {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    if let Some(policy) = payload.authelia_default_policy.as_deref() {
        if let Ok(norm) = crate::authelia::validate_authelia_default_policy(policy) {
            if let Err(e) = write_setting(&state.db, "authelia_default_policy", norm) {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": e })),
                )
                    .into_response();
            }
        }
    }

    if let Some(env_raw) = payload.global_env.as_deref() {
        if let Err(e) = write_setting_raw(&state.db, "global_env", env_raw) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    }

    // Create configured subdirectories automatically when inside the mounted stacks root
    let mut dirs_to_create = vec![effective_stacks_dir(&state)];
    if effective_storage_mode(&state) == "separate" {
        dirs_to_create.push(effective_configs_dir(&state));
        dirs_to_create.push(effective_data_dir(&state));
    }
    for dir in dirs_to_create {
        if dir.starts_with(&state.config.stacks_dir) {
            let _ = std::fs::create_dir_all(&dir);
        }
    }

    // Regenerate materialized global.env for docker-compose
    let _ = write_effective_global_env_file(&state);

    // Immediately reflect updated server name in latest metrics snapshot & live WS clients
    let (detected_hostname, _) = get_detected_host();
    let new_display_name = effective_server_name(&detected_hostname);
    let updated_snap = {
        let mut guard = state.latest_metrics.write().await;
        if let Some(snap) = guard.as_mut() {
            snap.host.hostname = new_display_name;
            Some(snap.clone())
        } else {
            None
        }
    };
    if let Some(snap) = updated_snap {
        let _ = state.metrics_tx.send(snap);
    }

    // If base_domain changed, migrate protected admin & matching custom homepage domains
    let updated_base_domain = effective_base_domain(&state);
    let base_changed_pair = match (prev_base_domain.as_deref(), updated_base_domain.as_deref()) {
        (Some(old_b), Some(new_b)) if !old_b.eq_ignore_ascii_case(new_b) => {
            Some((old_b.to_lowercase(), new_b.to_lowercase()))
        }
        _ => None,
    };

    let mut protected_updated = Vec::new();
    if let Some((ref old_b, ref new_b)) = base_changed_pair {
        if let Some(stored_hp) = read_setting(&state.db, "homepage_domain") {
            let payload_explicit_other = payload
                .homepage_domain
                .as_deref()
                .map(|raw| {
                    let t = raw.trim().to_lowercase();
                    !t.is_empty() && crate::proxy::rewrite_domain_base(&t, old_b, new_b).is_none()
                })
                .unwrap_or(false);
            if !payload_explicit_other {
                if let Some(rewritten_hp) =
                    crate::proxy::rewrite_domain_base(&stored_hp, old_b, new_b)
                {
                    let _ = write_setting(&state.db, "homepage_domain", &rewritten_hp);
                }
            }
        }
        protected_updated =
            crate::proxy::migrate_protected_admin_hosts(&state, old_b, new_b, true).await;
    }

    let migrated_admin = !protected_updated.is_empty();

    let homepage_proxy_warning = if payload.homepage_enabled.is_some()
        || payload.homepage_domain.is_some()
        || payload.base_domain.is_some()
        || payload.ssl_email.is_some()
    {
        crate::proxy::sync_homepage_host(&state).await.err()
    } else {
        None
    };

    let fallback_404_warning = if payload.fallback_404_mode.is_some()
        || payload.fallback_404_enabled.is_some()
        || payload.fallback_404_use_subdomain.is_some()
        || payload.fallback_404_url.is_some()
        || payload.fallback_404_title.is_some()
        || payload.fallback_404_message.is_some()
        || payload.fallback_404_html.is_some()
        || payload.homepage_enabled.is_some()
        || payload.homepage_domain.is_some()
        || payload.base_domain.is_some()
        || payload.ssl_email.is_some()
    {
        crate::proxy::sync_fallback_404_config(&state, true).await.err()
    } else {
        None
    };

    let base_domain_migration = if let Some((old_b, new_b)) = base_changed_pair {
        if effective_homepage_enabled(&state) || prev_homepage_enabled {
            if let (Some(old_hp), Some(new_hp)) =
                (prev_homepage_domain, effective_homepage_domain(&state))
            {
                if !old_hp.eq_ignore_ascii_case(&new_hp) {
                    protected_updated.push(crate::proxy::DomainMigrationCandidate {
                        host_id: read_homepage_proxy_host_id(&state).unwrap_or(0),
                        forward_target: "stackydeck:3001".to_string(),
                        old_domains: vec![old_hp],
                        new_domains: vec![new_hp],
                        had_ssl: prev_homepage_ssl,
                    });
                }
            }
        }
        let app_candidates =
            crate::proxy::find_app_domain_migration_candidates(&state, &old_b, &new_b);
        if !protected_updated.is_empty() || !app_candidates.is_empty() {
            Some(crate::proxy::BaseDomainMigrationInfo {
                old_base_domain: old_b,
                new_base_domain: new_b,
                protected_updated,
                protected_pending: Vec::new(),
                app_candidates,
            })
        } else {
            None
        }
    } else {
        None
    };

    let authelia_warning = if payload.authelia_enabled.is_some()
        || payload.authelia_domain.is_some()
        || payload.authelia_default_policy.is_some()
        || payload.base_domain.is_some()
        || payload.ssl_email.is_some()
    {
        match crate::authelia::sync_authelia(&state, true).await {
            Ok(st) => st.warning,
            Err(e) => Some(e),
        }
    } else {
        None
    };

    let new_admin_url = if migrated_admin {
        crate::proxy::effective_admin_deck_url(&state)
    } else {
        None
    };

    Json(build_response(
        &state,
        homepage_proxy_warning,
        fallback_404_warning,
        authelia_warning,
        base_domain_migration,
        new_admin_url,
    ))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use std::path::Path;

    #[test]
    fn validates_settings_payload_properly() {
        assert!(validate_settings_payload(&UpdateSettingsPayload {
            server_name: Some("vps-prod".to_string()),
            login_show_hostname: Some(true),
            base_domain: Some("example.be".to_string()),
            ssl_email: Some("admin@example.be".to_string()),
            metrics_retention_hours: Some(168),
            stack_logs_refresh_secs: Some(10),
            include_prereleases: Some(true),
            homepage_enabled: Some(true),
            homepage_domain: Some("apps.example.be".to_string()),
            homepage_require_auth: Some(false),
            fallback_404_mode: Some("redirect".to_string()),
            fallback_404_use_subdomain: Some(false),
            fallback_404_html: Some("<h1>Custom</h1>".to_string()),
            fallback_404_enabled: Some(true),
            fallback_404_url: Some("https://example.org/404".to_string()),
            fallback_404_title: Some("Not found".to_string()),
            fallback_404_message: Some("This subdomain does not exist.".to_string()),
            storage_mode: Some("separate".to_string()),
            stacks_dir: Some("/opt/stacks".to_string()),
            configs_dir: Some("/opt/configs".to_string()),
            data_dir: Some("/opt/data".to_string()),
            global_env: Some("TZ=Europe/Brussels\nPUID=1000\n".to_string()),
            ..Default::default()
        })
        .is_ok());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            server_name: Some("".to_string()),
            login_show_hostname: Some(false),
            base_domain: Some("".to_string()),
            ssl_email: Some("".to_string()),
            metrics_retention_hours: Some(72),
            stack_logs_refresh_secs: Some(0),
            include_prereleases: Some(false),
            homepage_enabled: Some(false),
            homepage_domain: Some("".to_string()),
            homepage_require_auth: Some(true),
            fallback_404_mode: Some("444".to_string()),
            fallback_404_use_subdomain: Some(false),
            fallback_404_html: Some("".to_string()),
            fallback_404_enabled: Some(false),
            fallback_404_url: Some("".to_string()),
            fallback_404_title: Some("".to_string()),
            fallback_404_message: Some("".to_string()),
            storage_mode: Some("unified".to_string()),
            stacks_dir: Some("".to_string()),
            configs_dir: Some("".to_string()),
            data_dir: Some("".to_string()),
            global_env: Some("".to_string()),
            ..Default::default()
        })
        .is_ok());

        for valid_mode in ["444", "404", "redirect", "html"] {
            assert!(validate_settings_payload(&UpdateSettingsPayload {
                fallback_404_mode: Some(valid_mode.to_string()),
                ..Default::default()
            })
            .is_ok());
        }
        assert!(validate_settings_payload(&UpdateSettingsPayload {
            fallback_404_mode: Some("bogus".to_string()),
            ..Default::default()
        })
        .is_err());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            fallback_404_url: Some("https://example.org/404".to_string()),
            ..Default::default()
        })
        .is_ok());

        for bad_url in [
            "https://example.org;evil",
            "ftp://example.org",
            "not-a-url",
            "https://bad host/404",
        ] {
            assert!(
                validate_settings_payload(&UpdateSettingsPayload {
                    fallback_404_url: Some(bad_url.to_string()),
                    ..Default::default()
                })
                .is_err(),
                "expected rejection for {bad_url}"
            );
        }

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            homepage_domain: Some("portal".to_string()),
            ..Default::default()
        })
        .is_ok());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            homepage_domain: Some("bad domain".to_string()),
            ..Default::default()
        })
        .is_err());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            storage_mode: Some("invalid".to_string()),
            ..Default::default()
        })
        .is_err());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            base_domain: Some("not a domain".to_string()),
            ..Default::default()
        })
        .is_err());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            ssl_email: Some("bad-email".to_string()),
            ..Default::default()
        })
        .is_err());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            metrics_retention_hours: Some(5),
            ..Default::default()
        })
        .is_err());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            stack_logs_refresh_secs: Some(300),
            ..Default::default()
        })
        .is_ok());

        for bad in [-1, 1, 301] {
            assert!(validate_settings_payload(&UpdateSettingsPayload {
                stack_logs_refresh_secs: Some(bad),
                ..Default::default()
            })
            .is_err());
        }

        for valid_page in [
            "",
            "dashboard",
            "apps",
            "containers",
            "stacks",
            "proxy",
            "security",
            "settings",
            "  APPS  ",
        ] {
            assert!(
                validate_settings_payload(&UpdateSettingsPayload {
                    default_page: Some(valid_page.to_string()),
                    ..Default::default()
                })
                .is_ok(),
                "expected valid default_page: {valid_page}"
            );
        }

        for bad_page in ["unknown", "../etc", "home", "dashboard;rm"] {
            assert!(
                validate_settings_payload(&UpdateSettingsPayload {
                    default_page: Some(bad_page.to_string()),
                    ..Default::default()
                })
                .is_err(),
                "expected rejection for default_page: {bad_page}"
            );
        }
    }

    #[test]
    fn normalizes_and_validates_abs_paths() {
        assert_eq!(normalize_abs_path("/opt/stacks/"), Ok("/opt/stacks".to_string()));
        assert_eq!(normalize_abs_path("  /opt/docker/data  "), Ok("/opt/docker/data".to_string()));
        assert_eq!(normalize_abs_path(""), Ok(String::new()));
        assert!(normalize_abs_path("relative/path").is_err());
        assert!(normalize_abs_path("/").is_err());
        assert!(normalize_abs_path("/opt/../etc").is_err());
    }

    #[test]
    fn validates_global_env_syntax() {
        assert!(validate_global_env("# comment\nTZ=Europe/Brussels\nFOO=bar=baz\n").is_ok());
        assert!(validate_global_env("").is_ok());
        assert!(validate_global_env("MISSING_EQUALS").is_err());
        assert!(validate_global_env("1BAD=value").is_err());
        assert!(validate_global_env("BAD-KEY=value").is_err());
    }

    #[test]
    fn builds_effective_global_env_with_overrides() {
        let separate_defaults = DetectedEnvDefaults {
            tz: "UTC".to_string(),
            puid: 1000,
            pgid: 1000,
            uid: 1000,
            gid: 1000,
            stacks_dir: "/opt/stacks".to_string(),
            configs_dir: Some("/opt/configs".to_string()),
            data_dir: Some("/opt/data".to_string()),
            base_domain: Some("example.be".to_string()),
        };
        let out = build_effective_global_env_content(
            &separate_defaults,
            "# custom\nTZ=Europe/Brussels\nPUID=1001\nCUSTOM_VAR=hello=world\n",
        );
        assert!(out.contains("TZ=Europe/Brussels\n"));
        assert!(!out.contains("TZ=UTC\n"));
        assert!(out.contains("PUID=1001\n"));
        assert!(out.contains("PGID=1000\n"));
        assert!(out.contains("STACKS_DIR=/opt/stacks\n"));
        assert!(out.contains("CONFIGS_DIR=/opt/configs\n"));
        assert!(out.contains("DATA_DIR=/opt/data\n"));
        assert!(out.contains("BASE_DOMAIN=example.be\n"));
        assert!(out.contains("CUSTOM_VAR=hello=world\n"));
        assert_eq!(out.matches("TZ=").count(), 1);

        let unified_defaults = DetectedEnvDefaults {
            configs_dir: None,
            data_dir: None,
            ..separate_defaults
        };
        let unified_out = build_effective_global_env_content(&unified_defaults, "");
        assert!(unified_out.contains("STACKS_DIR=/opt/stacks\n"));
        assert!(!unified_out.contains("CONFIGS_DIR="));
        assert!(!unified_out.contains("DATA_DIR="));
    }

    #[test]
    fn resolves_default_and_persisted_storage_mode() {
        let pool = db::init_db(Path::new(":memory:")).expect("in-memory db");
        assert_eq!(resolve_storage_mode(&pool), "unified");

        write_setting(&pool, "configs_dir", "/opt/configs").unwrap();
        assert_eq!(resolve_storage_mode(&pool), "separate");

        write_setting(&pool, "storage_mode", "unified").unwrap();
        assert_eq!(resolve_storage_mode(&pool), "unified");

        write_setting(&pool, "storage_mode", "separate").unwrap();
        assert_eq!(resolve_storage_mode(&pool), "separate");
    }

    #[test]
    fn persists_and_clears_settings_in_sqlite() {
        let pool = db::init_db(Path::new(":memory:")).expect("in-memory db");
        write_setting(&pool, "server_name", "ovh-vps-1").unwrap();
        assert_eq!(read_setting(&pool, "server_name"), Some("ovh-vps-1".to_string()));
        write_setting(&pool, "server_name", "").unwrap();
        assert_eq!(read_setting(&pool, "server_name"), None);
    }

    #[test]
    fn normalizes_and_deduplicates_app_categories() {
        let raw = vec![
            "  Media  ".to_string(),
            "".to_string(),
            "Tools".to_string(),
            "media".to_string(),
            "Monitoring".to_string(),
            "TOOLS".to_string(),
        ];
        let normalized = normalize_app_categories(&raw).unwrap();
        assert_eq!(normalized, vec!["Media", "Tools", "Monitoring"]);

        let too_long = vec!["a".repeat(MAX_APP_CATEGORY_LEN + 1)];
        assert!(normalize_app_categories(&too_long).is_err());

        let with_ctrl = vec!["bad\ncat".to_string()];
        assert!(normalize_app_categories(&with_ctrl).is_err());

        let too_many: Vec<String> = (0..=MAX_APP_CATEGORIES).map(|i| format!("Cat{i}")).collect();
        assert!(normalize_app_categories(&too_many).is_err());
    }

    #[test]
    fn canonicalizes_and_registers_new_app_categories() {
        let pool = db::init_db(Path::new(":memory:")).expect("in-memory db");
        assert_eq!(canonicalize_and_register_app_category(&pool, "   ").unwrap(), "");
        assert!(read_app_categories_from_db(&pool).is_empty());

        assert_eq!(
            canonicalize_and_register_app_category(&pool, "Media").unwrap(),
            "Media"
        );
        assert_eq!(
            canonicalize_and_register_app_category(&pool, "media").unwrap(),
            "Media"
        );
        assert_eq!(
            canonicalize_and_register_app_category(&pool, "Tools").unwrap(),
            "Tools"
        );
        assert_eq!(read_app_categories_from_db(&pool), vec!["Media", "Tools"]);
    }

    #[test]
    fn validates_and_applies_app_category_renames() {
        let pool = db::init_db(Path::new(":memory:")).expect("in-memory db");
        {
            let conn = pool.lock().unwrap();
            conn.execute(
                "INSERT INTO app_tiles (tile_key, display_name, category, created_at, updated_at) VALUES
                 ('custom:1', 'Jellyfin', 'Média', 100, 100),
                 ('custom:2', 'Sonarr', 'média', 100, 100),
                 ('custom:3', 'Uptime', 'Monitoring', 100, 100)",
                [],
            )
            .unwrap();
        }
        assert!(validate_app_category_renames(&[AppCategoryRename {
            from: "Média".to_string(),
            to: "   ".to_string(),
        }])
        .is_err());

        let validated = validate_app_category_renames(&[AppCategoryRename {
            from: "Média".to_string(),
            to: "Médias".to_string(),
        }])
        .unwrap();
        let count = apply_app_category_renames(&pool, &validated).unwrap();
        assert_eq!(count, 2);

        let conn = pool.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT tile_key, category FROM app_tiles ORDER BY tile_key")
            .unwrap();
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(
            rows,
            vec![
                ("custom:1".to_string(), "Médias".to_string()),
                ("custom:2".to_string(), "Médias".to_string()),
                ("custom:3".to_string(), "Monitoring".to_string()),
            ]
        );
    }
}
