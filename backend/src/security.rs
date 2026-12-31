use axum::{extract::Query, response::IntoResponse, Json};
use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, Utc};
use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const CACHE_TTL_SECS: u64 = 30;
const TAIL_MAX_BYTES: u64 = 512 * 1024;
const SECONDS_24H: i64 = 86_400;

static SECURITY_CACHE: OnceLock<Mutex<Option<(Instant, SecurityStats)>>> = OnceLock::new();

fn cache_lock() -> &'static Mutex<Option<(Instant, SecurityStats)>> {
    SECURITY_CACHE.get_or_init(|| Mutex::new(None))
}

pub fn invalidate_security_cache() {
    if let Ok(mut guard) = cache_lock().lock() {
        *guard = None;
    }
}

#[derive(Deserialize)]
pub struct SecurityQuery {
    pub force: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Fail2banJail {
    pub name: String,
    pub currently_banned: u64,
    pub bans_24h: u64,
    pub failed_24h: u64,
    pub total_banned: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Fail2banEvent {
    pub jail: String,
    pub ip: String,
    pub action: String,
    pub ts: String,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Fail2banStats {
    pub available: bool,
    pub running: bool,
    pub currently_banned: u64,
    pub bans_24h: u64,
    pub failed_24h: u64,
    pub total_banned: u64,
    pub jails: Vec<Fail2banJail>,
    pub recent_bans: Vec<Fail2banEvent>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FirewallRule {
    pub action: String,
    pub proto: String,
    pub port: String,
    pub direction: String,
    pub source: String,
    pub comment: Option<String>,
    pub ipv4: bool,
    pub ipv6: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PortCount {
    pub port: String,
    pub count: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct IpCount {
    pub ip: String,
    pub count: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FirewallBlockEvent {
    pub ts: String,
    pub src_ip: String,
    pub proto: String,
    pub dst_port: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FirewallDefaultPolicies {
    pub incoming: String,
    pub outgoing: String,
    pub routed: String,
}

impl Default for FirewallDefaultPolicies {
    fn default() -> Self {
        Self {
            incoming: "DENY".to_string(),
            outgoing: "ALLOW".to_string(),
            routed: "DENY".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct FirewallStats {
    pub available: bool,
    pub enabled: bool,
    pub log_level: Option<String>,
    pub default_policies: FirewallDefaultPolicies,
    pub rules_count: usize,
    pub rules: Vec<FirewallRule>,
    pub logs_available: bool,
    pub blocked_24h: u64,
    pub blocked_sample: u64,
    pub top_ports: Vec<PortCount>,
    pub top_ips: Vec<IpCount>,
    pub recent_blocks: Vec<FirewallBlockEvent>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SecurityStats {
    pub mounts_ready: bool,
    pub collected_at: i64,
    pub fail2ban: Fail2banStats,
    pub firewall: FirewallStats,
}

pub async fn get_security_stats(Query(q): Query<SecurityQuery>) -> impl IntoResponse {
    let force = q.force.unwrap_or(false);
    if !force {
        if let Ok(guard) = cache_lock().lock() {
            if let Some((at, ref stats)) = *guard {
                if at.elapsed() < Duration::from_secs(CACHE_TTL_SECS) {
                    return Json(stats.clone());
                }
            }
        }
    }

    let stats = tokio::task::spawn_blocking(collect_security_stats)
        .await
        .unwrap_or_else(|_| SecurityStats {
            mounts_ready: false,
            collected_at: Utc::now().timestamp(),
            fail2ban: Fail2banStats::default(),
            firewall: FirewallStats::default(),
        });

    if let Ok(mut guard) = cache_lock().lock() {
        *guard = Some((Instant::now(), stats.clone()));
    }

    Json(stats)
}

fn detect_host_root() -> Option<PathBuf> {
    if Path::new("/host/var/log").is_dir() {
        Some(PathBuf::from("/host"))
    } else if !Path::new("/.dockerenv").exists() && Path::new("/var/log").is_dir() {
        Some(PathBuf::from("/"))
    } else {
        None
    }
}

fn collect_security_stats() -> SecurityStats {
    let now = Utc::now().timestamp();
    let Some(base_root) = detect_host_root() else {
        return SecurityStats {
            mounts_ready: false,
            collected_at: now,
            fail2ban: Fail2banStats::default(),
            firewall: FirewallStats::default(),
        };
    };

    let fail2ban = collect_fail2ban(&base_root, now);
    let firewall = collect_firewall(&base_root, now);

    SecurityStats {
        mounts_ready: true,
        collected_at: now,
        fail2ban,
        firewall,
    }
}

fn read_file_tail(path: &Path, max_bytes: u64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(max_bytes);
    if start > 0 {
        file.seek(SeekFrom::Start(start)).ok()?;
    }
    let mut buf = Vec::with_capacity(len.saturating_sub(start).min(max_bytes) as usize);
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf).into_owned();
    if start > 0 {
        // Drop first partial truncated line
        if let Some(idx) = text.find('\n') {
            return Some(text[idx + 1..].to_string());
        }
    }
    Some(text)
}

fn is_fail2ban_process_running() -> bool {
    let Ok(entries) = fs::read_dir("/proc") else {
        return false;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let cmdline_path = entry.path().join("cmdline");
        if let Ok(bytes) = fs::read(&cmdline_path) {
            if bytes.windows(b"fail2ban-server".len()).any(|w| w == b"fail2ban-server") {
                return true;
            }
        }
    }
    false
}

fn sqlite_table_exists(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?1",
        [table],
        |row| row.get::<_, String>(0),
    )
    .is_ok()
}

fn open_readonly_sqlite(db_path: &Path) -> Option<Connection> {
    if let Ok(conn) = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        let _ = conn.busy_timeout(Duration::from_millis(1000));
        if conn.query_row("SELECT 1", [], |r| r.get::<_, i64>(0)).is_ok() {
            return Some(conn);
        }
    }
    let uri = format!("file:{}?immutable=1", db_path.display());
    Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()
}

#[derive(Default)]
struct Fail2banDbData {
    jails: Vec<String>,
    currently_banned: u64,
    bans_24h: u64,
    total_banned: u64,
    jail_active: HashMap<String, u64>,
    jail_bans_24h: HashMap<String, u64>,
    jail_total: HashMap<String, u64>,
    recent_bans: Vec<(i64, Fail2banEvent)>,
}

fn parse_fail2ban_sqlite(conn: &Connection, now_ts: i64) -> Fail2banDbData {
    let mut data = Fail2banDbData::default();
    let cutoff_24h = now_ts - SECONDS_24H;

    if sqlite_table_exists(conn, "jails") {
        if let Ok(mut stmt) = conn.prepare("SELECT name FROM jails WHERE enabled = 1") {
            if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) {
                for name in rows.flatten() {
                    data.jails.push(name);
                }
            }
        }
    }

    if sqlite_table_exists(conn, "bips") {
        if let Ok(mut stmt) =
            conn.prepare("SELECT ip, jail, timeofban, bantime, bancount FROM bips")
        {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3).unwrap_or(0),
                    row.get::<_, i64>(4).unwrap_or(1),
                ))
            }) {
                for (ip, jail, timeofban, bantime, bancount) in rows.flatten() {
                    let count = bancount.max(1) as u64;
                    data.total_banned = data.total_banned.saturating_add(count);
                    *data.jail_total.entry(jail.clone()).or_insert(0) += count;

                    let is_active = bantime == -1 || timeofban.saturating_add(bantime) > now_ts;
                    if is_active {
                        data.currently_banned = data.currently_banned.saturating_add(1);
                        *data.jail_active.entry(jail.clone()).or_insert(0) += 1;
                    }
                    if timeofban >= cutoff_24h {
                        data.bans_24h = data.bans_24h.saturating_add(1);
                        *data.jail_bans_24h.entry(jail.clone()).or_insert(0) += 1;
                    }

                    let ts_str = DateTime::from_timestamp(timeofban, 0)
                        .map(|dt| dt.format("%Y-%m-%d %H:%M:%S").to_string())
                        .unwrap_or_default();
                    data.recent_bans.push((
                        timeofban,
                        Fail2banEvent {
                            jail,
                            ip,
                            action: if is_active {
                                "Ban".to_string()
                            } else {
                                "Expired".to_string()
                            },
                            ts: ts_str,
                        },
                    ));
                }
            }
        }
    } else if sqlite_table_exists(conn, "bans") {
        if let Ok(mut stmt) = conn.prepare("SELECT jail, ip, timeofban FROM bans") {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            }) {
                for (jail, ip, timeofban) in rows.flatten() {
                    data.total_banned = data.total_banned.saturating_add(1);
                    *data.jail_total.entry(jail.clone()).or_insert(0) += 1;
                    if timeofban >= cutoff_24h {
                        data.bans_24h = data.bans_24h.saturating_add(1);
                        *data.jail_bans_24h.entry(jail.clone()).or_insert(0) += 1;
                    }
                    let ts_str = DateTime::from_timestamp(timeofban, 0)
                        .map(|dt| dt.format("%Y-%m-%d %H:%M:%S").to_string())
                        .unwrap_or_default();
                    data.recent_bans.push((
                        timeofban,
                        Fail2banEvent {
                            jail,
                            ip,
                            action: "Ban".to_string(),
                            ts: ts_str,
                        },
                    ));
                }
            }
        }
    }

    data.recent_bans.sort_by(|a, b| b.0.cmp(&a.0));
    data.recent_bans.truncate(10);
    data
}

#[derive(Default)]
struct Fail2banLogData {
    failed_24h: u64,
    bans_24h: u64,
    jail_failed_24h: HashMap<String, u64>,
    jail_bans_24h: HashMap<String, u64>,
    active_pairs: HashSet<(String, String)>,
    recent_bans: Vec<Fail2banEvent>,
    seen_jails: HashSet<String>,
}

fn fail2ban_log_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:,\d+)?\s+.*\[([^\]]+)\]\s+(Restore Ban|Ban|Unban|Found)\s+([0-9a-fA-F:.]+)",
        )
        .unwrap()
    })
}

