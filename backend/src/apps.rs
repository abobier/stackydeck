use crate::db::DbPool;
use crate::proxy::ProxyHost;
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bollard::container::ListContainersOptions;
use chrono::Utc;
use regex::Regex;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

static CUSTOM_TILE_SEQ: AtomicU64 = AtomicU64::new(0);

const ALLOWED_ACCENTS: [&str; 8] = [
    "sky", "emerald", "violet", "amber", "rose", "cyan", "indigo", "slate",
];

const ALLOWED_DATA_URI_PREFIXES: [&str; 5] = [
    "data:image/png;base64,",
    "data:image/jpeg;base64,",
    "data:image/jpg;base64,",
    "data:image/webp;base64,",
    "data:image/gif;base64,",
];

const MAX_ICON_DATA_URI_LEN: usize = 160_000;

fn tile_key_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9:_-]{1,96}$").unwrap())
}

fn stack_dir_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$").unwrap())
}

#[derive(Debug, Clone)]
struct AppTileRow {
    tile_key: String,
    display_name: String,
    description: String,
    url: String,
    icon_url: String,
    icon_name: String,
    accent: String,
    category: String,
    stack_name: String,
    proxy_host_id: Option<i64>,
    hidden: bool,
    admin_only: bool,
    sort_order: i32,
    is_custom: bool,
    created_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AppTileView {
    pub tile_key: String,
    pub display_name: String,
    pub default_name: String,
    pub description: String,
    pub url: Option<String>,
    pub default_url: Option<String>,
    pub custom_url: String,
    pub ssl_active: bool,
    pub domain: Option<String>,
    pub icon_url: String,
    pub icon_name: String,
    pub accent: String,
    pub category: String,
    pub stack_name: Option<String>,
    pub proxy_host_id: Option<i64>,
    pub status: Option<String>,
    pub running_containers: usize,
    pub total_containers: usize,
    pub hidden: bool,
    pub admin_only: bool,
    pub sort_order: i32,
    pub is_custom: bool,
    pub customized: bool,
    pub created_at: i64,
}

#[derive(Deserialize)]
pub struct SaveAppTilePayload {
    pub display_name: Option<String>,
    pub description: Option<String>,
    pub url: Option<String>,
    pub icon_url: Option<String>,
    pub icon_name: Option<String>,
    pub accent: Option<String>,
    pub category: Option<String>,
    pub proxy_host_id: Option<i64>,
    pub hidden: Option<bool>,
    pub admin_only: Option<bool>,
    pub sort_order: Option<i32>,
}

fn prettify_name(raw: &str) -> String {
    let words: Vec<String> = raw
        .split(['-', '_', '.'])
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect();
    if words.is_empty() {
        raw.to_string()
    } else {
        words.join(" ")
    }
}

fn validate_tile_key(key: &str) -> Result<(), &'static str> {
    if !tile_key_regex().is_match(key) {
        return Err("Invalid tile key.");
    }
    Ok(())
}

fn validate_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.len() > 512
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("Invalid URL format.");
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("URL must start with http:// or https://.");
    }
    Ok(trimmed.to_string())
}

fn validate_icon_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("Invalid icon URL.");
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        if trimmed.len() > 1024 || trimmed.chars().any(|c| c.is_whitespace()) {
            return Err("Icon URL must be at most 1024 characters without spaces.");
        }
        return Ok(trimmed.to_string());
    }
    let lower = trimmed.to_lowercase();
    if ALLOWED_DATA_URI_PREFIXES.iter().any(|p| lower.starts_with(p)) {
        if trimmed.len() > MAX_ICON_DATA_URI_LEN {
            return Err("Uploaded icon image is too large (max ~120 KB encoded).");
        }
        return Ok(trimmed.to_string());
    }
    Err("Icon must be an http(s) URL or a PNG/JPEG/WEBP/GIF image data URI.")
}

fn sanitize_accent(raw: Option<&str>) -> String {
    let candidate = raw.unwrap_or("sky").trim().to_lowercase();
    if ALLOWED_ACCENTS.contains(&candidate.as_str()) {
        candidate
    } else {
        "sky".to_string()
    }
}

