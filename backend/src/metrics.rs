use crate::state::AppState;
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    response::IntoResponse,
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::fs;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;
use sysinfo::{Disks, Networks, System};
use tokio::sync::RwLock;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostInfo {
    pub hostname: String,
    pub ip: Option<String>,
    pub os: String,
    pub kernel: String,
    pub cpu_cores: usize,
    pub uptime_secs: u64,
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    let is_cgnat = o[0] == 100 && (o[1] & 0b1100_0000) == 64;
    !ip.is_private()
        && !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_multicast()
        && !ip.is_broadcast()
        && !ip.is_unspecified()
        && !is_cgnat
}

fn is_docker_bridge_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    // 172.16.0.0/12 (typical Docker bridge subnets)
    o[0] == 172 && (16..=31).contains(&o[1])
}

/// Parses `/proc/<pid>/net/fib_trie` and returns `(first_public_ipv4, first_private_non_docker_ipv4)`.
pub fn extract_host_ipv4_from_fib_trie(content: &str) -> (Option<String>, Option<String>) {
    let mut public_ip: Option<String> = None;
    let mut private_ip: Option<String> = None;
    let mut docker_ip: Option<String> = None;
    let mut prev_ip: Option<Ipv4Addr> = None;

    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed
            .strip_prefix("|-- ")
            .or_else(|| trimmed.strip_prefix("+-- "))
        {
            if let Ok(ip) = rest.trim().parse::<Ipv4Addr>() {
                prev_ip = Some(ip);
            } else {
                prev_ip = None;
            }
            continue;
        }
        if trimmed.contains("/32 host LOCAL") {
            if let Some(ip) = prev_ip.take() {
                if ip.is_loopback() || ip.is_unspecified() || ip.is_link_local() || ip.is_multicast() || ip.is_broadcast() {
                    continue;
                }
                if is_public_ipv4(ip) {
                    if public_ip.is_none() {
                        public_ip = Some(ip.to_string());
                    }
                } else if is_docker_bridge_ipv4(ip) {
                    if docker_ip.is_none() {
                        docker_ip = Some(ip.to_string());
                    }
                } else if private_ip.is_none() {
                    private_ip = Some(ip.to_string());
                }
            }
        }
    }

    (public_ip, private_ip.or(docker_ip))
}

fn read_host_fib_trie_ips() -> (Option<String>, Option<String>) {
    for path in ["/proc/1/net/fib_trie", "/proc/net/fib_trie"] {
        if let Ok(content) = fs::read_to_string(path) {
            let pair = extract_host_ipv4_from_fib_trie(&content);
            if pair.0.is_some() || pair.1.is_some() {
                return pair;
            }
        }
    }
    (None, None)
}

