use crate::security::{invalidate_security_cache, FirewallDefaultPolicies};
use crate::settings;
use crate::state::AppState;
use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use bollard::container::{
    Config as ContainerConfig, CreateContainerOptions, LogsOptions, RemoveContainerOptions,
    WaitContainerOptions,
};
use bollard::models::HostConfig;
use futures_util::StreamExt;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::net::IpAddr;
use std::path::Path as FsPath;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

const DEFAULT_FALLBACK_IMAGE: &str = "ghcr.io/abobier/stackydeck:latest";
const HOST_CMD_TIMEOUT_SECS: u64 = 20;
const PROXY_FILTER_PATH: &str = "/etc/fail2ban/filter.d/stackydeck-proxy.conf";
const PROXY_JAIL_PATH: &str = "/etc/fail2ban/jail.d/stackydeck-proxy.local";

const PROXY_FILTER_CONTENT: &str = "\
[Definition]
# Match HTTP & WebDAV auth failures (401, 403) logged by stackydeck-nginx
failregex = ^<HOST> - [^[]*\\[[^\\]]+\\] \"(?:GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH|PROPFIND|PROPPATCH|MKCOL|COPY|MOVE|LOCK|UNLOCK) [^\"]*\" (?:401|403) \\d+
ignoreregex =
";

fn security_op_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn jail_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9_-]{1,64}$").unwrap())
}

fn duration_pos_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[0-9]+[smhdw]?$").unwrap())
}

fn ufw_comment_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9 _.:/@()-]{1,64}$").unwrap())
}

fn numbered_rule_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\[\s*(\d+)\]\s+(.+)$").unwrap())
}

// ============================================================================
// Pure-Rust Base64 Encoder (for safe atomic file writes via nsenter)
// ============================================================================

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

// ============================================================================
// Strict Input Validators (reused by settings.rs)
// ============================================================================

pub fn validate_jail_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if !jail_name_re().is_match(name) {
        return Err("Invalid Fail2ban jail name (letters, digits, '_' and '-' only, max 64).".to_string());
    }
    Ok(name.to_string())
}

pub fn validate_ip(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    trimmed
        .parse::<IpAddr>()
        .map(|ip| ip.to_string())
        .map_err(|_| format!("Invalid IP address: '{trimmed}'."))
}

pub fn validate_ip_or_cidr(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty IP or CIDR entry.".to_string());
    }
    if let Some((ip_part, prefix_part)) = trimmed.split_once('/') {
        if prefix_part.contains('/') || !prefix_part.bytes().all(|b| b.is_ascii_digit()) || prefix_part.is_empty() {
            return Err(format!("Invalid CIDR notation: '{trimmed}'."));
        }
        let ip = ip_part
            .parse::<IpAddr>()
            .map_err(|_| format!("Invalid IP address in CIDR: '{trimmed}'."))?;
        let prefix: u8 = prefix_part
            .parse()
            .map_err(|_| format!("Invalid CIDR prefix: '{trimmed}'."))?;
        let max = if ip.is_ipv4() { 32 } else { 128 };
        if prefix > max {
            return Err(format!("CIDR prefix /{prefix} exceeds maximum /{max} for {ip}."));
        }
        Ok(format!("{ip}/{prefix}"))
    } else {
        validate_ip(trimmed)
    }
}

pub fn normalize_ignoreip(raw: &str) -> Result<String, String> {
    let mut out = Vec::new();
    for tok in raw.split(|c: char| c.is_whitespace() || c == ',') {
        let t = tok.trim();
        if t.is_empty() {
            continue;
        }
        out.push(validate_ip_or_cidr(t)?);
    }
    if out.len() > 64 {
        return Err("Too many ignoreip entries (maximum 64).".to_string());
    }
    Ok(out.join(" "))
}

pub fn validate_duration(raw: &str, allow_negative_one: bool) -> Result<String, String> {
    let trimmed = raw.trim();
    if allow_negative_one && trimmed == "-1" {
        return Ok("-1".to_string());
    }
    if !duration_pos_re().is_match(trimmed) {
        return Err(format!(
            "Invalid duration '{trimmed}' (examples: 10m, 1h, 1d, 3600{}).",
            if allow_negative_one { ", -1" } else { "" }
        ));
    }
    let digits = trimmed.trim_end_matches(|c: char| matches!(c, 's' | 'm' | 'h' | 'd' | 'w'));
    let val: u64 = digits
        .parse()
        .map_err(|_| format!("Invalid numeric duration '{trimmed}'."))?;
    if val == 0 {
        return Err(format!(
            "Duration must be greater than 0{}.",
            if allow_negative_one { " (or -1 for permanent)" } else { "" }
        ));
    }
    Ok(trimmed.to_string())
}

pub fn normalize_protected_ports(raw: &str) -> Result<String, String> {
    let mut ports = BTreeSet::new();
    for tok in raw.split(|c: char| c.is_whitespace() || c == ',') {
        let t = tok.trim();
        if t.is_empty() {
            continue;
        }
        if !t.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("Invalid protected port '{t}' (expected 1-65535)."));
        }
        let port: u16 = t
            .parse()
            .map_err(|_| format!("Invalid protected port '{t}' (expected 1-65535)."))?;
        if port == 0 {
            return Err("Protected port cannot be 0.".to_string());
        }
        ports.insert(port);
    }
    if ports.len() > 32 {
        return Err("Too many protected ports (maximum 32).".to_string());
    }
    Ok(ports
        .into_iter()
        .map(|p| p.to_string())
        .collect::<Vec<_>>()
        .join(", "))
}

pub fn parse_protected_ports(csv: &str) -> Vec<u16> {
    let mut out = BTreeSet::new();
    for tok in csv.split(|c: char| c.is_whitespace() || c == ',') {
        if let Ok(p) = tok.trim().parse::<u16>() {
            if p > 0 {
                out.insert(p);
            }
        }
    }
    out.into_iter().collect()
}

pub fn validate_ufw_port(raw: &str, proto: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed == "any" || trimmed == "*" {
        return Ok(None);
    }
    if let Some((start_s, end_s)) = trimmed.split_once(':') {
        if end_s.contains(':')
            || start_s.is_empty()
            || end_s.is_empty()
            || !start_s.bytes().all(|b| b.is_ascii_digit())
            || !end_s.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(format!("Invalid port range '{trimmed}' (expected start:end)."));
        }
        let start: u16 = start_s
            .parse()
            .map_err(|_| format!("Invalid start port in range '{trimmed}'."))?;
        let end: u16 = end_s
            .parse()
            .map_err(|_| format!("Invalid end port in range '{trimmed}'."))?;
        if start == 0 || start >= end {
            return Err(format!(
                "Invalid port range '{trimmed}' (must satisfy 1 <= start < end <= 65535)."
            ));
        }
        if proto != "tcp" && proto != "udp" {
            return Err("Port ranges require protocol 'tcp' or 'udp'.".to_string());
        }
        return Ok(Some(format!("{start}:{end}")));
    }
    if !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("Invalid port '{trimmed}' (expected 1-65535 or start:end)."));
    }
    let port: u16 = trimmed
        .parse()
        .map_err(|_| format!("Invalid port '{trimmed}' (expected 1-65535)."))?;
    if port == 0 {
        return Err("Port must be between 1 and 65535.".to_string());
    }
    Ok(Some(port.to_string()))
}