fn sanitize_short_text(raw: Option<&str>, max_len: usize, label: &str) -> Result<String, String> {
    let t = raw.unwrap_or("").trim();
    if t.chars().count() > max_len || t.chars().any(|c| c.is_control()) {
        return Err(format!("{label} must be at most {max_len} characters."));
    }
    Ok(t.to_string())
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

fn proxy_host_url(host: &ProxyHost) -> Option<(String, bool, String)> {
    let primary = host.domains.first()?.trim().to_string();
    if primary.is_empty() {
        return None;
    }
    let ssl_active = host.ssl_enabled && host.cert_exists;
    let scheme = if ssl_active { "https" } else { "http" };
    Some((format!("{scheme}://{primary}"), ssl_active, primary))
}

fn load_all_tiles(db: &DbPool) -> Result<Vec<AppTileRow>, String> {
    let conn = db.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT tile_key, display_name, description, url, icon_url, icon_name, accent, category, stack_name, proxy_host_id, hidden, sort_order, is_custom, COALESCE(NULLIF(created_at, 0), updated_at), updated_at, admin_only
             FROM app_tiles",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            Ok(AppTileRow {
                tile_key: row.get(0)?,
                display_name: row.get(1)?,
                description: row.get(2)?,
                url: row.get(3)?,
                icon_url: row.get(4)?,
                icon_name: row.get(5)?,
                accent: row.get(6)?,
                category: row.get(7)?,
                stack_name: row.get(8)?,
                proxy_host_id: row.get(9)?,
                hidden: row.get::<_, i64>(10)? != 0,
                sort_order: row.get(11)?,
                is_custom: row.get::<_, i64>(12)? != 0,
                created_at: row.get(13)?,
                updated_at: row.get(14)?,
                admin_only: row.get::<_, i64>(15)? != 0,
            })
        })
        .map_err(|e| e.to_string())?;

    Ok(rows.filter_map(Result::ok).collect())
}