async fn fetch_public_ip() -> Option<String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(4))
        .pool_max_idle_per_host(0)
        .user_agent("stackydeck")
        .build()
        .ok()?;

    for url in ["https://api.ipify.org", "https://icanhazip.com"] {
        if let Ok(resp) = client.get(url).send().await {
            if resp.status().is_success() {
                if let Ok(text) = resp.text().await {
                    let trimmed = text.trim();
                    if trimmed.parse::<std::net::IpAddr>().is_ok() {
                        return Some(trimmed.to_string());
                    }
                }
            }
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetricsSnapshot {
    pub ts: i64,
    pub cpu_percent: f32,
    pub mem_used_bytes: u64,
    pub mem_total_bytes: u64,
    pub swap_used_bytes: u64,
    pub swap_total_bytes: u64,
    pub disk_used_bytes: u64,
    pub disk_total_bytes: u64,
    pub net_rx_bps: f64,
    pub net_tx_bps: f64,
    pub load_1: f64,
    pub load_5: f64,
    pub load_15: f64,
    pub host: HostInfo,
}

#[derive(Debug, Clone, Serialize)]
pub struct MetricsPoint {
    pub ts: i64,
    pub cpu_percent: f32,
    pub mem_used_bytes: u64,
    pub mem_total_bytes: u64,
    pub swap_used_bytes: u64,
    pub swap_total_bytes: u64,
    pub disk_used_bytes: u64,
    pub disk_total_bytes: u64,
    pub net_rx_bps: f64,
    pub net_tx_bps: f64,
    pub load_1: f64,
}

#[derive(Deserialize)]
pub struct HistoryQuery {
    pub minutes: Option<i64>,
}

/// Reads aggregate non-loopback network bytes (rx, tx) from `/proc/1/net/dev` (host netns when pid:host)
/// or falls back to `sysinfo::Networks`.
fn read_net_totals(networks: &mut Networks) -> (u64, u64) {
    if let Ok(content) = fs::read_to_string("/proc/1/net/dev") {
        let mut rx_total: u64 = 0;
        let mut tx_total: u64 = 0;
        let mut found = false;
        for line in content.lines().skip(2) {
            if let Some((iface, stats)) = line.split_once(':') {
                let iface = iface.trim();
                if iface == "lo"
                    || iface.starts_with("veth")
                    || iface.starts_with("docker")
                    || iface.starts_with("br-")
                {
                    continue;
                }
                let cols: Vec<&str> = stats.split_whitespace().collect();
                if cols.len() >= 9 {
                    if let (Ok(rx), Ok(tx)) = (cols[0].parse::<u64>(), cols[8].parse::<u64>()) {
                        rx_total = rx_total.saturating_add(rx);
                        tx_total = tx_total.saturating_add(tx);
                        found = true;
                    }
                }
            }
        }
        if found {
            return (rx_total, tx_total);
        }
    }

    networks.refresh(true);
    let mut rx_total: u64 = 0;
    let mut tx_total: u64 = 0;
    for (name, data) in networks.iter() {
        if name == "lo" || name.starts_with("veth") || name.starts_with("docker") || name.starts_with("br-") {
            continue;
        }
        rx_total = rx_total.saturating_add(data.total_received());
        tx_total = tx_total.saturating_add(data.total_transmitted());
    }
    (rx_total, tx_total)
}

fn read_root_disk(disks: &mut Disks, stacks_dir: &std::path::Path) -> (u64, u64) {
    disks.refresh(true);
    // Prefer the mount point containing stacks_dir (longest matching prefix), else `/`
    let mut best: Option<(usize, u64, u64)> = None;
    for disk in disks.iter() {
        let mp = disk.mount_point();
        let total = disk.total_space();
        if total == 0 {
            continue;
        }
        if stacks_dir.starts_with(mp) {
            let depth = mp.as_os_str().len();
            let used = total.saturating_sub(disk.available_space());
            if best.map(|(d, _, _)| depth > d).unwrap_or(true) {
                best = Some((depth, used, total));
            }
        }
    }
    if let Some((_, used, total)) = best {
        return (used, total);
    }
    for disk in disks.iter() {
        if disk.mount_point() == std::path::Path::new("/") {
            let total = disk.total_space();
            return (total.saturating_sub(disk.available_space()), total);
        }
    }
    (0, 0)
}

pub fn spawn_collector(state: AppState) {
    tokio::spawn(async move {
        crate::settings::init_cache(&state.db);

        // Detect real host hostname and OS via Docker daemon (avoids showing container ID like d720904882a8)
        let (detected_hostname, detected_os) = {
            let mut host = None;
            let mut os = None;
            if let Some(docker) = state.docker.as_ref() {
                if let Ok(info) = docker.info().await {
                    host = info
                        .name
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    os = info
                        .operating_system
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                }
            }
            let h = host
                .or_else(|| System::host_name().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()))
                .unwrap_or_else(|| "vps".to_string());
            let o = os
                .or_else(|| {
                    System::long_os_version()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                })
                .unwrap_or_else(|| "Linux".to_string());
            (h, o)
        };
        crate::settings::set_detected_host(detected_hostname.clone(), detected_os.clone());

        let (initial_public_ip, initial_private_ip) = read_host_fib_trie_ips();
        let detected_ip: Arc<RwLock<Option<String>>> =
            Arc::new(RwLock::new(initial_public_ip.clone().or(initial_private_ip)));
        if initial_public_ip.is_none() {
            let ip_slot = detected_ip.clone();
            tokio::spawn(async move {
                if let Some(pub_ip) = fetch_public_ip().await {
                    *ip_slot.write().await = Some(pub_ip);
                    return;
                }
                tokio::time::sleep(Duration::from_secs(60)).await;
                if let Some(pub_ip) = fetch_public_ip().await {
                    *ip_slot.write().await = Some(pub_ip);
                }
            });
        }

        let mut sys = System::new();
        sys.refresh_cpu_all();
        sys.refresh_memory();
        let mut disks = Disks::new_with_refreshed_list();
        let mut networks = Networks::new_with_refreshed_list();

        let interval_secs = state.config.metrics_interval_secs.max(2);
        let mut prev_net = read_net_totals(&mut networks);
        let mut prev_ts = Utc::now().timestamp_millis();
        let mut tick_count: u64 = 0;

        // Warm up CPU readings
        sys.refresh_cpu_usage();
        tokio::time::sleep(Duration::from_millis(500)).await;

        let mut ticker = tokio::time::interval(Duration::from_secs(interval_secs));
        loop {
            ticker.tick().await;
            tick_count = tick_count.wrapping_add(1);

            sys.refresh_cpu_usage();
            sys.refresh_memory();

            let now_ms = Utc::now().timestamp_millis();
            let dt_secs = ((now_ms - prev_ts).max(1) as f64) / 1000.0;
            let cur_net = read_net_totals(&mut networks);
            let net_rx_bps = cur_net.0.saturating_sub(prev_net.0) as f64 / dt_secs;
            let net_tx_bps = cur_net.1.saturating_sub(prev_net.1) as f64 / dt_secs;
            prev_net = cur_net;
            prev_ts = now_ms;

            let (disk_used, disk_total) = read_root_disk(&mut disks, &state.config.stacks_dir);
            let load = System::load_average();

            let snapshot = MetricsSnapshot {
                ts: Utc::now().timestamp(),
                cpu_percent: (sys.global_cpu_usage() * 10.0).round() / 10.0,
                mem_used_bytes: sys.used_memory(),
                mem_total_bytes: sys.total_memory(),
                swap_used_bytes: sys.used_swap(),
                swap_total_bytes: sys.total_swap(),
                disk_used_bytes: disk_used,
                disk_total_bytes: disk_total,
                net_rx_bps: net_rx_bps.round(),
                net_tx_bps: net_tx_bps.round(),
                load_1: (load.one * 100.0).round() / 100.0,
                load_5: (load.five * 100.0).round() / 100.0,
                load_15: (load.fifteen * 100.0).round() / 100.0,
                host: HostInfo {
                    hostname: crate::settings::effective_server_name(&detected_hostname),
                    ip: detected_ip.read().await.clone(),
                    os: detected_os.clone(),
                    kernel: System::kernel_version().unwrap_or_default(),
                    cpu_cores: sys.cpus().len(),
                    uptime_secs: System::uptime(),
                },
            };

            {
                let mut guard = state.latest_metrics.write().await;
                *guard = Some(snapshot.clone());
            }
            let _ = state.metrics_tx.send(snapshot.clone());

            // Persist every ~30s to keep SQLite compact and minimize NVMe writes
            let save_every = (30 / interval_secs).max(1);
            if tick_count % save_every == 0 {
                let db = state.db.clone();
                let retention_secs = crate::settings::effective_retention_hours(&state) * 3600;
                let snap = snapshot.clone();
                let cleanup = tick_count % (save_every * 40) == 0;
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(conn) = db.lock() {
                        let _ = conn.execute(
                            "INSERT OR REPLACE INTO metrics_history
                             (ts, cpu_percent, mem_used_bytes, mem_total_bytes, swap_used_bytes, swap_total_bytes, disk_used_bytes, disk_total_bytes, net_rx_bps, net_tx_bps, load_1)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                            rusqlite::params![
                                snap.ts,
                                snap.cpu_percent,
                                snap.mem_used_bytes as i64,
                                snap.mem_total_bytes as i64,
                                snap.swap_used_bytes as i64,
                                snap.swap_total_bytes as i64,
                                snap.disk_used_bytes as i64,
                                snap.disk_total_bytes as i64,
                                snap.net_rx_bps,
                                snap.net_tx_bps,
                                snap.load_1,
                            ],
                        );
                        if cleanup {
                            let cutoff = snap.ts - retention_secs;
                            let _ = conn.execute("DELETE FROM metrics_history WHERE ts < ?1", [cutoff]);
                            let _ = conn.execute_batch(
                                "PRAGMA incremental_vacuum(100); PRAGMA wal_checkpoint(TRUNCATE);",
                            );
                        }
                    }
                })
                .await;
            }
        }
    });
}

