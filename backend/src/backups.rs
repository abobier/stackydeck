use crate::db::DbPool;
use crate::settings;
use crate::stacks;
use crate::state::AppState;
use axum::{
    body::{Body, Bytes},
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{Datelike, DateTime, Local, TimeZone, Timelike, Utc};
use futures_util::stream;
use regex::Regex;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Component, Path as FsPath, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::Mutex;

const DEFAULT_SCHEDULE_MODE: &str = "daily";
const DEFAULT_SCHEDULE_HOUR: u8 = 3;
const DEFAULT_SCHEDULE_MINUTE: u8 = 0;
const DEFAULT_SCHEDULE_WEEKDAY: u8 = 0;
const DEFAULT_SCHEDULE_CRON: &str = "0 3 * * *";
const DEFAULT_RETENTION_COUNT: u32 = 7;

static BACKUP_RUNNING: AtomicBool = AtomicBool::new(false);

fn backup_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn stack_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$").unwrap())
}

fn is_valid_stack_name(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    stack_name_re().is_match(name) && low != "stackydeck" && low != "vpsdeck"
}

fn read_setting_raw(db: &DbPool, key: &str) -> Option<String> {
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

fn normalize_backup_dir_input(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.len() > 255 || trimmed.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("Backup directory must be at most 255 characters without control characters.".to_string());
    }
    if !trimmed.starts_with('/') {
        return Err("Backup directory must be an absolute path starting with '/'.".to_string());
    }
    let normalized = trimmed.trim_end_matches('/');
    if normalized.is_empty() {
        return Err("Backup directory cannot be '/'.".to_string());
    }
    if FsPath::new(normalized)
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("Backup directory cannot contain '..'.".to_string());
    }
    Ok(normalized.to_string())
}

// ============================================================================
// Pure-Rust 5-Field Cron Parser & Matcher
// ============================================================================

#[derive(Debug, Clone)]
pub struct CronSpec {
    minutes: Vec<bool>, // 0..=59
    hours: Vec<bool>,   // 0..=23
    doms: Vec<bool>,    // 1..=31
    months: Vec<bool>,  // 1..=12
    dows: Vec<bool>,    // 0..=6 (0 = Sunday)
    dom_wild: bool,
    dow_wild: bool,
}

fn parse_cron_field(field: &str, min: usize, max: usize, is_dow: bool) -> Result<(Vec<bool>, bool), String> {
    let trimmed = field.trim();
    if trimmed.is_empty() {
        return Err("Empty cron field.".to_string());
    }
    let mut allowed = vec![false; max + 1];
    let is_wild = trimmed == "*";

    for part in trimmed.split(',') {
        let p = part.trim();
        if p.is_empty() {
            return Err(format!("Empty segment in cron field '{field}'."));
        }
        let (range_part, step) = if let Some((r, s)) = p.split_once('/') {
            let st: usize = s
                .parse()
                .map_err(|_| format!("Invalid cron step '/{s}' in '{field}'."))?;
            if st == 0 {
                return Err(format!("Cron step cannot be 0 in '{field}'."));
            }
            (r, st)
        } else {
            (p, 1usize)
        };

        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((a, b)) = range_part.split_once('-') {
            let mut s: usize = a
                .parse()
                .map_err(|_| format!("Invalid cron range start '{a}' in '{field}'."))?;
            let mut e: usize = b
                .parse()
                .map_err(|_| format!("Invalid cron range end '{b}' in '{field}'."))?;
            if is_dow {
                if s == 7 {
                    s = 0;
                }
                if e == 7 {
                    e = 6;
                }
            }
            if s < min || e > max || s > e {
                return Err(format!("Cron range '{range_part}' out of bounds ({min}..={max})."));
            }
            (s, e)
        } else {
            let mut v: usize = range_part
                .parse()
                .map_err(|_| format!("Invalid cron value '{range_part}' in '{field}'."))?;
            if is_dow && v == 7 {
                v = 0;
            }
            if v < min || v > max {
                return Err(format!("Cron value '{v}' out of bounds ({min}..={max})."));
            }
            let e = if step > 1 { max } else { v };
            (v, e)
        };

        let mut i = start;
        while i <= end {
            allowed[i] = true;
            i += step;
        }
    }

    if !allowed.iter().any(|&v| v) {
        return Err(format!("Cron field '{field}' matches no values."));
    }
    Ok((allowed, is_wild))
}