fn parse_fail2ban_log(content: &str, now_ts: i64) -> Fail2banLogData {
    let re = fail2ban_log_regex();
    let mut data = Fail2banLogData::default();
    let min_ts = now_ts - SECONDS_24H;
    let max_ts = now_ts + 2 * 3600; // Tolerate host/container TZ offset

    for line in content.lines() {
        let Some(caps) = re.captures(line) else {
            continue;
        };
        let ts_str = &caps[1];
        let jail = caps[2].trim().to_string();
        let action = &caps[3];
        let ip = caps[4].trim().to_string();

        data.seen_jails.insert(jail.clone());
        let in_24h = NaiveDateTime::parse_from_str(ts_str, "%Y-%m-%d %H:%M:%S")
            .map(|ndt| {
                let ts = ndt.and_utc().timestamp();
                ts >= min_ts && ts <= max_ts
            })
            .unwrap_or(false);

        match action {
            "Found" => {
                if in_24h {
                    data.failed_24h = data.failed_24h.saturating_add(1);
                    *data.jail_failed_24h.entry(jail).or_insert(0) += 1;
                }
            }
            "Ban" => {
                if in_24h {
                    data.bans_24h = data.bans_24h.saturating_add(1);
                    *data.jail_bans_24h.entry(jail.clone()).or_insert(0) += 1;
                }
                data.active_pairs.insert((jail.clone(), ip.clone()));
                data.recent_bans.push(Fail2banEvent {
                    jail,
                    ip,
                    action: "Ban".to_string(),
                    ts: ts_str.to_string(),
                });
            }
            "Restore Ban" => {
                data.active_pairs.insert((jail.clone(), ip.clone()));
                data.recent_bans.push(Fail2banEvent {
                    jail,
                    ip,
                    action: "Restore Ban".to_string(),
                    ts: ts_str.to_string(),
                });
            }
            "Unban" => {
                data.active_pairs.remove(&(jail, ip));
            }
            _ => {}
        }
    }

    data.recent_bans.reverse();
    data.recent_bans.truncate(10);
    data
}

