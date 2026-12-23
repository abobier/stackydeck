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

fn read_setting(db: &DbPool, key: &str) -> Option<String> {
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

fn write_setting(db: &DbPool, key: &str, value: &str) -> Result<(), String> {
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

pub fn effective_base_domain(state: &AppState) -> Option<String> {
    read_setting(&state.db, "base_domain")
        .map(|s| s.to_lowercase())
        .or_else(|| crate::proxy::derive_base_domain(state.config.admin_domain.as_deref()))
}

pub fn effective_ssl_email(state: &AppState) -> Option<String> {
    read_setting(&state.db, "ssl_email").or_else(|| state.config.admin_email.clone())
}

pub fn effective_retention_hours(state: &AppState) -> i64 {
    read_setting(&state.db, "metrics_retention_hours")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|h| (24..=720).contains(h))
        .unwrap_or(state.config.metrics_retention_hours)
}

#[derive(Serialize)]
pub struct SettingsResponse {
    pub server_name: String,
    pub detected_hostname: String,
    pub detected_os: String,
    pub base_domain: String,
    pub effective_base_domain: Option<String>,
    pub ssl_email: String,
    pub effective_ssl_email: Option<String>,
    pub metrics_retention_hours: i64,
    pub app_version: String,
    pub github_repo: String,
    pub stacks_dir: String,
}

#[derive(Deserialize)]
pub struct UpdateSettingsPayload {
    pub server_name: Option<String>,
    pub base_domain: Option<String>,
    pub ssl_email: Option<String>,
    pub metrics_retention_hours: Option<i64>,
}

fn build_response(state: &AppState) -> SettingsResponse {
    let (detected_hostname, detected_os) = get_detected_host();
    SettingsResponse {
        server_name: read_setting(&state.db, "server_name").unwrap_or_default(),
        detected_hostname,
        detected_os,
        base_domain: read_setting(&state.db, "base_domain").unwrap_or_default(),
        effective_base_domain: effective_base_domain(state),
        ssl_email: read_setting(&state.db, "ssl_email").unwrap_or_default(),
        effective_ssl_email: effective_ssl_email(state),
        metrics_retention_hours: effective_retention_hours(state),
        app_version: state.config.app_version.clone(),
        github_repo: state.config.github_repo.clone(),
        stacks_dir: state.config.stacks_dir.to_string_lossy().to_string(),
    }
}

pub fn validate_settings_payload(p: &UpdateSettingsPayload) -> Result<(), &'static str> {
    if let Some(name) = p.server_name.as_deref() {
        let t = name.trim();
        if t.len() > 64 || t.chars().any(|c| c.is_control()) {
            return Err("Server name must be at most 64 characters without control characters.");
        }
    }
    if let Some(domain) = p.base_domain.as_deref() {
        let t = domain.trim();
        if !t.is_empty() && !domain_regex().is_match(t) {
            return Err("Invalid base domain (e.g. example.com).");
        }
    }
    if let Some(email) = p.ssl_email.as_deref() {
        let t = email.trim();
        if !t.is_empty() && !email_regex().is_match(t) {
            return Err("Invalid default SSL email address.");
        }
    }
    if let Some(hours) = p.metrics_retention_hours {
        if !(24..=720).contains(&hours) {
            return Err("Metrics retention must be between 24 and 720 hours.");
        }
    }
    Ok(())
}

pub async fn get_settings(State(state): State<AppState>) -> Response {
    Json(build_response(&state)).into_response()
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

    Json(build_response(&state)).into_response()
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
            base_domain: Some("example.be".to_string()),
            ssl_email: Some("admin@example.be".to_string()),
            metrics_retention_hours: Some(168),
        })
        .is_ok());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            server_name: Some("".to_string()),
            base_domain: Some("".to_string()),
            ssl_email: Some("".to_string()),
            metrics_retention_hours: Some(72),
        })
        .is_ok());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            server_name: None,
            base_domain: Some("not a domain".to_string()),
            ssl_email: None,
            metrics_retention_hours: None,
        })
        .is_err());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            server_name: None,
            base_domain: None,
            ssl_email: Some("bad-email".to_string()),
            metrics_retention_hours: None,
        })
        .is_err());

        assert!(validate_settings_payload(&UpdateSettingsPayload {
            server_name: None,
            base_domain: None,
            ssl_email: None,
            metrics_retention_hours: Some(5),
        })
        .is_err());
    }

    #[test]
    fn persists_and_clears_settings_in_sqlite() {
        let pool = db::init_db(Path::new(":memory:")).expect("in-memory db");
        write_setting(&pool, "server_name", "ovh-vps-1").unwrap();
        assert_eq!(read_setting(&pool, "server_name"), Some("ovh-vps-1".to_string()));
        write_setting(&pool, "server_name", "").unwrap();
        assert_eq!(read_setting(&pool, "server_name"), None);
    }
}