impl CronSpec {
    pub fn parse(expr: &str) -> Result<Self, String> {
        let fields: Vec<&str> = expr.split_whitespace().collect();
        if fields.len() != 5 {
            return Err("Cron expression must have exactly 5 fields (min hour dom month dow).".to_string());
        }
        let (minutes, _) = parse_cron_field(fields[0], 0, 59, false)?;
        let (hours, _) = parse_cron_field(fields[1], 0, 23, false)?;
        let (doms, dom_wild) = parse_cron_field(fields[2], 1, 31, false)?;
        let (months, _) = parse_cron_field(fields[3], 1, 12, false)?;
        let (dows, dow_wild) = parse_cron_field(fields[4], 0, 6, true)?;
        Ok(Self {
            minutes,
            hours,
            doms,
            months,
            dows,
            dom_wild,
            dow_wild,
        })
    }

    pub fn from_schedule(cfg: &BackupScheduleConfig) -> Result<Self, String> {
        let expr = match cfg.mode.as_str() {
            "hourly" => format!("{} * * * *", cfg.minute),
            "daily" => format!("{} {} * * *", cfg.minute, cfg.hour),
            "weekly" => format!("{} {} * * {}", cfg.minute, cfg.hour, cfg.weekday),
            "cron" => cfg.cron_expression.clone(),
            other => return Err(format!("Invalid backup schedule mode '{other}'.")),
        };
        Self::parse(&expr)
    }

    pub fn matches(&self, dt: &DateTime<Local>) -> bool {
        let min = dt.minute() as usize;
        let hour = dt.hour() as usize;
        let dom = dt.day() as usize;
        let month = dt.month() as usize;
        let dow = dt.weekday().num_days_from_sunday() as usize;

        if !self.minutes[min] || !self.hours[hour] || !self.months[month] {
            return false;
        }
        match (self.dom_wild, self.dow_wild) {
            (true, true) => true,
            (false, true) => self.doms[dom],
            (true, false) => self.dows[dow],
            (false, false) => self.doms[dom] || self.dows[dow],
        }
    }

    pub fn next_run_after(&self, from: DateTime<Local>) -> Option<i64> {
        let start_ts = from.timestamp();
        let next_min_ts = start_ts - start_ts.rem_euclid(60) + 60;
        let max_iters = 35 * 24 * 60; // scan up to 35 days ahead
        for i in 0..max_iters {
            let candidate_ts = next_min_ts + i * 60;
            if let Some(dt) = Local.timestamp_opt(candidate_ts, 0).single() {
                if self.matches(&dt) {
                    return Some(candidate_ts);
                }
            }
        }
        None
    }
}

// ============================================================================
// Types & Settings Persistence
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupRecord {
    pub id: i64,
    pub stack_name: String,
    pub filename: String,
    pub file_path: String,
    pub size_bytes: u64,
    pub trigger_type: String,
    pub status: String,
    pub error_message: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupScheduleConfig {
    pub enabled: bool,
    pub mode: String, // hourly | daily | weekly | cron
    pub hour: u8,
    pub minute: u8,
    pub weekday: u8, // 0 = Sunday .. 6 = Saturday
    pub cron_expression: String,
    pub retention_count: u32,
    pub selected_stacks: Vec<String>,
    pub backup_dir: String,
    pub effective_backup_dir: String,
}

#[derive(Serialize)]
pub struct BackupsOverviewResponse {
    pub running: bool,
    pub effective_backup_dir: String,
    pub total_size_bytes: u64,
    pub next_run_at: Option<i64>,
    pub schedule: BackupScheduleConfig,
    pub records: Vec<BackupRecord>,
}

pub fn effective_backup_dir(state: &AppState) -> PathBuf {
    if let Some(custom) = read_setting_raw(&state.db, "backup_dir") {
        if let Ok(norm) = normalize_backup_dir_input(&custom) {
            if !norm.is_empty() {
                return PathBuf::from(norm);
            }
        }
    }
    settings::effective_stacks_dir(state).join(".backups")
}

pub fn load_schedule_config(state: &AppState) -> BackupScheduleConfig {
    let enabled = matches!(
        read_setting_raw(&state.db, "backup_schedule_enabled")
            .as_deref()
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("true" | "1" | "yes")
    );
    let mode = read_setting_raw(&state.db, "backup_schedule_mode")
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| matches!(s.as_str(), "hourly" | "daily" | "weekly" | "cron"))
        .unwrap_or_else(|| DEFAULT_SCHEDULE_MODE.to_string());
    let hour = read_setting_raw(&state.db, "backup_schedule_hour")
        .and_then(|v| v.parse::<u8>().ok())
        .filter(|h| *h <= 23)
        .unwrap_or(DEFAULT_SCHEDULE_HOUR);
    let minute = read_setting_raw(&state.db, "backup_schedule_minute")
        .and_then(|v| v.parse::<u8>().ok())
        .filter(|m| *m <= 59)
        .unwrap_or(DEFAULT_SCHEDULE_MINUTE);
    let weekday = read_setting_raw(&state.db, "backup_schedule_weekday")
        .and_then(|v| v.parse::<u8>().ok())
        .filter(|d| *d <= 6)
        .unwrap_or(DEFAULT_SCHEDULE_WEEKDAY);
    let cron_expression = read_setting_raw(&state.db, "backup_schedule_cron")
        .unwrap_or_else(|| DEFAULT_SCHEDULE_CRON.to_string());
    let retention_count = read_setting_raw(&state.db, "backup_retention_count")
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|r| (1..=365).contains(r))
        .unwrap_or(DEFAULT_RETENTION_COUNT);
    let selected_stacks: Vec<String> = read_setting_raw(&state.db, "backup_selected_stacks")
        .map(|csv| {
            csv.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty() && is_valid_stack_name(s))
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    let backup_dir = read_setting_raw(&state.db, "backup_dir").unwrap_or_default();
    let effective_dir = effective_backup_dir(state).to_string_lossy().to_string();

    BackupScheduleConfig {
        enabled,
        mode,
        hour,
        minute,
        weekday,
        cron_expression,
        retention_count,
        selected_stacks,
        backup_dir,
        effective_backup_dir: effective_dir,
    }
}