fn collect_fail2ban(base_root: &Path, now_ts: i64) -> Fail2banStats {
    let running = is_fail2ban_process_running();

    let db_path = base_root.join("var/lib/fail2ban/fail2ban.sqlite3");
    let db_data = if db_path.is_file() {
        open_readonly_sqlite(&db_path).map(|conn| parse_fail2ban_sqlite(&conn, now_ts))
    } else {
        None
    };

    let log_path = base_root.join("var/log/fail2ban.log");
    let log_data = if log_path.is_file() {
        read_file_tail(&log_path, TAIL_MAX_BYTES).map(|c| parse_fail2ban_log(&c, now_ts))
    } else {
        None
    };

    let sqlite_found = db_data.is_some();
    let log_found = log_data.is_some();
    let available = running || sqlite_found || log_found;
    if !available {
        return Fail2banStats::default();
    }

    let mut jail_names: HashSet<String> = HashSet::new();
    if let Some(ref d) = db_data {
        for j in &d.jails {
            jail_names.insert(j.clone());
        }
        for j in d.jail_active.keys() {
            jail_names.insert(j.clone());
        }
        for j in d.jail_total.keys() {
            jail_names.insert(j.clone());
        }
    }
    if let Some(ref l) = log_data {
        for j in &l.seen_jails {
            jail_names.insert(j.clone());
        }
    }

    let mut jails: Vec<Fail2banJail> = jail_names
        .into_iter()
        .map(|name| {
            let currently_banned = if let Some(ref d) = db_data {
                d.jail_active.get(&name).copied().unwrap_or(0)
            } else if let Some(ref l) = log_data {
                l.active_pairs.iter().filter(|(j, _)| j == &name).count() as u64
            } else {
                0
            };
            let bans_24h = db_data
                .as_ref()
                .and_then(|d| d.jail_bans_24h.get(&name).copied())
                .unwrap_or_else(|| {
                    log_data
                        .as_ref()
                        .and_then(|l| l.jail_bans_24h.get(&name).copied())
                        .unwrap_or(0)
                });
            let failed_24h = log_data
                .as_ref()
                .and_then(|l| l.jail_failed_24h.get(&name).copied())
                .unwrap_or(0);
            let total_banned = db_data
                .as_ref()
                .and_then(|d| d.jail_total.get(&name).copied())
                .unwrap_or(bans_24h);
            Fail2banJail {
                name,
                currently_banned,
                bans_24h,
                failed_24h,
                total_banned,
            }
        })
        .collect();
    jails.sort_by(|a, b| a.name.cmp(&b.name));

    let currently_banned = if let Some(ref d) = db_data {
        d.currently_banned
    } else if let Some(ref l) = log_data {
        l.active_pairs.len() as u64
    } else {
        0
    };

    let bans_24h = db_data
        .as_ref()
        .map(|d| d.bans_24h)
        .unwrap_or_else(|| log_data.as_ref().map(|l| l.bans_24h).unwrap_or(0));

    let failed_24h = log_data.as_ref().map(|l| l.failed_24h).unwrap_or(0);
    let total_banned = db_data.as_ref().map(|d| d.total_banned).unwrap_or(bans_24h);

    let recent_bans = if let Some(d) = db_data {
        if !d.recent_bans.is_empty() {
            d.recent_bans.into_iter().map(|(_, ev)| ev).collect()
        } else {
            log_data.map(|l| l.recent_bans).unwrap_or_default()
        }
    } else {
        log_data.map(|l| l.recent_bans).unwrap_or_default()
    };

    Fail2banStats {
        available,
        running,
        currently_banned,
        bans_24h,
        failed_24h,
        total_banned,
        jails,
        recent_bans,
    }
}