#[allow(clippy::too_many_arguments)]
fn upsert_tile_row(
    db: &DbPool,
    tile_key: &str,
    display_name: &str,
    description: &str,
    url: &str,
    icon_url: &str,
    icon_name: &str,
    accent: &str,
    category: &str,
    stack_name: &str,
    proxy_host_id: Option<i64>,
    hidden: bool,
    admin_only: bool,
    sort_order: i32,
    is_custom: bool,
) -> Result<(), String> {
    let conn = db.lock().map_err(|e| e.to_string())?;
    let now = Utc::now().timestamp();
    let existing_custom: Option<i64> = conn
        .query_row(
            "SELECT is_custom FROM app_tiles WHERE tile_key = ?1",
            [tile_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let effective_custom = existing_custom.map(|v| v != 0).unwrap_or(is_custom);
    conn.execute(
        "INSERT INTO app_tiles (tile_key, display_name, description, url, icon_url, icon_name, accent, category, stack_name, proxy_host_id, hidden, admin_only, sort_order, is_custom, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
         ON CONFLICT(tile_key) DO UPDATE SET
            display_name = excluded.display_name,
            description = excluded.description,
            url = excluded.url,
            icon_url = excluded.icon_url,
            icon_name = excluded.icon_name,
            accent = excluded.accent,
            category = excluded.category,
            stack_name = CASE WHEN excluded.stack_name != '' THEN excluded.stack_name ELSE app_tiles.stack_name END,
            proxy_host_id = excluded.proxy_host_id,
            hidden = excluded.hidden,
            admin_only = excluded.admin_only,
            sort_order = excluded.sort_order,
            is_custom = excluded.is_custom,
            created_at = CASE WHEN app_tiles.created_at > 0 THEN app_tiles.created_at ELSE excluded.created_at END,
            updated_at = excluded.updated_at",
        rusqlite::params![
            tile_key,
            display_name,
            description,
            url,
            icon_url,
            icon_name,
            accent,
            category,
            stack_name,
            proxy_host_id,
            if hidden { 1 } else { 0 },
            if admin_only { 1 } else { 0 },
            sort_order,
            if effective_custom { 1 } else { 0 },
            now,
            now,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn delete_tile_row(db: &DbPool, tile_key: &str) -> Result<usize, String> {
    let conn = db.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM app_tiles WHERE tile_key = ?1", [tile_key])
        .map_err(|e| e.to_string())
}

fn path_created_and_modified_secs(path: &std::path::Path) -> (Option<i64>, Option<i64>) {
    let Ok(meta) = fs::metadata(path) else {
        return (None, None);
    };
    let to_secs = |res: std::io::Result<std::time::SystemTime>| -> Option<i64> {
        res.ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .filter(|&s| s > 0)
    };
    (to_secs(meta.created()), to_secs(meta.modified()))
}

fn parse_custom_tile_created_at(tile_key: &str) -> Option<i64> {
    let rest = tile_key.strip_prefix("custom:")?;
    let ms_part = rest.split('-').next()?;
    let ms = ms_part.parse::<i64>().ok()?;
    (ms > 0).then_some(ms / 1000)
}

struct DockerSnapshot {
    stack_counts: HashMap<String, (usize, usize)>,
    stack_targets: HashMap<String, HashSet<String>>,
    stack_created: HashMap<String, i64>,
    container_running: HashMap<String, bool>,
}

async fn gather_docker_snapshot(state: &AppState) -> DockerSnapshot {
    let mut stack_counts: HashMap<String, (usize, usize)> = HashMap::new();
    let mut stack_targets: HashMap<String, HashSet<String>> = HashMap::new();
    let mut stack_created: HashMap<String, i64> = HashMap::new();
    let mut container_running: HashMap<String, bool> = HashMap::new();

    if let Some(docker) = state.docker.as_ref() {
        if let Ok(list) = docker
            .list_containers(Some(ListContainersOptions::<String> {
                all: true,
                ..Default::default()
            }))
            .await
        {
            for c in list {
                let running = c.state.as_deref() == Some("running");
                let created_ts = c.created.filter(|&ts| ts > 0);
                let names: Vec<String> = c
                    .names
                    .unwrap_or_default()
                    .into_iter()
                    .map(|n| n.trim_start_matches('/').to_lowercase())
                    .filter(|n| !n.is_empty())
                    .collect();

                for n in &names {
                    container_running.insert(n.clone(), running);
                }

                if let Some(labels) = c.labels.as_ref() {
                    if let Some(project) = labels.get("com.docker.compose.project") {
                        let entry = stack_counts.entry(project.clone()).or_insert((0, 0));
                        entry.1 += 1;
                        if running {
                            entry.0 += 1;
                        }
                        if let Some(ts) = created_ts {
                            stack_created
                                .entry(project.clone())
                                .and_modify(|cur| {
                                    if ts < *cur {
                                        *cur = ts;
                                    }
                                })
                                .or_insert(ts);
                        }
                        let targets = stack_targets.entry(project.clone()).or_default();
                        targets.insert(project.to_lowercase());
                        for n in &names {
                            targets.insert(n.clone());
                        }
                        if let Some(svc) = labels.get("com.docker.compose.service") {
                            targets.insert(svc.to_lowercase());
                        }
                    }
                }
            }
        }
    }

    DockerSnapshot {
        stack_counts,
        stack_targets,
        stack_created,
        container_running,
    }
}

async fn build_app_tiles(state: &AppState) -> Vec<AppTileView> {
    let proxy_hosts: Vec<ProxyHost> = crate::proxy::load_all_hosts(state)
        .unwrap_or_default()
        .into_iter()
        .filter(|h| !h.is_protected)
        .collect();
    let proxy_by_id: HashMap<i64, &ProxyHost> = proxy_hosts.iter().map(|h| (h.id, h)).collect();

    let saved_rows = load_all_tiles(&state.db).unwrap_or_default();
    let saved_by_key: HashMap<String, AppTileRow> = saved_rows
        .into_iter()
        .map(|r| (r.tile_key.clone(), r))
        .collect();

    let docker_snap = gather_docker_snapshot(state).await;

    let stacks_dir = crate::settings::effective_stacks_dir(state);
    let mut stack_names = Vec::new();
    if let Ok(entries) = fs::read_dir(&stacks_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()).map(String::from) else {
                continue;
            };
            if !stack_dir_regex().is_match(&name) || name.eq_ignore_ascii_case("stackydeck") {
                continue;
            }
            stack_names.push(name);
        }
    }
    stack_names.sort();

    let mut matched_proxy_ids: HashSet<i64> = HashSet::new();
    let mut tiles: Vec<AppTileView> = Vec::new();

    // 1. Auto-discovered Compose stacks
    for name in stack_names {
        let tile_key = format!("stack:{name}");
        let saved = saved_by_key.get(&tile_key);
        let default_name = prettify_name(&name);
        let stack_lower = name.to_lowercase();
        let targets = docker_snap.stack_targets.get(&name);

        let linked_host: Option<&ProxyHost> = saved
            .and_then(|r| r.proxy_host_id)
            .and_then(|id| proxy_by_id.get(&id).copied())
            .or_else(|| {
                proxy_hosts.iter().find(|h| {
                    let fh = h.forward_host.to_lowercase();
                    if fh == stack_lower {
                        return true;
                    }
                    if let Some(ts) = targets {
                        if ts.contains(&fh) {
                            return true;
                        }
                    }
                    if let Some(primary) = h.domains.first() {
                        if let Some(first_label) = primary.split('.').next() {
                            if first_label.eq_ignore_ascii_case(&name) {
                                return true;
                            }
                        }
                    }
                    false
                })
            });

        if let Some(h) = linked_host {
            matched_proxy_ids.insert(h.id);
        }

        let (default_url, ssl_active, domain) = match linked_host.and_then(proxy_host_url) {
            Some((u, ssl, dom)) => (Some(u), ssl, Some(dom)),
            None => (None, false, None),
        };

        let (running, total) = docker_snap
            .stack_counts
            .get(&name)
            .copied()
            .unwrap_or((0, 0));
        let status = Some(compute_status(running, total));

        let custom_url = saved.map(|r| r.url.clone()).unwrap_or_default();
        let effective_url = if !custom_url.is_empty() {
            Some(custom_url.clone())
        } else {
            default_url.clone()
        };

        let display_name = saved
            .map(|r| r.display_name.trim())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| default_name.clone());

        let (dir_created, dir_modified) = path_created_and_modified_secs(&stacks_dir.join(&name));
        let created_at = dir_created
            .or_else(|| {
                [
                    docker_snap.stack_created.get(&name).copied(),
                    linked_host.map(|h| h.created_at),
                    saved.map(|r| r.created_at),
                    dir_modified,
                ]
                .into_iter()
                .flatten()
                .filter(|&ts| ts > 0)
                .min()
            })
            .unwrap_or(0);

        tiles.push(AppTileView {
            tile_key,
            display_name,
            default_name,
            description: saved.map(|r| r.description.clone()).unwrap_or_default(),
            url: effective_url,
            default_url,
            custom_url,
            ssl_active,
            domain,
            icon_url: saved.map(|r| r.icon_url.clone()).unwrap_or_default(),
            icon_name: saved.map(|r| r.icon_name.clone()).unwrap_or_default(),
            accent: saved
                .map(|r| r.accent.clone())
                .filter(|a| ALLOWED_ACCENTS.contains(&a.as_str()))
                .unwrap_or_else(|| "sky".to_string()),
            category: saved.map(|r| r.category.clone()).unwrap_or_default(),
            stack_name: Some(name),
            proxy_host_id: linked_host.map(|h| h.id),
            status,
            running_containers: running,
            total_containers: total,
            hidden: saved.map(|r| r.hidden).unwrap_or(false),
            admin_only: saved.map(|r| r.admin_only).unwrap_or(false),
            sort_order: saved.map(|r| r.sort_order).unwrap_or(0),
            is_custom: false,
            customized: saved.is_some(),
            created_at,
        });
    }

    // 2. Unmatched non-protected Nginx proxy hosts
    for host in &proxy_hosts {
        if matched_proxy_ids.contains(&host.id) {
            continue;
        }
        let tile_key = format!("proxy:{}", host.id);
        let saved = saved_by_key.get(&tile_key);
        let primary = host.domains.first().cloned().unwrap_or_default();
        let default_label = primary
            .split('.')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(&host.forward_host);
        let default_name = prettify_name(default_label);

        let (default_url, ssl_active, domain) = match proxy_host_url(host) {
            Some((u, ssl, dom)) => (Some(u), ssl, Some(dom)),
            None => (None, false, None),
        };

        let container_key = host.forward_host.to_lowercase();
        let (status, running, total) = match docker_snap.container_running.get(&container_key) {
            Some(true) => (Some("running".to_string()), 1, 1),
            Some(false) => (Some("stopped".to_string()), 0, 1),
            None => (None, 0, 0),
        };

        let custom_url = saved.map(|r| r.url.clone()).unwrap_or_default();
        let effective_url = if !custom_url.is_empty() {
            Some(custom_url.clone())
        } else {
            default_url.clone()
        };

        let display_name = saved
            .map(|r| r.display_name.trim())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| default_name.clone());

        let created_at = if host.created_at > 0 {
            host.created_at
        } else {
            saved.map(|r| r.created_at).unwrap_or(0)
        };

        tiles.push(AppTileView {
            tile_key,
            display_name,
            default_name,
            description: saved.map(|r| r.description.clone()).unwrap_or_default(),
            url: effective_url,
            default_url,
            custom_url,
            ssl_active,
            domain,
            icon_url: saved.map(|r| r.icon_url.clone()).unwrap_or_default(),
            icon_name: saved.map(|r| r.icon_name.clone()).unwrap_or_default(),
            accent: saved
                .map(|r| r.accent.clone())
                .filter(|a| ALLOWED_ACCENTS.contains(&a.as_str()))
                .unwrap_or_else(|| "emerald".to_string()),
            category: saved.map(|r| r.category.clone()).unwrap_or_default(),
            stack_name: None,
            proxy_host_id: Some(host.id),
            status,
            running_containers: running,
            total_containers: total,
            hidden: saved.map(|r| r.hidden).unwrap_or(false),
            admin_only: saved.map(|r| r.admin_only).unwrap_or(false),
            sort_order: saved.map(|r| r.sort_order).unwrap_or(0),
            is_custom: false,
            customized: saved.is_some(),
            created_at,
        });
    }

    // 3. Custom user-created tiles
    for row in saved_by_key.values().filter(|r| r.is_custom) {
        let linked_host = row
            .proxy_host_id
            .and_then(|id| proxy_by_id.get(&id).copied());
        let (default_url, ssl_active, domain) = match linked_host.and_then(proxy_host_url) {
            Some((u, ssl, dom)) => (Some(u), ssl, Some(dom)),
            None => (None, false, None),
        };
        let effective_url = if !row.url.is_empty() {
            Some(row.url.clone())
        } else {
            default_url.clone()
        };
        let display_name = if row.display_name.trim().is_empty() {
            row.tile_key.clone()
        } else {
            row.display_name.clone()
        };
        let created_at = if row.created_at > 0 {
            row.created_at
        } else {
            parse_custom_tile_created_at(&row.tile_key).unwrap_or(row.updated_at)
        };

        tiles.push(AppTileView {
            tile_key: row.tile_key.clone(),
            display_name: display_name.clone(),
            default_name: display_name,
            description: row.description.clone(),
            url: effective_url,
            default_url,
            custom_url: row.url.clone(),
            ssl_active,
            domain,
            icon_url: row.icon_url.clone(),
            icon_name: row.icon_name.clone(),
            accent: if ALLOWED_ACCENTS.contains(&row.accent.as_str()) {
                row.accent.clone()
            } else {
                "violet".to_string()
            },
            category: row.category.clone(),
            stack_name: if row.stack_name.is_empty() {
                None
            } else {
                Some(row.stack_name.clone())
            },
            proxy_host_id: row.proxy_host_id,
            status: None,
            running_containers: 0,
            total_containers: 0,
            hidden: row.hidden,
            admin_only: row.admin_only,
            sort_order: row.sort_order,
            is_custom: true,
            customized: true,
            created_at,
        });
    }

    tiles.sort_by(|a, b| {
        a.sort_order
            .cmp(&b.sort_order)
            .then_with(|| a.display_name.to_lowercase().cmp(&b.display_name.to_lowercase()))
    });

    tiles
}

pub async fn list_apps(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let is_admin = crate::auth::is_request_admin(&state, &headers);
    let tiles: Vec<AppTileView> = build_app_tiles(&state)
        .await
        .into_iter()
        .filter(|t| is_admin || (!t.admin_only && !t.hidden))
        .collect();
    Json(tiles).into_response()
}

pub async fn list_app_categories(State(state): State<AppState>) -> Response {
    Json(crate::settings::effective_app_categories(&state)).into_response()
}

pub async fn list_homepage_apps(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !crate::settings::effective_homepage_enabled(&state) {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Standalone homepage is disabled." })),
        )
            .into_response();
    }
    if crate::settings::effective_homepage_require_auth(&state)
        && !crate::auth::is_request_authenticated(&state, &headers)
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "Authentication required." })),
        )
            .into_response();
    }
    let is_admin = crate::auth::is_request_admin(&state, &headers);
    let tiles: Vec<AppTileView> = build_app_tiles(&state)
        .await
        .into_iter()
        .filter(|t| !t.hidden && (is_admin || !t.admin_only))
        .collect();
    ([(header::CACHE_CONTROL, "no-store")], Json(tiles)).into_response()
}