fn load_all_records(state: &AppState) -> Result<Vec<BackupRecord>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, stack_name, filename, file_path, size_bytes, trigger_type, status, error_message, created_at
             FROM backup_records ORDER BY created_at DESC, id DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(BackupRecord {
                id: row.get(0)?,
                stack_name: row.get(1)?,
                filename: row.get(2)?,
                file_path: row.get(3)?,
                size_bytes: row.get::<_, i64>(4)?.max(0) as u64,
                trigger_type: row.get(5)?,
                status: row.get(6)?,
                error_message: row.get(7)?,
                created_at: row.get(8)?,
            })
        })
        .map_err(|e| e.to_string())?;
    Ok(rows.filter_map(Result::ok).collect())
}

fn load_record_by_id(state: &AppState, id: i64) -> Result<Option<BackupRecord>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.query_row(
        "SELECT id, stack_name, filename, file_path, size_bytes, trigger_type, status, error_message, created_at
         FROM backup_records WHERE id = ?1",
        [id],
        |row| {
            Ok(BackupRecord {
                id: row.get(0)?,
                stack_name: row.get(1)?,
                filename: row.get(2)?,
                file_path: row.get(3)?,
                size_bytes: row.get::<_, i64>(4)?.max(0) as u64,
                trigger_type: row.get(5)?,
                status: row.get(6)?,
                error_message: row.get(7)?,
                created_at: row.get(8)?,
            })
        },
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn insert_record(
    state: &AppState,
    stack_name: &str,
    filename: &str,
    file_path: &str,
    size_bytes: u64,
    trigger_type: &str,
    status: &str,
    error_message: &str,
) -> Result<BackupRecord, String> {
    let now = Utc::now().timestamp();
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO backup_records (stack_name, filename, file_path, size_bytes, trigger_type, status, error_message, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        rusqlite::params![
            stack_name,
            filename,
            file_path,
            size_bytes as i64,
            trigger_type,
            status,
            error_message,
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    let id = conn.last_insert_rowid();
    Ok(BackupRecord {
        id,
        stack_name: stack_name.to_string(),
        filename: filename.to_string(),
        file_path: file_path.to_string(),
        size_bytes,
        trigger_type: trigger_type.to_string(),
        status: status.to_string(),
        error_message: error_message.to_string(),
        created_at: now,
    })
}

fn enforce_retention(state: &AppState, stack_name: &str, keep: u32) {
    let keep_count = keep.max(1) as usize;
    let to_delete: Vec<(i64, String)> = {
        let Ok(conn) = state.db.lock() else {
            return;
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, file_path FROM backup_records
             WHERE stack_name = ?1 AND status = 'ok'
             ORDER BY created_at DESC, id DESC",
        ) else {
            return;
        };
        let rows: Vec<(i64, String)> = stmt
            .query_map([stack_name], |r| Ok((r.get(0)?, r.get(1)?)))
            .map(|it| it.filter_map(Result::ok).collect())
            .unwrap_or_default();
        rows.into_iter().skip(keep_count).collect()
    };

    for (id, file_path) in to_delete {
        let _ = fs::remove_file(&file_path);
        if let Ok(conn) = state.db.lock() {
            let _ = conn.execute("DELETE FROM backup_records WHERE id = ?1", [id]);
        }
    }
}

// ============================================================================
// Tar Archive Safety Validation
// ============================================================================

pub fn validate_tar_entry_path(entry: &str, expected_stack: &str) -> Result<(), String> {
    let trimmed = entry.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Err("Empty archive entry path.".to_string());
    }
    if trimmed.starts_with('/') {
        return Err(format!("Absolute path rejected in archive: '{trimmed}'."));
    }
    let stripped = trimmed
        .strip_prefix("./")
        .unwrap_or(&trimmed)
        .trim_end_matches('/');
    if stripped.is_empty() {
        return Err(format!("Invalid root entry in archive: '{trimmed}'."));
    }
    for comp in stripped.split('/') {
        if comp == ".." {
            return Err(format!("Path traversal rejected in archive: '{trimmed}'."));
        }
    }
    if stripped == expected_stack {
        return Ok(());
    }
    let prefix = format!("{expected_stack}/");
    if stripped.starts_with(&prefix) {
        return Ok(());
    }
    Err(format!(
        "Archive entry '{trimmed}' is outside expected stack folder '{expected_stack}/'."
    ))
}

// ============================================================================
// Core Backup Creation
// ============================================================================

fn unique_backup_filename(stack_name: &str, backup_stack_dir: &FsPath) -> String {
    let stamp = Local::now().format("%Y%m%d-%H%M%S").to_string();
    let base = format!("{stack_name}-{stamp}.tar.gz");
    if !backup_stack_dir.join(&base).exists() {
        return base;
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    format!("{stack_name}-{stamp}-{nanos}.tar.gz")
}

pub async fn create_stack_backup(
    state: &AppState,
    stack_name: &str,
    trigger_type: &str,
) -> Result<BackupRecord, String> {
    if !is_valid_stack_name(stack_name) {
        return Err(format!("Invalid stack name: '{stack_name}'."));
    }
    let stacks_root = settings::effective_stacks_dir(state);
    let source_dir = stacks_root.join(stack_name);
    if !source_dir.is_dir() {
        return Err(format!("Stack '{stack_name}' directory not found."));
    }

    let backup_root = effective_backup_dir(state);
    let backup_stack_dir = backup_root.join(stack_name);
    if let Err(e) = fs::create_dir_all(&backup_stack_dir) {
        let msg = format!("Failed to create backup directory '{}': {e}", backup_stack_dir.display());
        let err_file = unique_backup_filename(stack_name, &backup_stack_dir);
        let _ = insert_record(state, stack_name, &err_file, "", 0, trigger_type, "error", &msg);
        return Err(msg);
    }

    let filename = unique_backup_filename(stack_name, &backup_stack_dir);
    let final_path = backup_stack_dir.join(&filename);
    let tmp_path = backup_stack_dir.join(format!("{filename}.tmp"));

    let output = Command::new("tar")
        .arg("-czf")
        .arg(&tmp_path)
        .arg("-C")
        .arg(&stacks_root)
        .arg(stack_name)
        .output()
        .await;

    let tar_res = match output {
        Ok(out) if out.status.success() => Ok(()),
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            Err(if detail.is_empty() {
                format!("tar exited with status {}", out.status)
            } else {
                detail
            })
        }
        Err(e) => Err(format!("Failed to execute tar: {e}")),
    };

    if let Err(err) = tar_res {
        let _ = fs::remove_file(&tmp_path);
        let _ = insert_record(
            state,
            stack_name,
            &filename,
            &final_path.to_string_lossy(),
            0,
            trigger_type,
            "error",
            &err,
        );
        return Err(err);
    }

    if let Err(e) = fs::rename(&tmp_path, &final_path) {
        let _ = fs::remove_file(&tmp_path);
        let msg = format!("Failed to finalize backup archive: {e}");
        let _ = insert_record(state, stack_name, &filename, "", 0, trigger_type, "error", &msg);
        return Err(msg);
    }

    let size_bytes = fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0);
    let record = insert_record(
        state,
        stack_name,
        &filename,
        &final_path.to_string_lossy(),
        size_bytes,
        trigger_type,
        "ok",
        "",
    )?;

    let cfg = load_schedule_config(state);
    enforce_retention(state, stack_name, cfg.retention_count);
    Ok(record)
}

// ============================================================================
// Background Scheduler
// ============================================================================

pub fn spawn_scheduler(state: AppState) {
    tokio::spawn(async move {
        let mut last_minute_key = String::new();
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let cfg = load_schedule_config(&state);
            if !cfg.enabled {
                continue;
            }
            let Ok(spec) = CronSpec::from_schedule(&cfg) else {
                continue;
            };
            let now = Local::now();
            let minute_key = now.format("%Y-%m-%d %H:%M").to_string();
            if minute_key == last_minute_key || !spec.matches(&now) {
                continue;
            }
            last_minute_key = minute_key;

            let target_stacks = if cfg.selected_stacks.is_empty() {
                stacks::list_stack_names(&state)
            } else {
                cfg.selected_stacks.clone()
            };
            if target_stacks.is_empty() {
                continue;
            }

            let _guard = backup_lock().lock().await;
            BACKUP_RUNNING.store(true, Ordering::SeqCst);
            for name in target_stacks {
                match create_stack_backup(&state, &name, "scheduled").await {
                    Ok(rec) => {
                        tracing::info!(
                            "Scheduled backup completed for stack '{}' ({} bytes)",
                            name,
                            rec.size_bytes
                        );
                    }
                    Err(e) => {
                        tracing::warn!("Scheduled backup failed for stack '{}': {}", name, e);
                    }
                }
            }
            BACKUP_RUNNING.store(false, Ordering::SeqCst);
        }
    });
}