fn decode_ufw_comment(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(hex_part) = trimmed.strip_prefix("comment=") {
        let hex_token = hex_part.split_whitespace().next().unwrap_or("");
        if let Ok(bytes) = hex::decode(hex_token) {
            let decoded = String::from_utf8_lossy(&bytes).trim().to_string();
            if !decoded.is_empty() {
                return Some(decoded);
            }
        }
        return None;
    }
    if let Some(hash_comment) = trimmed.strip_prefix('#') {
        let c = hash_comment.trim();
        if !c.is_empty() {
            return Some(c.to_string());
        }
    }
    None
}

fn parse_ufw_rules_content(content: &str, is_ipv6: bool) -> Vec<FirewallRule> {
    let mut rules = Vec::new();
    for line in content.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed.strip_prefix("### tuple ### ") else {
            continue;
        };
        let parts: Vec<&str> = rest.split_whitespace().collect();
        if parts.len() < 7 {
            continue;
        }
        let action = parts[0].to_uppercase();
        let proto = parts[1].to_lowercase();
        let port = if parts[2] == "any" {
            "*".to_string()
        } else {
            parts[2].to_string()
        };
        let source = if parts[5] == "0.0.0.0/0" || parts[5] == "::/0" || parts[5] == "any" {
            "Anywhere".to_string()
        } else {
            parts[5].to_string()
        };
        let direction = parts[6].to_lowercase();
        let comment = parts[7..]
            .iter()
            .find_map(|tok| decode_ufw_comment(tok))
            .or_else(|| {
                rest.find('#')
                    .and_then(|idx| decode_ufw_comment(&rest[idx..]))
            });

        rules.push(FirewallRule {
            action,
            proto,
            port,
            direction,
            source,
            comment,
            ipv4: !is_ipv6,
            ipv6: is_ipv6,
        });
    }
    rules
}

