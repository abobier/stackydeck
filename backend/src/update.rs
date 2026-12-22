use crate::state::AppState;
use axum::{
    extract::{Query, State},
    response::IntoResponse,
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::time::Duration;

const CACHE_TTL_SECS: i64 = 6 * 3600; // 6 hours

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub release_url: Option<String>,
    pub release_name: Option<String>,
    pub published_at: Option<String>,
    pub checked_at: i64,
    pub error: Option<String>,
}

#[derive(Deserialize)]
pub struct UpdateQuery {
    pub force: Option<bool>,
}

#[derive(Deserialize)]
struct GitHubRelease {
    tag_name: String,
    html_url: String,
    name: Option<String>,
    published_at: Option<String>,
}

fn parse_semver(v: &str) -> Option<(u64, u64, u64)> {
    let trimmed = v.trim().trim_start_matches(|c| c == 'v' || c == 'V');
    let core = trimmed.split(&['-', '+'][..]).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

pub async fn check_update(
    State(state): State<AppState>,
    Query(query): Query<UpdateQuery>,
) -> impl IntoResponse {
    let force = query.force.unwrap_or(false);
    let now = Utc::now().timestamp();

    if !force {
        if let Some(cached) = state.update_cache.read().await.clone() {
            if now - cached.checked_at < CACHE_TTL_SECS {
                return Json(cached);
            }
        }
    }

    let current = state.config.app_version.clone();
    let repo = state.config.github_repo.clone();
    let url = format!("https://api.github.com/repos/{repo}/releases/latest");

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .user_agent(format!("vpsdeck/{current}"))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return Json(UpdateInfo {
                current_version: current,
                latest_version: None,
                update_available: false,
                release_url: None,
                release_name: None,
                published_at: None,
                checked_at: now,
                error: Some(format!("HTTP client error: {e}")),
            });
        }
    };

    let info = match client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(resp) if resp.status() == reqwest::StatusCode::NOT_FOUND => UpdateInfo {
            current_version: current,
            latest_version: None,
            update_available: false,
            release_url: None,
            release_name: None,
            published_at: None,
            checked_at: now,
            error: None,
        },
        Ok(resp) if resp.status().is_success() => match resp.json::<GitHubRelease>().await {
            Ok(rel) => {
                let clean_latest = rel
                    .tag_name
                    .trim()
                    .trim_start_matches(|c| c == 'v' || c == 'V')
                    .to_string();
                let available = is_newer_version(&current, &rel.tag_name);
                UpdateInfo {
                    current_version: current,
                    latest_version: Some(clean_latest),
                    update_available: available,
                    release_url: Some(rel.html_url),
                    release_name: rel.name,
                    published_at: rel.published_at,
                    checked_at: now,
                    error: None,
                }
            }
            Err(e) => UpdateInfo {
                current_version: current,
                latest_version: None,
                update_available: false,
                release_url: None,
                release_name: None,
                published_at: None,
                checked_at: now,
                error: Some(format!("Failed to parse GitHub release: {e}")),
            },
        },
        Ok(resp) => UpdateInfo {
            current_version: current,
            latest_version: None,
            update_available: false,
            release_url: None,
            release_name: None,
            published_at: None,
            checked_at: now,
            error: Some(format!("GitHub API returned HTTP {}", resp.status())),
        },
        Err(e) => UpdateInfo {
            current_version: current,
            latest_version: None,
            update_available: false,
            release_url: None,
            release_name: None,
            published_at: None,
            checked_at: now,
            error: Some(format!("Update check failed: {e}")),
        },
    };

    // Only cache non-error results (or cache errors briefly? Keep caching successful / 404 responses)
    if info.error.is_none() {
        let mut guard = state.update_cache.write().await;
        *guard = Some(info.clone());
    }

    Json(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_tags_correctly() {
        assert!(is_newer_version("0.1.0", "v0.1.1"));
        assert!(!is_newer_version("0.1.0", "v0.1.0"));
        assert!(is_newer_version("0.1.0", "v0.10.0"));
        assert!(!is_newer_version("1.0.0", "v0.9.9"));
        assert!(!is_newer_version("v0.2.0-rc1", "0.2.0"));
    }
}