// ============================================================================
// Admin API Handlers
// ============================================================================

fn api_error(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": msg.into() }))).into_response()
}

pub async fn list_backups(State(state): State<AppState>) -> Response {
    let schedule = load_schedule_config(&state);
    let next_run_at = if schedule.enabled {
        CronSpec::from_schedule(&schedule)
            .ok()
            .and_then(|spec| spec.next_run_after(Local::now()))
    } else {
        None
    };
    let records = match load_all_records(&state) {
        Ok(r) => r,
        Err(e) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    };
    let total_size_bytes: u64 = records
        .iter()
        .filter(|r| r.status == "ok")
        .map(|r| r.size_bytes)
        .sum();
    let effective_backup_dir = schedule.effective_backup_dir.clone();

    Json(BackupsOverviewResponse {
        running: BACKUP_RUNNING.load(Ordering::SeqCst),
        effective_backup_dir,
        total_size_bytes,
        next_run_at,
        schedule,
        records,
    })
    .into_response()
}

#[derive(Deserialize)]
pub struct RunBackupPayload {
    pub stack: Option<String>,
}

pub async fn run_backup(
    State(state): State<AppState>,
    Json(payload): Json<RunBackupPayload>,
) -> Response {
    let _guard = backup_lock().lock().await;
    BACKUP_RUNNING.store(true, Ordering::SeqCst);

    let targets: Vec<String> = match payload.stack.as_deref().map(str::trim).filter(|s| !s.is_empty())
    {
        Some(single) => {
            if !is_valid_stack_name(single) {
                BACKUP_RUNNING.store(false, Ordering::SeqCst);
                return api_error(StatusCode::BAD_REQUEST, "Invalid stack name.");
            }
            vec![single.to_string()]
        }
        None => stacks::list_stack_names(&state),
    };

    if targets.is_empty() {
        BACKUP_RUNNING.store(false, Ordering::SeqCst);
        return api_error(StatusCode::BAD_REQUEST, "No stacks found to back up.");
    }

    let mut created = Vec::new();
    let mut errors = Vec::new();
    for name in targets {
        match create_stack_backup(&state, &name, "manual").await {
            Ok(rec) => created.push(rec),
            Err(e) => errors.push(format!("{name}: {e}")),
        }
    }
    BACKUP_RUNNING.store(false, Ordering::SeqCst);

    if created.is_empty() && !errors.is_empty() {
        return api_error(StatusCode::BAD_REQUEST, errors.join("\n"));
    }

    Json(serde_json::json!({
        "ok": errors.is_empty(),
        "created": created,
        "errors": errors,
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct UpdateSchedulePayload {
    pub enabled: bool,
    pub mode: String,
    pub hour: u8,
    pub minute: u8,
    pub weekday: u8,
    #[serde(default)]
    pub cron_expression: String,
    pub retention_count: u32,
    #[serde(default)]
    pub selected_stacks: Vec<String>,
    #[serde(default)]
    pub backup_dir: String,
}

pub async fn update_schedule(
    State(state): State<AppState>,
    Json(payload): Json<UpdateSchedulePayload>,
) -> Response {
    let mode = payload.mode.trim().to_ascii_lowercase();
    if !matches!(mode.as_str(), "hourly" | "daily" | "weekly" | "cron") {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Invalid schedule mode (expected hourly, daily, weekly, or cron).",
        );
    }
    if payload.hour > 23 {
        return api_error(StatusCode::BAD_REQUEST, "Hour must be between 0 and 23.");
    }
    if payload.minute > 59 {
        return api_error(StatusCode::BAD_REQUEST, "Minute must be between 0 and 59.");
    }
    if payload.weekday > 6 {
        return api_error(StatusCode::BAD_REQUEST, "Weekday must be between 0 and 6.");
    }
    if !(1..=365).contains(&payload.retention_count) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Retention count must be between 1 and 365.",
        );
    }
    let cron_trimmed = payload.cron_expression.trim().to_string();
    if mode == "cron" {
        if let Err(e) = CronSpec::parse(&cron_trimmed) {
            return api_error(StatusCode::BAD_REQUEST, e);
        }
    } else if !cron_trimmed.is_empty() {
        if let Err(e) = CronSpec::parse(&cron_trimmed) {
            return api_error(StatusCode::BAD_REQUEST, e);
        }
    }
    let normalized_dir = match normalize_backup_dir_input(&payload.backup_dir) {
        Ok(d) => d,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };

    let mut clean_stacks = BTreeSet::new();
    for s in &payload.selected_stacks {
        let t = s.trim();
        if t.is_empty() {
            continue;
        }
        if !is_valid_stack_name(t) {
            return api_error(StatusCode::BAD_REQUEST, format!("Invalid stack name '{t}'."));
        }
        clean_stacks.insert(t.to_string());
    }
    let stacks_csv = clean_stacks.into_iter().collect::<Vec<_>>().join(",");

    let pairs = [
        (
            "backup_schedule_enabled",
            if payload.enabled { "true" } else { "false" }.to_string(),
        ),
        ("backup_schedule_mode", mode),
        ("backup_schedule_hour", payload.hour.to_string()),
        ("backup_schedule_minute", payload.minute.to_string()),
        ("backup_schedule_weekday", payload.weekday.to_string()),
        (
            "backup_schedule_cron",
            if cron_trimmed.is_empty() {
                DEFAULT_SCHEDULE_CRON.to_string()
            } else {
                cron_trimmed
            },
        ),
        ("backup_retention_count", payload.retention_count.to_string()),
        ("backup_selected_stacks", stacks_csv),
        ("backup_dir", normalized_dir),
    ];
    for (k, v) in pairs {
        if let Err(e) = settings::set_setting(&state.db, k, &v) {
            return api_error(StatusCode::INTERNAL_SERVER_ERROR, e);
        }
    }

    let schedule = load_schedule_config(&state);
    let next_run_at = if schedule.enabled {
        CronSpec::from_schedule(&schedule)
            .ok()
            .and_then(|spec| spec.next_run_after(Local::now()))
    } else {
        None
    };

    Json(serde_json::json!({
        "ok": true,
        "schedule": schedule,
        "next_run_at": next_run_at,
    }))
    .into_response()
}

pub async fn download_backup(State(state): State<AppState>, Path(id): Path<i64>) -> Response {
    let rec = match load_record_by_id(&state, id) {
        Ok(Some(r)) => r,
        Ok(None) => return api_error(StatusCode::NOT_FOUND, "Backup record not found."),
        Err(e) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    };
    if rec.status != "ok" || rec.file_path.is_empty() {
        return api_error(StatusCode::BAD_REQUEST, "Backup archive is not available.");
    }
    let path = PathBuf::from(&rec.file_path);
    let file = match tokio::fs::File::open(&path).await {
        Ok(f) => f,
        Err(_) => return api_error(StatusCode::NOT_FOUND, "Backup archive file missing on disk."),
    };
    let file_len = match file.metadata().await {
        Ok(m) => m.len(),
        Err(e) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };

    let safe_filename = rec
        .filename
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect::<String>();
    let disposition = format!("attachment; filename=\"{safe_filename}\"");

    let chunk_stream = stream::try_unfold(file, |mut f| async move {
        let mut buf = vec![0u8; 64 * 1024];
        let n = f.read(&mut buf).await?;
        if n == 0 {
            Ok::<_, std::io::Error>(None)
        } else {
            buf.truncate(n);
            Ok(Some((Bytes::from(buf), f)))
        }
    });

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/gzip")
        .header(header::CONTENT_DISPOSITION, disposition)
        .header(header::CONTENT_LENGTH, file_len.to_string())
        .body(Body::from_stream(chunk_stream))
        .unwrap_or_else(|e| api_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

#[derive(Deserialize, Default)]
pub struct RestoreBackupPayload {
    pub redeploy: Option<bool>,
}

pub async fn restore_backup(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    body: Option<Json<RestoreBackupPayload>>,
) -> Response {
    let redeploy = body.map(|Json(p)| p.redeploy.unwrap_or(false)).unwrap_or(false);
    let _guard = backup_lock().lock().await;
    BACKUP_RUNNING.store(true, Ordering::SeqCst);

    let result = restore_backup_inner(&state, id, redeploy).await;
    BACKUP_RUNNING.store(false, Ordering::SeqCst);
    result
}

async fn restore_backup_inner(state: &AppState, id: i64, redeploy: bool) -> Response {
    let rec = match load_record_by_id(state, id) {
        Ok(Some(r)) => r,
        Ok(None) => return api_error(StatusCode::NOT_FOUND, "Backup record not found."),
        Err(e) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    };
    if rec.status != "ok" || !is_valid_stack_name(&rec.stack_name) {
        return api_error(StatusCode::BAD_REQUEST, "Backup cannot be restored.");
    }
    let archive_path = PathBuf::from(&rec.file_path);
    if !archive_path.is_file() {
        return api_error(StatusCode::NOT_FOUND, "Backup archive file missing on disk.");
    }

    // 1. Validate every entry path inside the tar archive before extracting
    let list_out = match Command::new("tar").arg("-tzf").arg(&archive_path).output().await {
        Ok(o) if o.status.success() => o,
        Ok(o) => {
            let err = String::from_utf8_lossy(&o.stderr).trim().to_string();
            return api_error(StatusCode::BAD_REQUEST, format!("Invalid archive: {err}"));
        }
        Err(e) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("tar failed: {e}")),
    };
    let entries_text = String::from_utf8_lossy(&list_out.stdout);
    let mut entry_count = 0usize;
    for line in entries_text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        entry_count += 1;
        if let Err(e) = validate_tar_entry_path(line, &rec.stack_name) {
            return api_error(StatusCode::BAD_REQUEST, e);
        }
    }
    if entry_count == 0 {
        return api_error(StatusCode::BAD_REQUEST, "Archive is empty.");
    }

    // 2. Extract into temporary directory beside the stack folder
    let stacks_root = settings::effective_stacks_dir(state);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_dir = stacks_root.join(format!(".restore-tmp-{nanos}"));
    let old_dir = stacks_root.join(format!(".restore-old-{nanos}"));
    let target_dir = stacks_root.join(&rec.stack_name);

    if let Err(e) = fs::create_dir_all(&tmp_dir) {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to create temporary restore directory: {e}"),
        );
    }

    let extract_out = Command::new("tar")
        .arg("-xzf")
        .arg(&archive_path)
        .arg("-C")
        .arg(&tmp_dir)
        .output()
        .await;
    match extract_out {
        Ok(o) if o.status.success() => {}
        Ok(o) => {
            let _ = fs::remove_dir_all(&tmp_dir);
            let err = String::from_utf8_lossy(&o.stderr).trim().to_string();
            return api_error(StatusCode::BAD_REQUEST, format!("Failed to extract archive: {err}"));
        }
        Err(e) => {
            let _ = fs::remove_dir_all(&tmp_dir);
            return api_error(StatusCode::INTERNAL_SERVER_ERROR, format!("tar failed: {e}"));
        }
    }

    let extracted_stack_dir = tmp_dir.join(&rec.stack_name);
    if !extracted_stack_dir.is_dir() {
        let _ = fs::remove_dir_all(&tmp_dir);
        return api_error(
            StatusCode::BAD_REQUEST,
            "Restored archive did not contain the expected stack folder.",
        );
    }

    // 3. Atomic swap with rollback if moving restored directory fails
    let had_existing = target_dir.exists();
    if had_existing {
        if let Err(e) = fs::rename(&target_dir, &old_dir) {
            let _ = fs::remove_dir_all(&tmp_dir);
            return api_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to move existing stack folder aside: {e}"),
            );
        }
    }
    if let Err(e) = fs::rename(&extracted_stack_dir, &target_dir) {
        if had_existing {
            let _ = fs::rename(&old_dir, &target_dir);
        }
        let _ = fs::remove_dir_all(&tmp_dir);
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to place restored stack folder: {e}"),
        );
    }
    let _ = fs::remove_dir_all(&old_dir);
    let _ = fs::remove_dir_all(&tmp_dir);

    let mut redeploy_output: Option<String> = None;
    let mut redeploy_warning: Option<String> = None;
    if redeploy {
        match stacks::redeploy_stack_dir(state, &rec.stack_name).await {
            Ok(out) => redeploy_output = Some(out),
            Err(err) => redeploy_warning = Some(err),
        }
    }

    Json(serde_json::json!({
        "ok": true,
        "stack_name": rec.stack_name,
        "filename": rec.filename,
        "redeployed": redeploy && redeploy_warning.is_none(),
        "redeploy_output": redeploy_output,
        "redeploy_warning": redeploy_warning,
    }))
    .into_response()
}