fn merge_ufw_rules(v4: Vec<FirewallRule>, v6: Vec<FirewallRule>) -> Vec<FirewallRule> {
    let mut merged: Vec<FirewallRule> = Vec::new();
    for rule in v4.into_iter().chain(v6.into_iter()) {
        if let Some(existing) = merged.iter_mut().find(|r| {
            r.action == rule.action
                && r.proto == rule.proto
                && r.port == rule.port
                && r.direction == rule.direction
                && r.source == rule.source
        }) {
            existing.ipv4 |= rule.ipv4;
            existing.ipv6 |= rule.ipv6;
            if existing.comment.is_none() {
                existing.comment = rule.comment;
            }
        } else {
            merged.push(rule);
        }
    }
    merged
}

fn parse_syslog_ts(line: &str, now_ts: i64) -> Option<(i64, String)> {
    let first = line.split_whitespace().next()?;
    // ISO-8601 format (Debian 12 rsyslog default: 2026-12-23T01:14:22.123456+01:00)
    if first.len() >= 19 && first.as_bytes().get(4) == Some(&b'-') {
        if let Ok(dt) = DateTime::parse_from_rfc3339(first) {
            return Some((
                dt.timestamp(),
                dt.format("%Y-%m-%d %H:%M:%S").to_string(),
            ));
        }
        let prefix = &first[..19].replace('T', " ");
        if let Ok(ndt) = NaiveDateTime::parse_from_str(prefix, "%Y-%m-%d %H:%M:%S") {
            return Some((ndt.and_utc().timestamp(), prefix.clone()));
        }
    }

    // Classic syslog format: "Dec 23 01:14:22 ..."
    let parts: Vec<&str> = line.split_whitespace().take(3).collect();
    if parts.len() == 3 {
        let month = match parts[0] {
            "Jan" => 1,
            "Feb" => 2,
            "Mar" => 3,
            "Apr" => 4,
            "May" => 5,
            "Jun" => 6,
            "Jul" => 7,
            "Aug" => 8,
            "Sep" => 9,
            "Oct" => 10,
            "Nov" => 11,
            "Dec" => 12,
            _ => return None,
        };
        let day: u32 = parts[1].parse().ok()?;
        let time = chrono::NaiveTime::parse_from_str(parts[2], "%H:%M:%S").ok()?;
        let now_dt = DateTime::from_timestamp(now_ts, 0)?;
        let mut year = now_dt.year();
        let mut date = NaiveDate::from_ymd_opt(year, month, day)?;
        let mut ts = NaiveDateTime::new(date, time).and_utc().timestamp();
        // Handle year rollover (e.g. Dec 31 seen on Jan 1)
        if ts > now_ts + SECONDS_24H {
            year -= 1;
            date = NaiveDate::from_ymd_opt(year, month, day)?;
            ts = NaiveDateTime::new(date, time).and_utc().timestamp();
        }
        let formatted = format!("{:04}-{:02}-{:02} {}", year, month, day, parts[2]);
        return Some((ts, formatted));
    }

    None
}

fn extract_kv_token<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let prefix = format!("{key}=");
    for tok in line.split_whitespace() {
        if let Some(val) = tok.strip_prefix(&prefix) {
            if !val.is_empty() {
                return Some(val);
            }
        }
    }
    None
}

#[derive(Default)]
struct UfwLogData {
    blocked_24h: u64,
    blocked_sample: u64,
    top_ports: Vec<PortCount>,
    top_ips: Vec<IpCount>,
    recent_blocks: Vec<FirewallBlockEvent>,
}