pub async fn get_current(State(state): State<AppState>) -> impl IntoResponse {
    let guard = state.latest_metrics.read().await;
    Json(guard.clone())
}

pub async fn get_history(
    State(state): State<AppState>,
    Query(query): Query<HistoryQuery>,
) -> impl IntoResponse {
    let minutes = query.minutes.unwrap_or(60).clamp(5, 10080);
    let cutoff = Utc::now().timestamp() - (minutes * 60);
    let db = state.db.clone();

    let points = tokio::task::spawn_blocking(move || -> Vec<MetricsPoint> {
        let Ok(conn) = db.lock() else {
            return vec![];
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT ts, cpu_percent, mem_used_bytes, mem_total_bytes, swap_used_bytes, swap_total_bytes, disk_used_bytes, disk_total_bytes, net_rx_bps, net_tx_bps, load_1
             FROM metrics_history
             WHERE ts >= ?1
             ORDER BY ts ASC",
        ) else {
            return vec![];
        };

        let rows = stmt.query_map([cutoff], |row| {
            Ok(MetricsPoint {
                ts: row.get(0)?,
                cpu_percent: row.get(1)?,
                mem_used_bytes: row.get::<_, i64>(2)? as u64,
                mem_total_bytes: row.get::<_, i64>(3)? as u64,
                swap_used_bytes: row.get::<_, i64>(4)? as u64,
                swap_total_bytes: row.get::<_, i64>(5)? as u64,
                disk_used_bytes: row.get::<_, i64>(6)? as u64,
                disk_total_bytes: row.get::<_, i64>(7)? as u64,
                net_rx_bps: row.get(8)?,
                net_tx_bps: row.get(9)?,
                load_1: row.get(10)?,
            })
        });

        let mut all: Vec<MetricsPoint> = match rows {
            Ok(iter) => iter.filter_map(Result::ok).collect(),
            Err(_) => vec![],
        };

        // Downsample to at most ~240 points for smooth charting
        if all.len() > 240 {
            let step = all.len() / 240;
            all = all.into_iter().step_by(step.max(1)).collect();
        }
        all
    })
    .await
    .unwrap_or_default();

    Json(points)
}