pub async fn delete_backup(State(state): State<AppState>, Path(id): Path<i64>) -> Response {
    let rec = match load_record_by_id(&state, id) {
        Ok(Some(r)) => r,
        Ok(None) => return api_error(StatusCode::NOT_FOUND, "Backup record not found."),
        Err(e) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, e),
    };
    if !rec.file_path.is_empty() {
        let _ = fs::remove_file(&rec.file_path);
    }
    if let Ok(conn) = state.db.lock() {
        let _ = conn.execute("DELETE FROM backup_records WHERE id = ?1", [id]);
    }
    Json(serde_json::json!({ "ok": true, "deleted": id })).into_response()
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_matches_cron_expressions() {
        let spec = CronSpec::parse("30 2 * * 1-5").expect("valid weekday cron");
        let mon = Local.with_ymd_and_hms(2027, 1, 4, 2, 30, 0).single().unwrap();
        let sun = Local.with_ymd_and_hms(2027, 1, 3, 2, 30, 0).single().unwrap();
        assert!(spec.matches(&mon));
        assert!(!spec.matches(&sun));

        let step = CronSpec::parse("*/15 * * * *").expect("valid step cron");
        let m0 = Local.with_ymd_and_hms(2027, 1, 4, 5, 0, 0).single().unwrap();
        let m15 = Local.with_ymd_and_hms(2027, 1, 4, 5, 15, 0).single().unwrap();
        let m10 = Local.with_ymd_and_hms(2027, 1, 4, 5, 10, 0).single().unwrap();
        assert!(step.matches(&m0));
        assert!(step.matches(&m15));
        assert!(!step.matches(&m10));

        assert!(CronSpec::parse("0 3 * *").is_err());
        assert!(CronSpec::parse("60 3 * * *").is_err());
        assert!(CronSpec::parse("*/0 * * * *").is_err());

        let next = spec.next_run_after(sun).expect("next run found");
        let next_dt = Local.timestamp_opt(next, 0).single().unwrap();
        assert_eq!(next_dt.hour(), 2);
        assert_eq!(next_dt.minute(), 30);
        assert_eq!(next_dt.weekday().num_days_from_sunday(), 1);
    }

    #[test]
    fn validates_tar_entry_paths_strictly() {
        assert!(validate_tar_entry_path("demo/", "demo").is_ok());
        assert!(validate_tar_entry_path("demo/compose.yaml", "demo").is_ok());
        assert!(validate_tar_entry_path("./demo/data/app.db", "demo").is_ok());
        assert!(validate_tar_entry_path("/etc/passwd", "demo").is_err());
        assert!(validate_tar_entry_path("demo/../other/compose.yaml", "demo").is_err());
        assert!(validate_tar_entry_path("other/compose.yaml", "demo").is_err());
        assert!(validate_tar_entry_path("", "demo").is_err());
    }
}