fn parse_ufw_log_content(content: &str, now_ts: i64) -> UfwLogData {
    let mut port_counts: HashMap<String, u64> = HashMap::new();
    let mut ip_counts: HashMap<String, u64> = HashMap::new();
    let mut recent = Vec::new();
    let mut blocked_24h = 0u64;
    let mut blocked_sample = 0u64;
    let min_ts = now_ts - SECONDS_24H;
    let max_ts = now_ts + 2 * 3600;

    for line in content.lines() {
        if !line.contains("[UFW BLOCK]") && !line.contains("[UFW LIMIT BLOCK]") {
            continue;
        }
        blocked_sample = blocked_sample.saturating_add(1);

        let ts_info = parse_syslog_ts(line, now_ts);
        let ts_display = if let Some((ts, ref formatted)) = ts_info {
            if ts >= min_ts && ts <= max_ts {
                blocked_24h = blocked_24h.saturating_add(1);
            }
            formatted.clone()
        } else {
            String::new()
        };

        let src_ip = extract_kv_token(line, "SRC").unwrap_or("?").to_string();
        let proto = extract_kv_token(line, "PROTO").unwrap_or("?").to_uppercase();
        let dst_port = extract_kv_token(line, "DPT").unwrap_or("*").to_string();

        let port_key = if dst_port == "*" {
            proto.clone()
        } else {
            format!("{dst_port}/{proto}")
        };
        *port_counts.entry(port_key).or_insert(0) += 1;
        if src_ip != "?" {
            *ip_counts.entry(src_ip.clone()).or_insert(0) += 1;
        }

        recent.push(FirewallBlockEvent {
            ts: ts_display,
            src_ip,
            proto,
            dst_port,
        });
    }

    let mut top_ports: Vec<PortCount> = port_counts
        .into_iter()
        .map(|(port, count)| PortCount { port, count })
        .collect();
    top_ports.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.port.cmp(&b.port)));
    top_ports.truncate(6);

    let mut top_ips: Vec<IpCount> = ip_counts
        .into_iter()
        .map(|(ip, count)| IpCount { ip, count })
        .collect();
    top_ips.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.ip.cmp(&b.ip)));
    top_ips.truncate(6);

    recent.reverse();
    recent.truncate(10);

    UfwLogData {
        blocked_24h,
        blocked_sample,
        top_ports,
        top_ips,
        recent_blocks: recent,
    }
}

fn normalize_ufw_policy(raw: &str, fallback: &str) -> String {
    let cleaned = raw.trim().trim_matches('"').trim_matches('\'').to_ascii_uppercase();
    match cleaned.as_str() {
        "DROP" | "DENY" => "DENY".to_string(),
        "REJECT" => "REJECT".to_string(),
        "ACCEPT" | "ALLOW" => "ALLOW".to_string(),
        _ => fallback.to_string(),
    }
}

fn parse_ufw_default_policies(content: &str) -> FirewallDefaultPolicies {
    let mut policies = FirewallDefaultPolicies::default();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let no_comment = trimmed.split('#').next().unwrap_or(trimmed).trim();
        if let Some(val) = no_comment.strip_prefix("DEFAULT_INPUT_POLICY=") {
            policies.incoming = normalize_ufw_policy(val, &policies.incoming);
        } else if let Some(val) = no_comment.strip_prefix("DEFAULT_OUTPUT_POLICY=") {
            policies.outgoing = normalize_ufw_policy(val, &policies.outgoing);
        } else if let Some(val) = no_comment.strip_prefix("DEFAULT_FORWARD_POLICY=") {
            policies.routed = normalize_ufw_policy(val, &policies.routed);
        }
    }
    policies
}