pub fn validate_ufw_comment(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if !ufw_comment_re().is_match(trimmed) {
        return Err(
            "Invalid comment (allowed: letters, digits, spaces, and _ . : / @ ( ) -; max 64 chars)."
                .to_string(),
        );
    }
    Ok(Some(trimmed.to_string()))
}

fn normalize_ufw_action(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "allow" => Ok("allow"),
        "deny" => Ok("deny"),
        "reject" => Ok("reject"),
        "limit" => Ok("limit"),
        other => Err(format!("Invalid UFW action '{other}' (expected allow, deny, reject, or limit).")),
    }
}

fn normalize_ufw_default_policy(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "allow" => Ok("allow"),
        "deny" => Ok("deny"),
        "reject" => Ok("reject"),
        other => Err(format!("Invalid default policy '{other}' (expected allow, deny, or reject).")),
    }
}

fn normalize_ufw_log_level(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "off" => Ok("off"),
        "low" => Ok("low"),
        "medium" => Ok("medium"),
        "high" => Ok("high"),
        "full" => Ok("full"),
        other => Err(format!(
            "Invalid UFW log level '{other}' (expected off, low, medium, high, or full)."
        )),
    }
}

pub fn is_protected_ufw_rule(to_col: &str, protected: &[u16]) -> bool {
    if protected.is_empty() {
        return false;
    }
    let cleaned = to_col
        .trim()
        .replace("(v6)", "")
        .replace("(out)", "")
        .trim()
        .to_ascii_lowercase();
    let token = cleaned.split_whitespace().next().unwrap_or("");
    if token.is_empty() || token == "anywhere" {
        return false;
    }
    if token.contains("ssh") {
        return protected.contains(&22);
    }
    if token == "http" {
        return protected.contains(&80);
    }
    if token == "https" {
        return protected.contains(&443);
    }
    let port_part = token.split('/').next().unwrap_or(token);
    for item in port_part.split(',') {
        let item = item.trim();
        if let Some((a, b)) = item.split_once(':') {
            if let (Ok(start), Ok(end)) = (a.parse::<u16>(), b.parse::<u16>()) {
                if protected.iter().any(|p| *p >= start && *p <= end) {
                    return true;
                }
            }
        } else if let Ok(p) = item.parse::<u16>() {
            if protected.contains(&p) {
                return true;
            }
        }
    }
    false
}

// ============================================================================
// INI File Renderers
// ============================================================================

pub fn render_proxy_jail_ini(
    bantime: &str,
    findtime: &str,
    maxretry: u32,
    ignoreip: &str,
) -> String {
    let ignore_line = if ignoreip.trim().is_empty() {
        String::new()
    } else {
        format!("ignoreip  = {}\n", ignoreip.trim())
    };
    format!(
        "[stackydeck-proxy]\n\
enabled   = true\n\
port      = http,https\n\
filter    = stackydeck-proxy\n\
logpath   = /var/log/stackydeck-nginx/fail2ban-access.log\n\
backend   = auto\n\
maxretry  = {maxretry}\n\
findtime  = {findtime}\n\
bantime   = {bantime}\n\
banaction = iptables-multiport\n\
chain     = DOCKER-USER\n\
{ignore_line}"
    )
}

pub fn render_jail_override_ini(
    jail: &str,
    enabled: bool,
    maxretry: u32,
    findtime: &str,
    bantime: &str,
    ignoreip: &str,
) -> String {
    let ignore_line = if ignoreip.trim().is_empty() {
        String::new()
    } else {
        format!("ignoreip = {}\n", ignoreip.trim())
    };
    format!(
        "# Managed by StackyDeck\n\
[{jail}]\n\
enabled  = {enabled_str}\n\
maxretry = {maxretry}\n\
findtime = {findtime}\n\
bantime  = {bantime}\n\
{ignore_line}",
        enabled_str = if enabled { "true" } else { "false" }
    )
}

fn is_allowed_host_write_path(path: &str) -> bool {
    if path == PROXY_FILTER_PATH || path == PROXY_JAIL_PATH {
        return true;
    }
    if let Some(rest) = path.strip_prefix("/etc/fail2ban/jail.d/zz-stackydeck-") {
        if let Some(jail) = rest.strip_suffix(".local") {
            return jail_name_re().is_match(jail);
        }
    }
    false
}

// ============================================================================
// Response Types
// ============================================================================