pub async fn ws_metrics(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_metrics_ws(socket, state))
}

async fn handle_metrics_ws(mut socket: WebSocket, state: AppState) {
    if let Some(latest) = state.latest_metrics.read().await.clone() {
        if let Ok(json) = serde_json::to_string(&latest) {
            if socket.send(Message::Text(json)).await.is_err() {
                return;
            }
        }
    }

    let mut rx = state.metrics_tx.subscribe();
    loop {
        tokio::select! {
            msg = rx.recv() => {
                match msg {
                    Ok(snap) => {
                        if let Ok(json) = serde_json::to_string(&snap) {
                            if socket.send(Message::Text(json)).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_public_and_private_host_ips_from_fib_trie() {
        let ovh_trie = r#"
Main:
  +-- 0.0.0.0/0 3 0 5
     |-- 127.0.0.1
        /32 host LOCAL
     |-- 172.18.0.1
        /32 host LOCAL
     |-- 51.75.123.45
        /32 host LOCAL
"#;
        assert_eq!(
            extract_host_ipv4_from_fib_trie(ovh_trie),
            (Some("51.75.123.45".to_string()), Some("172.18.0.1".to_string()))
        );

        let nat_trie = r#"
Main:
  +-- 0.0.0.0/0 3 0 5
     |-- 127.0.0.1
        /32 host LOCAL
     |-- 172.17.0.1
        /32 host LOCAL
     |-- 192.168.1.10
        /32 host LOCAL
"#;
        assert_eq!(
            extract_host_ipv4_from_fib_trie(nat_trie),
            (None, Some("192.168.1.10".to_string()))
        );
    }
}