fn collect_firewall(base_root: &Path, now_ts: i64) -> FirewallStats {
    let ufw_conf_path = base_root.join("etc/ufw/ufw.conf");
    let mut ufw_conf_found = false;
    let mut enabled = false;
    let mut log_level: Option<String> = None;

    if let Ok(conf) = fs::read_to_string(&ufw_conf_path) {
        ufw_conf_found = true;
        for line in conf.lines() {
            let trimmed = line.trim();
            if let Some(val) = trimmed.strip_prefix("ENABLED=") {
                enabled = val.trim().eq_ignore_ascii_case("yes");
            } else if let Some(val) = trimmed.strip_prefix("LOGLEVEL=") {
                let lv = val.trim();
                if !lv.is_empty() {
                    log_level = Some(lv.to_string());
                }
            }
        }
    }

    let default_policies = fs::read_to_string(base_root.join("etc/default/ufw"))
        .map(|c| parse_ufw_default_policies(&c))
        .unwrap_or_default();

    let v4_rules = fs::read_to_string(base_root.join("etc/ufw/user.rules"))
        .map(|c| parse_ufw_rules_content(&c, false))
        .unwrap_or_default();
    let v6_rules = fs::read_to_string(base_root.join("etc/ufw/user6.rules"))
        .map(|c| parse_ufw_rules_content(&c, true))
        .unwrap_or_default();
    let mut rules = merge_ufw_rules(v4_rules, v6_rules);
    rules.sort_by_key(|r| match r.action.as_str() {
        "DENY" | "REJECT" => 0u8,
        "LIMIT" => 1u8,
        _ => 2u8,
    });
    let rules_count = rules.len();
    rules.truncate(50);

    let mut logs_available = false;
    let mut log_data = UfwLogData::default();
    for rel in ["var/log/ufw.log", "var/log/kern.log", "var/log/syslog"] {
        let candidate = base_root.join(rel);
        if candidate.is_file() {
            if let Some(content) = read_file_tail(&candidate, TAIL_MAX_BYTES) {
                logs_available = true;
                log_data = parse_ufw_log_content(&content, now_ts);
                break;
            }
        }
    }

    let available = ufw_conf_found || rules_count > 0 || log_data.blocked_sample > 0;
    if !available {
        return FirewallStats::default();
    }

    FirewallStats {
        available,
        enabled,
        log_level,
        default_policies,
        rules_count,
        rules,
        logs_available,
        blocked_24h: log_data.blocked_24h,
        blocked_sample: log_data.blocked_sample,
        top_ports: log_data.top_ports,
        top_ips: log_data.top_ips,
        recent_blocks: log_data.recent_blocks,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_fail2ban_log_events() {
        let now = NaiveDateTime::parse_from_str("2026-12-23 12:00:00", "%Y-%m-%d %H:%M:%S")
            .unwrap()
            .and_utc()
            .timestamp();
        let sample = "\
2026-12-23 10:00:01,123 fail2ban.filter [123]: INFO    [sshd] Found 192.0.2.10 - 2026-12-23 10:00:01
2026-12-23 10:00:02,456 fail2ban.filter [123]: INFO    [sshd] Found 192.0.2.10 - 2026-12-23 10:00:02
2026-12-23 10:00:03,789 fail2ban.actions [123]: NOTICE  [sshd] Ban 192.0.2.10
2026-12-23 10:05:00,000 fail2ban.actions [123]: NOTICE  [sshd] Restore Ban 198.51.100.7
2026-12-23 10:15:00,000 fail2ban.actions [123]: NOTICE  [sshd] Unban 192.0.2.10
2026-12-20 08:00:00,000 fail2ban.actions [123]: NOTICE  [nginx] Ban 203.0.113.5
";
        let data = parse_fail2ban_log(sample, now);
        assert_eq!(data.failed_24h, 2);
        assert_eq!(data.bans_24h, 1);
        assert!(data.active_pairs.contains(&("sshd".to_string(), "198.51.100.7".to_string())));
        assert!(!data.active_pairs.contains(&("sshd".to_string(), "192.0.2.10".to_string())));
        assert!(data.seen_jails.contains("sshd"));
        assert!(data.seen_jails.contains("nginx"));
    }

    #[test]
    fn reads_fail2ban_sqlite_schema() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE jails (name TEXT, enabled INTEGER);
             CREATE TABLE bips (ip TEXT, jail TEXT, timeofban INTEGER, bantime INTEGER, bancount INTEGER);
             INSERT INTO jails VALUES ('sshd', 1);
             INSERT INTO bips VALUES ('192.0.2.1', 'sshd', 1000, 600, 3);
             INSERT INTO bips VALUES ('198.51.100.2', 'sshd', 950, -1, 1);",
        )
        .unwrap();

        let data = parse_fail2ban_sqlite(&conn, 1200);
        assert_eq!(data.jails, vec!["sshd".to_string()]);
        assert_eq!(data.currently_banned, 2);
        assert_eq!(data.bans_24h, 2);
        assert_eq!(data.total_banned, 4);
        assert_eq!(data.recent_bans.len(), 2);
        assert_eq!(data.recent_bans[0].1.ip, "192.0.2.1");
    }

    #[test]
    fn parses_ufw_rules_and_decodes_hex_comments() {
        let v4 = "### tuple ### allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 in comment=535348\n\
                  ### tuple ### allow tcp 443 0.0.0.0/0 any 0.0.0.0/0 in comment=4854545053\n";
        let v6 = "### tuple ### allow tcp 22 ::/0 any ::/0 in comment=535348\n";
        let merged = merge_ufw_rules(
            parse_ufw_rules_content(v4, false),
            parse_ufw_rules_content(v6, true),
        );
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].port, "22");
        assert_eq!(merged[0].comment.as_deref(), Some("SSH"));
        assert!(merged[0].ipv4 && merged[0].ipv6);
        assert_eq!(merged[1].port, "443");
        assert_eq!(merged[1].comment.as_deref(), Some("HTTPS"));
        assert!(merged[1].ipv4 && !merged[1].ipv6);
    }

    #[test]
    fn parses_ufw_block_log_lines() {
        let now = NaiveDateTime::parse_from_str("2026-12-23 12:00:00", "%Y-%m-%d %H:%M:%S")
            .unwrap()
            .and_utc()
            .timestamp();
        let sample = "\
2026-12-23T11:10:00.123456+00:00 vps kernel: [123.45] [UFW BLOCK] IN=eth0 OUT= SRC=192.0.2.44 DST=10.0.0.1 PROTO=TCP SPT=55555 DPT=22 WINDOW=65535
Dec 23 11:20:00 vps kernel: [124.56] [UFW BLOCK] IN=eth0 OUT= SRC=192.0.2.44 DST=10.0.0.1 PROTO=TCP SPT=55556 DPT=22 WINDOW=65535
Dec 23 11:25:00 vps kernel: [125.67] [UFW LIMIT BLOCK] IN=eth0 OUT= SRC=198.51.100.9 DST=10.0.0.1 PROTO=UDP SPT=1234 DPT=53
";
        let data = parse_ufw_log_content(sample, now);
        assert_eq!(data.blocked_sample, 3);
        assert_eq!(data.blocked_24h, 3);
        assert_eq!(data.top_ports[0], PortCount { port: "22/TCP".to_string(), count: 2 });
        assert_eq!(data.top_ips[0], IpCount { ip: "192.0.2.44".to_string(), count: 2 });
        assert_eq!(data.recent_blocks.len(), 3);
        assert_eq!(data.recent_blocks[0].dst_port, "53");
    }

    #[test]
    fn parses_ufw_default_policies_from_etc_default_ufw() {
        let sample = "\
# /etc/default/ufw
DEFAULT_INPUT_POLICY=\"DROP\"
DEFAULT_OUTPUT_POLICY=\"ACCEPT\" # allow outbound
DEFAULT_FORWARD_POLICY=\"REJECT\"
";
        let policies = parse_ufw_default_policies(sample);
        assert_eq!(policies.incoming, "DENY");
        assert_eq!(policies.outgoing, "ALLOW");
        assert_eq!(policies.routed, "REJECT");

        // Missing keys fall back to standard UFW defaults
        let defaults = parse_ufw_default_policies("# empty file\n");
        assert_eq!(defaults.incoming, "DENY");
        assert_eq!(defaults.outgoing, "ALLOW");
        assert_eq!(defaults.routed, "DENY");
    }

    #[test]
    fn parses_ufw_deny_reject_limit_and_source_rules() {
        let sample = "\
### tuple ### deny any any 0.0.0.0/0 any 203.0.113.50 in comment=426c6f636b204950
### tuple ### reject tcp 25 0.0.0.0/0 any 0.0.0.0/0 out
### tuple ### limit tcp 22 0.0.0.0/0 any 0.0.0.0/0 in
### tuple ### allow tcp 443 0.0.0.0/0 any 0.0.0.0/0 in
";
        let rules = parse_ufw_rules_content(sample, false);
        assert_eq!(rules.len(), 4);
        assert_eq!(rules[0].action, "DENY");
        assert_eq!(rules[0].port, "*");
        assert_eq!(rules[0].source, "203.0.113.50");
        assert_eq!(rules[0].comment.as_deref(), Some("Block IP"));
        assert_eq!(rules[1].action, "REJECT");
        assert_eq!(rules[1].port, "25");
        assert_eq!(rules[1].direction, "out");
        assert_eq!(rules[2].action, "LIMIT");
        assert_eq!(rules[2].port, "22");
        assert_eq!(rules[3].action, "ALLOW");
    }
}