#[derive(Debug, Clone, Serialize)]
pub struct SecurityDefaults {
    pub f2b_bantime: String,
    pub f2b_findtime: String,
    pub f2b_maxretry: u32,
    pub f2b_ignoreip: String,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Fail2banLiveJail {
    pub name: String,
    pub enabled: bool,
    pub currently_failed: u64,
    pub total_failed: u64,
    pub currently_banned: u64,
    pub total_banned: u64,
    pub banned_ips: Vec<String>,
    pub file_list: Vec<String>,
    pub maxretry: Option<u32>,
    pub findtime: Option<String>,
    pub bantime: Option<String>,
    pub ignoreip: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Fail2banLiveConfig {
    pub installed: bool,
    pub running: bool,
    pub jails: Vec<Fail2banLiveJail>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct UfwNumberedRule {
    pub num: u32,
    pub to: String,
    pub action: String,
    pub from: String,
    pub comment: Option<String>,
    pub ipv6: bool,
    pub is_protected: bool,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct UfwLiveConfig {
    pub installed: bool,
    pub enabled: bool,
    pub log_level: Option<String>,
    pub default_policies: FirewallDefaultPolicies,
    pub rules: Vec<UfwNumberedRule>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SecurityLiveConfig {
    pub host_exec_available: bool,
    pub management_enabled: bool,
    pub protected_ports: Vec<u16>,
    pub nginx_log_mounted: bool,
    pub proxy_jail_configured: bool,
    pub defaults: SecurityDefaults,
    pub fail2ban: Fail2banLiveConfig,
    pub firewall: UfwLiveConfig,
    pub error: Option<String>,
}

// ============================================================================
// Output Parsers (all unit-tested)
// ============================================================================

pub fn parse_ufw_status_verbose(output: &str) -> (bool, Option<String>, FirewallDefaultPolicies) {
    let mut enabled = false;
    let mut log_level = None;
    let mut policies = FirewallDefaultPolicies::default();

    for line in output.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("Status:") {
            enabled = rest.trim().eq_ignore_ascii_case("active");
        } else if let Some(rest) = t.strip_prefix("Logging:") {
            let val = rest.trim();
            if let Some((state_part, rest_part)) = val.split_once('(') {
                if state_part.trim().eq_ignore_ascii_case("off") {
                    log_level = Some("off".to_string());
                } else {
                    log_level = Some(rest_part.trim_end_matches(')').trim().to_ascii_lowercase());
                }
            } else if !val.is_empty() {
                log_level = Some(val.to_ascii_lowercase());
            }
        } else if let Some(rest) = t.strip_prefix("Default:") {
            for part in rest.split(',') {
                let p = part.trim().to_ascii_lowercase();
                if let Some((pol, dir)) = p.split_once(' ') {
                    let pol_norm = match pol.trim() {
                        "allow" => "ALLOW",
                        "reject" => "REJECT",
                        _ => "DENY",
                    };
                    let dir = dir.trim().trim_matches(|c| c == '(' || c == ')');
                    match dir {
                        "incoming" => policies.incoming = pol_norm.to_string(),
                        "outgoing" => policies.outgoing = pol_norm.to_string(),
                        "routed" => policies.routed = pol_norm.to_string(),
                        _ => {}
                    }
                }
            }
        }
    }

    (enabled, log_level, policies)
}

pub fn parse_ufw_status_numbered(output: &str, protected: &[u16]) -> Vec<UfwNumberedRule> {
    let mut rules = Vec::new();
    for line in output.lines() {
        let Some(caps) = numbered_rule_re().captures(line.trim()) else {
            continue;
        };
        let Ok(num) = caps[1].parse::<u32>() else {
            continue;
        };
        let rest = caps[2].trim();
        let (body, comment) = if let Some((b, c)) = rest.split_once('#') {
            let cm = c.trim();
            (
                b.trim(),
                if cm.is_empty() { None } else { Some(cm.to_string()) },
            )
        } else {
            (rest, None)
        };

        let ipv6 = body.contains("(v6)");
        let cols_re = {
            static RE: OnceLock<Regex> = OnceLock::new();
            RE.get_or_init(|| Regex::new(r"\s{2,}").unwrap())
        };
        let cols: Vec<&str> = cols_re
            .split(body)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if cols.len() < 3 {
            continue;
        }
        let to = cols[0].to_string();
        let action = cols[1].to_ascii_uppercase();
        let from = cols[2..].join(" ");
        let is_protected = is_protected_ufw_rule(&to, protected);
        rules.push(UfwNumberedRule {
            num,
            to,
            action,
            from,
            comment,
            ipv6,
            is_protected,
        });
    }
    rules
}

pub fn parse_fail2ban_jail_list(output: &str) -> Vec<String> {
    for line in output.lines() {
        if let Some((_, list)) = line.split_once("Jail list:") {
            let mut jails: Vec<String> = list
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect();
            jails.sort();
            return jails;
        }
    }
    Vec::new()
}

pub fn parse_fail2ban_ignoreip(output: &str) -> Vec<String> {
    let mut ips = Vec::new();
    for line in output.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("These IP") || t.starts_with("No IP") {
            continue;
        }
        let cleaned = t
            .trim_start_matches('`')
            .trim_start_matches('|')
            .trim_start_matches('-')
            .trim();
        if !cleaned.is_empty() {
            ips.push(cleaned.to_string());
        }
    }
    ips
}

fn format_seconds_duration(secs_str: &str) -> Option<String> {
    let s = secs_str.trim();
    if s == "-1" {
        return Some("-1".to_string());
    }
    let val: i64 = s.parse().ok()?;
    if val <= 0 {
        return None;
    }
    if val % 86400 == 0 {
        Some(format!("{}d", val / 86400))
    } else if val % 3600 == 0 {
        Some(format!("{}h", val / 3600))
    } else if val % 60 == 0 {
        Some(format!("{}m", val / 60))
    } else {
        Some(format!("{val}s"))
    }
}

pub fn parse_fail2ban_jail_status(
    name: &str,
    status_out: &str,
    maxretry: Option<u32>,
    findtime_raw: Option<&str>,
    bantime_raw: Option<&str>,
    ignoreip: Vec<String>,
) -> Fail2banLiveJail {
    let mut jail = Fail2banLiveJail {
        name: name.to_string(),
        enabled: true,
        maxretry,
        findtime: findtime_raw.and_then(format_seconds_duration),
        bantime: bantime_raw.and_then(format_seconds_duration),
        ignoreip,
        ..Default::default()
    };

    for line in status_out.lines() {
        if let Some((_, v)) = line.split_once("Currently failed:") {
            jail.currently_failed = v.trim().parse().unwrap_or(0);
        } else if let Some((_, v)) = line.split_once("Total failed:") {
            jail.total_failed = v.trim().parse().unwrap_or(0);
        } else if let Some((_, v)) = line.split_once("Currently banned:") {
            jail.currently_banned = v.trim().parse().unwrap_or(0);
        } else if let Some((_, v)) = line.split_once("Total banned:") {
            jail.total_banned = v.trim().parse().unwrap_or(0);
        } else if let Some((_, v)) = line.split_once("Banned IP list:") {
            jail.banned_ips = v
                .split_whitespace()
                .map(ToString::to_string)
                .collect();
        } else if let Some((_, v)) = line.split_once("File list:") {
            jail.file_list = v
                .split_whitespace()
                .map(ToString::to_string)
                .collect();
        }
    }
    jail
}

// ============================================================================
// Host Execution Helper (ephemeral nsenter container via bollard)
// ============================================================================

async fn resolve_helper_image(docker: &bollard::Docker) -> String {
    if let Ok(info) = docker.inspect_container("stackydeck", None).await {
        if let Some(img) = info.config.and_then(|c| c.image) {
            if !img.trim().is_empty() {
                return img;
            }
        }
    }
    if let Ok(host) = std::env::var("HOSTNAME") {
        let h = host.trim();
        if !h.is_empty() {
            if let Ok(info) = docker.inspect_container(h, None).await {
                if let Some(img) = info.config.and_then(|c| c.image) {
                    if !img.trim().is_empty() {
                        return img;
                    }
                }
            }
        }
    }
    DEFAULT_FALLBACK_IMAGE.to_string()
}

async fn run_host_cmd(state: &AppState, argv: Vec<String>) -> Result<(i64, String), String> {
    let Some(docker) = state.docker.as_ref() else {
        return Err("Docker daemon unavailable.".to_string());
    };
    let image = resolve_helper_image(docker).await;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let container_name = format!("stackydeck-sec-{nanos}");

    let entrypoint = vec![
        "nsenter".to_string(),
        "--target".to_string(),
        "1".to_string(),
        "--mount".to_string(),
        "--uts".to_string(),
        "--ipc".to_string(),
        "--net".to_string(),
        "--pid".to_string(),
        "--".to_string(),
    ];

    let cfg = ContainerConfig {
        image: Some(image),
        entrypoint: Some(entrypoint),
        cmd: Some(argv),
        env: Some(vec![
            "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".to_string(),
            "LC_ALL=C".to_string(),
            "LANG=C".to_string(),
        ]),
        host_config: Some(HostConfig {
            pid_mode: Some("host".to_string()),
            privileged: Some(true),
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
        .map_err(|e| format!("Failed to create host helper container: {e}"))?;

    let result: Result<(i64, String), String> = async {
        docker
            .start_container::<String>(&container_name, None)
            .await
            .map_err(|e| format!("Failed to start host helper container: {e}"))?;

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
        if tokio::time::timeout(Duration::from_secs(HOST_CMD_TIMEOUT_SECS), wait_fut)
            .await
            .is_err()
        {
            return Err("Host security command timed out.".to_string());
        }

        let mut output = String::new();
        let mut logs_stream = docker.logs(
            &container_name,
            Some(LogsOptions::<String> {
                follow: false,
                stdout: true,
                stderr: true,
                ..Default::default()
            }),
        );
        while let Some(chunk) = logs_stream.next().await {
            if let Ok(log) = chunk {
                output.push_str(&log.to_string());
            }
        }
        Ok((exit_code, output))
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

async fn write_host_file(state: &AppState, path: &str, content: &str) -> Result<(), String> {
    if !is_allowed_host_write_path(path) {
        return Err(format!("Refusing to write to disallowed host path: {path}"));
    }
    let encoded = base64_encode(content.as_bytes());
    let script = format!(
        "set -e; dir=$(dirname '{path}'); mkdir -p \"$dir\"; tmp=$(mktemp \"$dir/.stackydeck.XXXXXX\"); printf '%s' '{encoded}' | base64 -d > \"$tmp\"; chmod 0644 \"$tmp\"; mv -f \"$tmp\" '{path}'"
    );
    let (code, out) = run_host_cmd(state, vec!["/bin/sh".into(), "-c".into(), script]).await?;
    if code != 0 {
        return Err(format!("Failed to write {path}: {}", out.trim()));
    }
    Ok(())
}

fn ensure_management_enabled(state: &AppState) -> Option<Response> {
    if !settings::effective_security_management_enabled(state) {
        return Some(
            (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "error": "Security management is disabled (read-only mode). Enable it in Settings → Security."
                })),
            )
                .into_response(),
        );
    }
    None
}

fn api_error(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": msg.into() }))).into_response()
}

// ============================================================================
// Inspection Script (fixed read-only command)
// ============================================================================

const INSPECT_SCRIPT: &str = r#"
echo "===UFW_INSTALLED==="
command -v ufw >/dev/null 2>&1 && echo "yes" || echo "no"
echo "===UFW_VERBOSE==="
ufw status verbose 2>&1 || true
echo "===UFW_NUMBERED==="
ufw status numbered 2>&1 || true
echo "===F2B_INSTALLED==="
command -v fail2ban-client >/dev/null 2>&1 && echo "yes" || echo "no"
echo "===F2B_PROXY_JAIL==="
[ -f /etc/fail2ban/jail.d/stackydeck-proxy.local ] && echo "yes" || echo "no"
echo "===F2B_STATUS==="
F2B_STAT=$(fail2ban-client status 2>&1)
F2B_RC=$?
echo "RC=$F2B_RC"
echo "$F2B_STAT"
if [ "$F2B_RC" -eq 0 ]; then
  JAILS=$(echo "$F2B_STAT" | sed -n 's/.*Jail list:[[:space:]]*//p' | tr ',' '\n' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' | grep -E '^[A-Za-z0-9_-]+$' || true)
  for j in $JAILS; do
    echo "===JAIL_BEGIN:$j==="
    echo "---STATUS---"
    fail2ban-client status "$j" 2>&1 || true
    echo "---MAXRETRY---"
    fail2ban-client get "$j" maxretry 2>/dev/null || true
    echo "---FINDTIME---"
    fail2ban-client get "$j" findtime 2>/dev/null || true
    echo "---BANTIME---"
    fail2ban-client get "$j" bantime 2>/dev/null || true
    echo "---IGNOREIP---"
    fail2ban-client get "$j" ignoreip 2>/dev/null || true
    echo "===JAIL_END:$j==="
  done
fi
"#;

fn extract_section<'a>(text: &'a str, marker: &str, next_markers: &[&str]) -> &'a str {
    let Some(start_idx) = text.find(marker) else {
        return "";
    };
    let rest = &text[start_idx + marker.len()..];
    let rest = rest.strip_prefix('\n').unwrap_or(rest);
    let mut end = rest.len();
    for m in next_markers {
        if let Some(i) = rest.find(m) {
            if i < end {
                end = i;
            }
        }
    }
    rest[..end].trim()
}

fn parse_inspect_output(raw: &str, protected: &[u16]) -> (bool, Fail2banLiveConfig, UfwLiveConfig) {
    let ufw_installed = extract_section(raw, "===UFW_INSTALLED===", &["===UFW_VERBOSE==="])
        .trim()
        .eq_ignore_ascii_case("yes");
    let ufw_verbose = extract_section(raw, "===UFW_VERBOSE===", &["===UFW_NUMBERED==="]);
    let ufw_numbered = extract_section(raw, "===UFW_NUMBERED===", &["===F2B_INSTALLED==="]);

    let (ufw_enabled, ufw_log_level, ufw_defaults) = parse_ufw_status_verbose(ufw_verbose);
    let ufw_rules = parse_ufw_status_numbered(ufw_numbered, protected);
    let firewall = UfwLiveConfig {
        installed: ufw_installed,
        enabled: ufw_enabled,
        log_level: ufw_log_level,
        default_policies: ufw_defaults,
        rules: ufw_rules,
    };

    let f2b_installed = extract_section(raw, "===F2B_INSTALLED===", &["===F2B_PROXY_JAIL==="])
        .trim()
        .eq_ignore_ascii_case("yes");
    let proxy_jail_configured =
        extract_section(raw, "===F2B_PROXY_JAIL===", &["===F2B_STATUS==="])
            .trim()
            .eq_ignore_ascii_case("yes");
    let f2b_status = extract_section(raw, "===F2B_STATUS===", &["===JAIL_BEGIN:"]);
    let f2b_running = f2b_status.lines().any(|l| l.trim() == "RC=0");

    let mut jails = Vec::new();
    let mut cursor = raw;
    while let Some(b) = cursor.find("===JAIL_BEGIN:") {
        let after = &cursor[b + "===JAIL_BEGIN:".len()..];
        let Some(end_hdr) = after.find("===") else {
            break;
        };
        let jail_name = after[..end_hdr].trim();
        let body_start = &after[end_hdr + 3..];
        let end_marker = format!("===JAIL_END:{jail_name}===");
        let Some(end_pos) = body_start.find(&end_marker) else {
            break;
        };
        let body = &body_start[..end_pos];
        let st = extract_section(body, "---STATUS---", &["---MAXRETRY---"]);
        let mr_s = extract_section(body, "---MAXRETRY---", &["---FINDTIME---"]);
        let ft_s = extract_section(body, "---FINDTIME---", &["---BANTIME---"]);
        let bt_s = extract_section(body, "---BANTIME---", &["---IGNOREIP---"]);
        let ig_s = extract_section(body, "---IGNOREIP---", &[]);

        let maxretry = mr_s
            .lines()
            .find_map(|l| l.trim().parse::<u32>().ok());
        let findtime_raw = ft_s.lines().map(str::trim).find(|l| !l.is_empty());
        let bantime_raw = bt_s.lines().map(str::trim).find(|l| !l.is_empty());
        let ignoreip = parse_fail2ban_ignoreip(ig_s);

        jails.push(parse_fail2ban_jail_status(
            jail_name,
            st,
            maxretry,
            findtime_raw,
            bantime_raw,
            ignoreip,
        ));
        cursor = &body_start[end_pos + end_marker.len()..];
    }

    let fail2ban = Fail2banLiveConfig {
        installed: f2b_installed,
        running: f2b_running,
        jails,
    };

    (proxy_jail_configured, fail2ban, firewall)
}

// ============================================================================
// Admin API Handlers
// ============================================================================

pub async fn get_security_config(State(state): State<AppState>) -> Response {
    let management_enabled = settings::effective_security_management_enabled(&state);
    let protected_ports =
        parse_protected_ports(&settings::effective_security_protected_ports(&state));
    let nginx_log_mounted = FsPath::new("/host/var/log/stackydeck-nginx").is_dir();
    let defaults = SecurityDefaults {
        f2b_bantime: settings::effective_security_f2b_bantime(&state),
        f2b_findtime: settings::effective_security_f2b_findtime(&state),
        f2b_maxretry: settings::effective_security_f2b_maxretry(&state),
        f2b_ignoreip: settings::effective_security_f2b_ignoreip(&state),
    };

    if state.docker.is_none() {
        return Json(SecurityLiveConfig {
            host_exec_available: false,
            management_enabled,
            protected_ports,
            nginx_log_mounted,
            proxy_jail_configured: false,
            defaults,
            fail2ban: Fail2banLiveConfig::default(),
            firewall: UfwLiveConfig::default(),
            error: Some("Docker daemon unavailable (host inspection skipped).".to_string()),
        })
        .into_response();
    }

    match run_host_cmd(
        &state,
        vec!["/bin/sh".into(), "-c".into(), INSPECT_SCRIPT.into()],
    )
    .await
    {
        Ok((_code, output)) => {
            let (proxy_jail_configured, fail2ban, firewall) =
                parse_inspect_output(&output, &protected_ports);
            Json(SecurityLiveConfig {
                host_exec_available: true,
                management_enabled,
                protected_ports,
                nginx_log_mounted,
                proxy_jail_configured,
                defaults,
                fail2ban,
                firewall,
                error: None,
            })
            .into_response()
        }
        Err(err) => Json(SecurityLiveConfig {
            host_exec_available: false,
            management_enabled,
            protected_ports,
            nginx_log_mounted,
            proxy_jail_configured: false,
            defaults,
            fail2ban: Fail2banLiveConfig::default(),
            firewall: UfwLiveConfig::default(),
            error: Some(err),
        })
        .into_response(),
    }
}

#[derive(Deserialize)]
pub struct Fail2banIpPayload {
    pub jail: String,
    pub ip: String,
}

pub async fn fail2ban_ban(
    State(state): State<AppState>,
    Json(payload): Json<Fail2banIpPayload>,
) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    let jail = match validate_jail_name(&payload.jail) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let ip = match validate_ip(&payload.ip) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };

    let _guard = security_op_lock().lock().await;
    match run_host_cmd(
        &state,
        vec!["fail2ban-client".into(), "set".into(), jail.clone(), "banip".into(), ip.clone()],
    )
    .await
    {
        Ok((0, out)) => {
            invalidate_security_cache();
            Json(serde_json::json!({ "ok": true, "jail": jail, "ip": ip, "output": out.trim() }))
                .into_response()
        }
        Ok((_, out)) => api_error(StatusCode::BAD_REQUEST, out.trim()),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

pub async fn fail2ban_unban(
    State(state): State<AppState>,
    Json(payload): Json<Fail2banIpPayload>,
) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    let jail = match validate_jail_name(&payload.jail) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let ip = match validate_ip(&payload.ip) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };

    let _guard = security_op_lock().lock().await;
    match run_host_cmd(
        &state,
        vec!["fail2ban-client".into(), "set".into(), jail.clone(), "unbanip".into(), ip.clone()],
    )
    .await
    {
        Ok((0, out)) => {
            invalidate_security_cache();
            Json(serde_json::json!({ "ok": true, "jail": jail, "ip": ip, "output": out.trim() }))
                .into_response()
        }
        Ok((_, out)) => api_error(StatusCode::BAD_REQUEST, out.trim()),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

#[derive(Deserialize)]
pub struct BulkUnbanPayload {
    pub items: Vec<Fail2banIpPayload>,
}

pub async fn fail2ban_unban_bulk(
    State(state): State<AppState>,
    Json(payload): Json<BulkUnbanPayload>,
) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    if payload.items.is_empty() {
        return api_error(StatusCode::BAD_REQUEST, "Select at least one banned IP.");
    }
    if payload.items.len() > 200 {
        return api_error(StatusCode::BAD_REQUEST, "Too many items selected (max 200).");
    }

    let mut seen = BTreeSet::new();
    let mut pairs = Vec::new();
    for item in &payload.items {
        let jail = match validate_jail_name(&item.jail) {
            Ok(v) => v,
            Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
        };
        let ip = match validate_ip(&item.ip) {
            Ok(v) => v,
            Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
        };
        if seen.insert((jail.clone(), ip.clone())) {
            pairs.push((jail, ip));
        }
    }

    let _guard = security_op_lock().lock().await;
    let mut unbanned = 0usize;
    let mut errors = Vec::new();
    for (jail, ip) in pairs {
        match run_host_cmd(
            &state,
            vec![
                "fail2ban-client".into(),
                "set".into(),
                jail.clone(),
                "unbanip".into(),
                ip.clone(),
            ],
        )
        .await
        {
            Ok((0, _)) => unbanned += 1,
            Ok((_, out)) => errors.push(format!("{ip} ({jail}): {}", out.trim())),
            Err(e) => errors.push(format!("{ip} ({jail}): {e}")),
        }
    }
    invalidate_security_cache();

    Json(serde_json::json!({
        "ok": errors.is_empty(),
        "unbanned": unbanned,
        "errors": errors,
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct UpdateJailPayload {
    pub enabled: Option<bool>,
    pub maxretry: u32,
    pub findtime: String,
    pub bantime: String,
    #[serde(default)]
    pub ignoreip: String,
}

pub async fn fail2ban_update_jail(
    State(state): State<AppState>,
    Path(raw_jail): Path<String>,
    Json(payload): Json<UpdateJailPayload>,
) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    let jail = match validate_jail_name(&raw_jail) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    if !(1..=1000).contains(&payload.maxretry) {
        return api_error(StatusCode::BAD_REQUEST, "maxretry must be between 1 and 1000.");
    }
    let findtime = match validate_duration(&payload.findtime, false) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let bantime = match validate_duration(&payload.bantime, true) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let ignoreip = match normalize_ignoreip(&payload.ignoreip) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let enabled = payload.enabled.unwrap_or(true);

    let ini = if jail == "stackydeck-proxy" && enabled {
        render_proxy_jail_ini(&bantime, &findtime, payload.maxretry, &ignoreip)
    } else {
        render_jail_override_ini(&jail, enabled, payload.maxretry, &findtime, &bantime, &ignoreip)
    };
    let target_path = if jail == "stackydeck-proxy" {
        PROXY_JAIL_PATH.to_string()
    } else {
        format!("/etc/fail2ban/jail.d/zz-stackydeck-{jail}.local")
    };

    let _guard = security_op_lock().lock().await;
    if let Err(e) = write_host_file(&state, &target_path, &ini).await {
        return api_error(StatusCode::BAD_GATEWAY, e);
    }

    match run_host_cmd(&state, vec!["fail2ban-client".into(), "reload".into()]).await {
        Ok((0, out)) => {
            invalidate_security_cache();
            Json(serde_json::json!({ "ok": true, "jail": jail, "output": out.trim() }))
                .into_response()
        }
        Ok((_, out)) => api_error(StatusCode::BAD_REQUEST, out.trim()),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

pub async fn fail2ban_reload(State(state): State<AppState>) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    let _guard = security_op_lock().lock().await;
    match run_host_cmd(&state, vec!["fail2ban-client".into(), "reload".into()]).await {
        Ok((0, out)) => {
            invalidate_security_cache();
            Json(serde_json::json!({ "ok": true, "output": out.trim() })).into_response()
        }
        Ok((_, out)) => api_error(StatusCode::BAD_REQUEST, out.trim()),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

pub async fn fail2ban_setup_proxy_jail(State(state): State<AppState>) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    let bantime = settings::effective_security_f2b_bantime(&state);
    let findtime = settings::effective_security_f2b_findtime(&state);
    let maxretry = settings::effective_security_f2b_maxretry(&state);
    let ignoreip = settings::effective_security_f2b_ignoreip(&state);
    let jail_ini = render_proxy_jail_ini(&bantime, &findtime, maxretry, &ignoreip);

    let _guard = security_op_lock().lock().await;
    let prep = "mkdir -p /var/log/stackydeck-nginx && chmod 755 /var/log/stackydeck-nginx && touch /var/log/stackydeck-nginx/fail2ban-access.log && chmod 644 /var/log/stackydeck-nginx/fail2ban-access.log";
    if let Err(e) = run_host_cmd(&state, vec!["/bin/sh".into(), "-c".into(), prep.into()]).await {
        return api_error(StatusCode::BAD_GATEWAY, e);
    }
    if let Err(e) = write_host_file(&state, PROXY_FILTER_PATH, PROXY_FILTER_CONTENT).await {
        return api_error(StatusCode::BAD_GATEWAY, e);
    }
    if let Err(e) = write_host_file(&state, PROXY_JAIL_PATH, &jail_ini).await {
        return api_error(StatusCode::BAD_GATEWAY, e);
    }
    match run_host_cmd(&state, vec!["fail2ban-client".into(), "reload".into()]).await {
        Ok((0, out)) => {
            invalidate_security_cache();
            Json(serde_json::json!({ "ok": true, "output": out.trim() })).into_response()
        }
        Ok((_, out)) => api_error(StatusCode::BAD_REQUEST, out.trim()),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

#[derive(Deserialize)]
pub struct FirewallTogglePayload {
    pub enabled: bool,
}

pub async fn firewall_toggle(
    State(state): State<AppState>,
    Json(payload): Json<FirewallTogglePayload>,
) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    let _guard = security_op_lock().lock().await;
    let argv = if payload.enabled {
        vec!["ufw".into(), "--force".into(), "enable".into()]
    } else {
        vec!["ufw".into(), "disable".into()]
    };
    match run_host_cmd(&state, argv).await {
        Ok((0, out)) => {
            invalidate_security_cache();
            Json(serde_json::json!({ "ok": true, "enabled": payload.enabled, "output": out.trim() }))
                .into_response()
        }
        Ok((_, out)) => api_error(StatusCode::BAD_REQUEST, out.trim()),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

#[derive(Deserialize)]
pub struct FirewallDefaultsPayload {
    pub incoming: String,
    pub outgoing: String,
    pub routed: String,
    pub log_level: Option<String>,
}

pub async fn firewall_update_defaults(
    State(state): State<AppState>,
    Json(payload): Json<FirewallDefaultsPayload>,
) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    let incoming = match normalize_ufw_default_policy(&payload.incoming) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let outgoing = match normalize_ufw_default_policy(&payload.outgoing) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let routed = match normalize_ufw_default_policy(&payload.routed) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let log_level = match payload.log_level.as_deref() {
        Some(raw) if !raw.trim().is_empty() => match normalize_ufw_log_level(raw) {
            Ok(v) => Some(v),
            Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
        },
        _ => None,
    };

    let _guard = security_op_lock().lock().await;
    let mut outputs = Vec::new();
    for (dir, pol) in [
        ("incoming", incoming),
        ("outgoing", outgoing),
        ("routed", routed),
    ] {
        match run_host_cmd(&state, vec!["ufw".into(), "default".into(), pol.into(), dir.into()]).await {
            Ok((0, out)) => outputs.push(out.trim().to_string()),
            Ok((_, out)) => return api_error(StatusCode::BAD_REQUEST, out.trim()),
            Err(e) => return api_error(StatusCode::BAD_GATEWAY, e),
        }
    }
    if let Some(lv) = log_level {
        match run_host_cmd(&state, vec!["ufw".into(), "logging".into(), lv.into()]).await {
            Ok((0, out)) => outputs.push(out.trim().to_string()),
            Ok((_, out)) => return api_error(StatusCode::BAD_REQUEST, out.trim()),
            Err(e) => return api_error(StatusCode::BAD_GATEWAY, e),
        }
    }
    invalidate_security_cache();
    Json(serde_json::json!({ "ok": true, "output": outputs.join("\n") })).into_response()
}

#[derive(Deserialize)]
pub struct AddFirewallRulePayload {
    pub action: String,
    #[serde(default = "default_in")]
    pub direction: String,
    #[serde(default)]
    pub port: String,
    #[serde(default = "default_any")]
    pub proto: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub comment: String,
    #[serde(default)]
    pub insert_first: bool,
}

fn default_in() -> String {
    "in".to_string()
}

fn default_any() -> String {
    "any".to_string()
}

pub async fn firewall_add_rule(
    State(state): State<AppState>,
    Json(payload): Json<AddFirewallRulePayload>,
) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    let action = match normalize_ufw_action(&payload.action) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let direction = match payload.direction.trim().to_ascii_lowercase().as_str() {
        "in" => "in",
        "out" => "out",
        other => return api_error(StatusCode::BAD_REQUEST, format!("Invalid direction '{other}'.")),
    };
    let proto = match payload.proto.trim().to_ascii_lowercase().as_str() {
        "" | "any" => "any",
        "tcp" => "tcp",
        "udp" => "udp",
        other => return api_error(StatusCode::BAD_REQUEST, format!("Invalid protocol '{other}'.")),
    };
    let port = match validate_ufw_port(&payload.port, proto) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };
    let source = if payload.source.trim().is_empty()
        || payload.source.trim().eq_ignore_ascii_case("any")
        || payload.source.trim().eq_ignore_ascii_case("anywhere")
    {
        None
    } else {
        match validate_ip_or_cidr(&payload.source) {
            Ok(v) => Some(v),
            Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
        }
    };
    let comment = match validate_ufw_comment(&payload.comment) {
        Ok(v) => v,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, e),
    };

    if port.is_none() && source.is_none() {
        return api_error(
            StatusCode::BAD_REQUEST,
            "Specify at least a port or a source IP/CIDR.",
        );
    }

    let mut argv: Vec<String> = vec!["ufw".into()];
    if payload.insert_first {
        argv.push("insert".into());
        argv.push("1".into());
    }
    argv.push(action.into());
    argv.push(direction.into());
    if let Some(ref src) = source {
        argv.push("from".into());
        argv.push(src.clone());
    } else {
        argv.push("from".into());
        argv.push("any".into());
    }
    argv.push("to".into());
    argv.push("any".into());
    if let Some(ref p) = port {
        argv.push("port".into());
        argv.push(p.clone());
    }
    if proto != "any" {
        argv.push("proto".into());
        argv.push(proto.into());
    }
    if let Some(ref c) = comment {
        argv.push("comment".into());
        argv.push(c.clone());
    }

    let _guard = security_op_lock().lock().await;
    match run_host_cmd(&state, argv).await {
        Ok((0, out)) => {
            invalidate_security_cache();
            Json(serde_json::json!({ "ok": true, "output": out.trim() })).into_response()
        }
        Ok((_, out)) => api_error(StatusCode::BAD_REQUEST, out.trim()),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

#[derive(Deserialize)]
pub struct DeleteRuleQuery {
    pub force: Option<bool>,
}

pub async fn firewall_delete_rule(
    State(state): State<AppState>,
    Path(num): Path<u32>,
    Query(q): Query<DeleteRuleQuery>,
) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    if num == 0 {
        return api_error(StatusCode::BAD_REQUEST, "Rule number must be >= 1.");
    }
    let force = q.force.unwrap_or(false);
    let protected_ports =
        parse_protected_ports(&settings::effective_security_protected_ports(&state));

    let _guard = security_op_lock().lock().await;
    if !force && !protected_ports.is_empty() {
        if let Ok((0, out)) =
            run_host_cmd(&state, vec!["ufw".into(), "status".into(), "numbered".into()]).await
        {
            let rules = parse_ufw_status_numbered(&out, &protected_ports);
            if let Some(rule) = rules.iter().find(|r| r.num == num) {
                if rule.is_protected {
                    return api_error(
                        StatusCode::CONFLICT,
                        format!(
                            "Rule #{num} ({}) touches a protected port. Confirm force deletion if you are certain.",
                            rule.to
                        ),
                    );
                }
            }
        }
    }

    match run_host_cmd(
        &state,
        vec!["ufw".into(), "--force".into(), "delete".into(), num.to_string()],
    )
    .await
    {
        Ok((0, out)) => {
            invalidate_security_cache();
            Json(serde_json::json!({ "ok": true, "deleted": num, "output": out.trim() }))
                .into_response()
        }
        Ok((_, out)) => api_error(StatusCode::BAD_REQUEST, out.trim()),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

#[derive(Deserialize)]
pub struct BulkDeleteFirewallRulesPayload {
    pub nums: Vec<u32>,
    #[serde(default)]
    pub force: bool,
}

pub async fn firewall_delete_rules_bulk(
    State(state): State<AppState>,
    Json(payload): Json<BulkDeleteFirewallRulesPayload>,
) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    if payload.nums.is_empty() {
        return api_error(StatusCode::BAD_REQUEST, "Select at least one firewall rule.");
    }
    if payload.nums.len() > 200 {
        return api_error(StatusCode::BAD_REQUEST, "Too many rules selected (max 200).");
    }
    let mut unique = BTreeSet::new();
    for num in payload.nums {
        if num == 0 {
            return api_error(StatusCode::BAD_REQUEST, "Rule number must be >= 1.");
        }
        unique.insert(num);
    }
    // Always delete from highest rule number to lowest so indices don't shift under us.
    let mut nums: Vec<u32> = unique.into_iter().collect();
    nums.sort_unstable_by(|a, b| b.cmp(a));

    let protected_ports =
        parse_protected_ports(&settings::effective_security_protected_ports(&state));
    let _guard = security_op_lock().lock().await;
    if !payload.force && !protected_ports.is_empty() {
        if let Ok((0, out)) =
            run_host_cmd(&state, vec!["ufw".into(), "status".into(), "numbered".into()]).await
        {
            let rules = parse_ufw_status_numbered(&out, &protected_ports);
            let hit: Vec<String> = nums
                .iter()
                .filter_map(|n| rules.iter().find(|r| r.num == *n && r.is_protected))
                .map(|r| format!("#{} ({})", r.num, r.to))
                .collect();
            if !hit.is_empty() {
                return api_error(
                    StatusCode::CONFLICT,
                    format!(
                        "Selected rule(s) touch protected ports: {}. Confirm force deletion if you are certain.",
                        hit.join(", ")
                    ),
                );
            }
        }
    }

    let mut deleted: Vec<u32> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for num in nums {
        match run_host_cmd(
            &state,
            vec!["ufw".into(), "--force".into(), "delete".into(), num.to_string()],
        )
        .await
        {
            Ok((0, _)) => deleted.push(num),
            Ok((_, out)) => {
                errors.push(format!("Rule #{num}: {}", out.trim()));
                break;
            }
            Err(e) => {
                errors.push(format!("Rule #{num}: {e}"));
                break;
            }
        }
    }
    invalidate_security_cache();

    Json(serde_json::json!({
        "ok": errors.is_empty(),
        "deleted": deleted,
        "errors": errors,
    }))
    .into_response()
}

pub async fn firewall_reload(State(state): State<AppState>) -> Response {
    if let Some(resp) = ensure_management_enabled(&state) {
        return resp;
    }
    let _guard = security_op_lock().lock().await;
    match run_host_cmd(&state, vec!["ufw".into(), "reload".into()]).await {
        Ok((0, out)) => {
            invalidate_security_cache();
            Json(serde_json::json!({ "ok": true, "output": out.trim() })).into_response()
        }
        Ok((_, out)) => api_error(StatusCode::BAD_REQUEST, out.trim()),
        Err(e) => api_error(StatusCode::BAD_GATEWAY, e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_ips_cidrs_and_ignoreip() {
        assert_eq!(validate_ip("1.2.3.4").unwrap(), "1.2.3.4");
        assert_eq!(validate_ip("::1").unwrap(), "::1");
        assert!(validate_ip("999.1.2.3").is_err());
        assert!(validate_ip("1.2.3.4; rm -rf /").is_err());

        assert_eq!(validate_ip_or_cidr("172.16.0.0/12").unwrap(), "172.16.0.0/12");
        assert_eq!(validate_ip_or_cidr("fe80::/10").unwrap(), "fe80::/10");
        assert!(validate_ip_or_cidr("10.0.0.0/33").is_err());
        assert!(validate_ip_or_cidr("fe80::/129").is_err());

        assert_eq!(
            normalize_ignoreip("127.0.0.1/8, ::1  10.0.0.0/8").unwrap(),
            "127.0.0.1/8 ::1 10.0.0.0/8"
        );
    }

    #[test]
    fn validates_jails_durations_and_ports() {
        assert_eq!(validate_jail_name("stackydeck-proxy").unwrap(), "stackydeck-proxy");
        assert!(validate_jail_name("sshd;id").is_err());
        assert!(validate_jail_name("../etc").is_err());

        assert_eq!(validate_duration("10m", false).unwrap(), "10m");
        assert_eq!(validate_duration("-1", true).unwrap(), "-1");
        assert!(validate_duration("-1", false).is_err());
        assert!(validate_duration("0h", false).is_err());

        assert_eq!(validate_ufw_port("", "any").unwrap(), None);
        assert_eq!(validate_ufw_port("443", "tcp").unwrap(), Some("443".to_string()));
        assert_eq!(
            validate_ufw_port("8000:8100", "tcp").unwrap(),
            Some("8000:8100".to_string())
        );
        assert!(validate_ufw_port("8000:8100", "any").is_err());
        assert!(validate_ufw_port("8100:8000", "tcp").is_err());
        assert!(validate_ufw_port("0", "tcp").is_err());
    }

    #[test]
    fn detects_protected_ufw_ports() {
        let protected = vec![22, 80, 443];
        assert!(is_protected_ufw_rule("22/tcp", &protected));
        assert!(is_protected_ufw_rule("OpenSSH (v6)", &protected));
        assert!(is_protected_ufw_rule("443/tcp", &protected));
        assert!(is_protected_ufw_rule("75:85/tcp", &protected));
        assert!(!is_protected_ufw_rule("8080/tcp", &protected));
        assert!(!is_protected_ufw_rule("Anywhere", &protected));
    }

    #[test]
    fn parses_ufw_verbose_and_numbered_outputs() {
        let verbose = "\
Status: active
Logging: on (low)
Default: deny (incoming), allow (outgoing), deny (routed)
New profiles: skip
";
        let (enabled, level, pol) = parse_ufw_status_verbose(verbose);
        assert!(enabled);
        assert_eq!(level.as_deref(), Some("low"));
        assert_eq!(pol.incoming, "DENY");
        assert_eq!(pol.outgoing, "ALLOW");
        assert_eq!(pol.routed, "DENY");

        let numbered = "\
Status: active

     To                         Action      From
     --                         ------      ----
[ 1] 22/tcp                     ALLOW IN    Anywhere                   # SSH
[ 2] 8080/tcp                   DENY IN     203.0.113.5
[ 3] 22/tcp (v6)                ALLOW IN    Anywhere (v6)
";
        let rules = parse_ufw_status_numbered(numbered, &[22, 80, 443]);
        assert_eq!(rules.len(), 3);
        assert_eq!(rules[0].num, 1);
        assert!(rules[0].is_protected);
        assert_eq!(rules[0].comment.as_deref(), Some("SSH"));
        assert_eq!(rules[1].action, "DENY IN");
        assert!(!rules[1].is_protected);
        assert!(rules[2].ipv6);
        assert!(rules[2].is_protected);
    }

    #[test]
    fn parses_fail2ban_status_and_ignoreip() {
        let st = "\
Status for the jail: stackydeck-proxy
|- Filter
|  |- Currently failed:\t2
|  |- Total failed:\t15
|  `- File list:\t/var/log/stackydeck-nginx/fail2ban-access.log
`- Actions
   |- Currently banned:\t1
   |- Total banned:\t3
   `- Banned IP list:\t198.51.100.42
";
        let ig = "\
These IP addresses/networks are ignored:
|- 127.0.0.1/8
`- ::1
";
        let parsed = parse_fail2ban_jail_status(
            "stackydeck-proxy",
            st,
            Some(10),
            Some("600"),
            Some("3600"),
            parse_fail2ban_ignoreip(ig),
        );
        assert_eq!(parsed.currently_failed, 2);
        assert_eq!(parsed.total_failed, 15);
        assert_eq!(parsed.currently_banned, 1);
        assert_eq!(parsed.total_banned, 3);
        assert_eq!(parsed.banned_ips, vec!["198.51.100.42"]);
        assert_eq!(parsed.maxretry, Some(10));
        assert_eq!(parsed.findtime.as_deref(), Some("10m"));
        assert_eq!(parsed.bantime.as_deref(), Some("1h"));
        assert_eq!(parsed.ignoreip, vec!["127.0.0.1/8", "::1"]);
    }

    #[test]
    fn base64_encodes_correctly() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn parses_jail_list_output() {
        let out = "Status\n|- Number of jail:\t2\n`- Jail list:\tsshd, stackydeck-proxy\n";
        assert_eq!(parse_fail2ban_jail_list(out), vec!["sshd", "stackydeck-proxy"]);
    }
}