pub async fn create_app_tile(
    State(state): State<AppState>,
    Json(payload): Json<SaveAppTilePayload>,
) -> Response {
    let display_name = match sanitize_short_text(payload.display_name.as_deref(), 64, "Display name")
    {
        Ok(s) if !s.is_empty() => s,
        Ok(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "Display name is required." })),
            )
                .into_response();
        }
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let description = match sanitize_short_text(payload.description.as_deref(), 160, "Description") {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let category = match sanitize_short_text(payload.category.as_deref(), 32, "Category") {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let category = match crate::settings::canonicalize_and_register_app_category(&state.db, &category)
    {
        Ok(c) => c,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let icon_name = match sanitize_short_text(payload.icon_name.as_deref(), 32, "Icon name") {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let url = match validate_url(payload.url.as_deref().unwrap_or("")) {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let icon_url = match validate_icon_url(payload.icon_url.as_deref().unwrap_or("")) {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let accent = sanitize_accent(payload.accent.as_deref());
    let seq = CUSTOM_TILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tile_key = format!("custom:{}-{seq}", Utc::now().timestamp_millis());

    if let Err(e) = upsert_tile_row(
        &state.db,
        &tile_key,
        &display_name,
        &description,
        &url,
        &icon_url,
        &icon_name,
        &accent,
        &category,
        "",
        payload.proxy_host_id,
        payload.hidden.unwrap_or(false),
        payload.admin_only.unwrap_or(false),
        payload.sort_order.unwrap_or(0),
        true,
    ) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response();
    }

    (
        StatusCode::CREATED,
        Json(serde_json::json!({ "ok": true, "tile_key": tile_key })),
    )
        .into_response()
}

pub async fn save_app_tile(
    State(state): State<AppState>,
    Path(tile_key): Path<String>,
    Json(payload): Json<SaveAppTilePayload>,
) -> Response {
    if let Err(e) = validate_tile_key(&tile_key) {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
            .into_response();
    }
    let display_name = match sanitize_short_text(payload.display_name.as_deref(), 64, "Display name")
    {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let description = match sanitize_short_text(payload.description.as_deref(), 160, "Description") {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let category = match sanitize_short_text(payload.category.as_deref(), 32, "Category") {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let category = match crate::settings::canonicalize_and_register_app_category(&state.db, &category)
    {
        Ok(c) => c,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let icon_name = match sanitize_short_text(payload.icon_name.as_deref(), 32, "Icon name") {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let url = match validate_url(payload.url.as_deref().unwrap_or("")) {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let icon_url = match validate_icon_url(payload.icon_url.as_deref().unwrap_or("")) {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
                .into_response();
        }
    };
    let accent = sanitize_accent(payload.accent.as_deref());
    let stack_name = tile_key.strip_prefix("stack:").unwrap_or("");
    let is_custom = tile_key.starts_with("custom:");

    if let Err(e) = upsert_tile_row(
        &state.db,
        &tile_key,
        &display_name,
        &description,
        &url,
        &icon_url,
        &icon_name,
        &accent,
        &category,
        stack_name,
        payload.proxy_host_id,
        payload.hidden.unwrap_or(false),
        payload.admin_only.unwrap_or(false),
        payload.sort_order.unwrap_or(0),
        is_custom,
    ) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response();
    }

    Json(serde_json::json!({ "ok": true })).into_response()
}

pub async fn delete_app_tile(
    State(state): State<AppState>,
    Path(tile_key): Path<String>,
) -> Response {
    if let Err(e) = validate_tile_key(&tile_key) {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e })))
            .into_response();
    }
    match delete_tile_row(&state.db, &tile_key) {
        Ok(_) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    #[test]
    fn prettifies_default_tile_names() {
        assert_eq!(prettify_name("uptime-kuma"), "Uptime Kuma");
        assert_eq!(prettify_name("my_cool.app"), "My Cool App");
        assert_eq!(prettify_name("n8n"), "N8n");
    }

    #[test]
    fn validates_urls_and_icons_safely() {
        assert_eq!(
            validate_url("https://app.example.be").unwrap(),
            "https://app.example.be"
        );
        assert_eq!(
            validate_url("http://localhost:8080").unwrap(),
            "http://localhost:8080"
        );
        assert!(validate_url("javascript:alert(1)").is_err());
        assert!(validate_url("ftp://example.com").is_err());

        assert!(validate_icon_url("https://example.com/icon.png").is_ok());
        assert!(validate_icon_url("data:image/png;base64,iVBORw0KGgo=").is_ok());
        assert!(validate_icon_url("data:image/svg+xml;base64,PHN2Zz4=").is_err());
        let huge = format!("data:image/png;base64,{}", "A".repeat(MAX_ICON_DATA_URI_LEN));
        assert!(validate_icon_url(&huge).is_err());
    }

    #[test]
    fn persists_and_deletes_app_tiles_in_sqlite() {
        let pool = db::init_db(std::path::Path::new(":memory:")).expect("in-memory db");
        upsert_tile_row(
            &pool,
            "stack:uptime-kuma",
            "Monitoring",
            "Status checks",
            "",
            "",
            "activity",
            "emerald",
            "Ops",
            "uptime-kuma",
            Some(2),
            false,
            false,
            10,
            false,
        )
        .unwrap();

        let rows = load_all_tiles(&pool).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].display_name, "Monitoring");
        assert_eq!(rows[0].proxy_host_id, Some(2));
        assert_eq!(rows[0].sort_order, 10);
        assert!(!rows[0].admin_only);
        assert!(rows[0].created_at > 0);
        let original_created_at = rows[0].created_at;

        // Updating the tile must preserve its original created_at timestamp
        {
            let conn = pool.lock().unwrap();
            conn.execute(
                "UPDATE app_tiles SET created_at = 1700000000 WHERE tile_key = 'stack:uptime-kuma'",
                [],
            )
            .unwrap();
        }
        upsert_tile_row(
            &pool,
            "stack:uptime-kuma",
            "Monitoring v2",
            "Status checks",
            "",
            "",
            "activity",
            "emerald",
            "Ops",
            "uptime-kuma",
            Some(2),
            false,
            true,
            10,
            false,
        )
        .unwrap();
        let rows_after = load_all_tiles(&pool).unwrap();
        assert_eq!(rows_after[0].display_name, "Monitoring v2");
        assert!(rows_after[0].admin_only);
        assert_eq!(rows_after[0].created_at, 1700000000);
        assert_ne!(original_created_at, 0);

        let deleted = delete_tile_row(&pool, "stack:uptime-kuma").unwrap();
        assert_eq!(deleted, 1);
        assert!(load_all_tiles(&pool).unwrap().is_empty());
    }

    #[test]
    fn parses_custom_tile_creation_timestamp() {
        assert_eq!(
            parse_custom_tile_created_at("custom:1700000000123-0"),
            Some(1700000000)
        );
        assert_eq!(parse_custom_tile_created_at("stack:uptime-kuma"), None);
        assert_eq!(parse_custom_tile_created_at("custom:invalid"), None);
        assert_eq!(parse_custom_tile_created_at("custom:0-1"), None);
    }
}
