use crate::state::AppState;
use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::{
    extract::{Path, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use regex::Regex;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

fn superadmin_email_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]{2,}$").unwrap())
}

pub fn is_valid_email(value: &str) -> bool {
    let t = value.trim();
    t.len() <= 128 && superadmin_email_regex().is_match(t)
}

const COOKIE_NAME: &str = "stackydeck_token";
const TOKEN_TTL_SECS: i64 = 60 * 60 * 24 * 7; // 7 days

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Claims {
    pub sub: String,
    pub exp: usize,
    pub iat: usize,
}

#[derive(Serialize)]
pub struct AuthStatus {
    pub initialized: bool,
    pub authenticated: bool,
    pub username: Option<String>,
    pub role: Option<String>,
    pub must_change_password: bool,
    pub default_username: Option<String>,
    pub base_domain: Option<String>,
    pub ssl_email: Option<String>,
    pub version: String,
    pub is_prerelease: bool,
    pub homepage_mode: bool,
    pub homepage_require_auth: bool,
    pub homepage_server_name: Option<String>,
    pub homepage_deck_url: Option<String>,
    pub homepage_url: Option<String>,
    pub login_hostname: Option<String>,
    pub default_page: String,
    pub app_categories: Vec<String>,
    pub not_found_mode: bool,
    pub not_found_title: Option<String>,
    pub not_found_message: Option<String>,
    pub not_found_apps_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UserInfo {
    pub id: i64,
    pub username: String,
    pub role: String,
    pub must_change_password: bool,
    pub created_at: i64,
}

#[derive(Deserialize)]
pub struct CreateUserPayload {
    pub username: String,
    pub password: String,
    pub role: String,
    pub must_change_password: Option<bool>,
}

#[derive(Deserialize)]
pub struct UpdateUserPayload {
    pub role: Option<String>,
    pub password: Option<String>,
    pub must_change_password: Option<bool>,
}

fn normalize_role(raw: &str) -> &'static str {
    if raw.eq_ignore_ascii_case("superadmin") {
        "superadmin"
    } else if raw.eq_ignore_ascii_case("user") {
        "user"
    } else {
        "admin"
    }
}

fn is_admin_role(role: &str) -> bool {
    role == "admin" || role == "superadmin"
}

fn validate_role(role: &str) -> Result<&'static str, &'static str> {
    match role.trim().to_lowercase().as_str() {
        "admin" => Ok("admin"),
        "user" => Ok("user"),
        _ => Err("Role must be 'admin' or 'user'."),
    }
}

fn lookup_user_record(db: &crate::db::DbPool, username: &str) -> Option<(i64, String, String, bool)> {
    let conn = db.lock().ok()?;
    conn.query_row(
        "SELECT id, username, role, must_change_password FROM users WHERE LOWER(username) = LOWER(?1)",
        [username],
        |row| {
            let role_raw: String = row.get(2)?;
            let role = normalize_role(&role_raw).to_string();
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                role,
                row.get::<_, i64>(3)? != 0,
            ))
        },
    )
    .optional()
    .ok()
    .flatten()
}

fn count_admins(conn: &rusqlite::Connection) -> Result<i64, String> {
    conn.query_row(
        "SELECT COUNT(*) FROM users WHERE LOWER(role) IN ('admin', 'superadmin')",
        [],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
pub struct AuthPayload {
    pub username: String,
    pub password: String,
}

#[derive(Deserialize)]
pub struct ChangePasswordPayload {
    pub new_password: String,
    pub confirm_password: String,
}

fn hash_password(password: &str) -> Result<String, String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| e.to_string())
}

fn verify_password(password: &str, hash: &str) -> bool {
    let parsed = match PasswordHash::new(hash) {
        Ok(h) => h,
        Err(_) => return false,
    };
    Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

fn create_token(username: &str, secret: &str) -> Result<String, String> {
    let now = Utc::now().timestamp();
    let claims = Claims {
        sub: username.to_string(),
        iat: now as usize,
        exp: (now + TOKEN_TTL_SECS) as usize,
    };
    encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(|e| e.to_string())
}

pub fn extract_token_from_headers(headers: &HeaderMap) -> Option<String> {
    if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if let Some(token) = auth.strip_prefix("Bearer ") {
            let trimmed = token.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    for hdr in headers.get_all(header::COOKIE) {
        if let Ok(cookie_hdr) = hdr.to_str() {
            for part in cookie_hdr.split(';') {
                let trimmed = part.trim();
                if let Some(val) = trimmed.strip_prefix(&format!("{COOKIE_NAME}=")) {
                    let v = val.trim();
                    if !v.is_empty() {
                        return Some(v.to_string());
                    }
                }
            }
        }
    }
    None
}

fn extract_valid_token_and_claims(headers: &HeaderMap, secret: &str) -> Option<(String, Claims)> {
    if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if let Some(token) = auth.strip_prefix("Bearer ") {
            let trimmed = token.trim();
            if !trimmed.is_empty() {
                if let Some(claims) = verify_token(trimmed, secret) {
                    return Some((trimmed.to_string(), claims));
                }
            }
        }
    }
    for hdr in headers.get_all(header::COOKIE) {
        if let Ok(cookie_hdr) = hdr.to_str() {
            for part in cookie_hdr.split(';') {
                let trimmed = part.trim();
                if let Some(val) = trimmed.strip_prefix(&format!("{COOKIE_NAME}=")) {
                    let v = val.trim();
                    if !v.is_empty() {
                        if let Some(claims) = verify_token(v, secret) {
                            return Some((v.to_string(), claims));
                        }
                    }
                }
            }
        }
    }
    None
}

pub fn verify_token(token: &str, secret: &str) -> Option<Claims> {
    decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &Validation::default(),
    )
    .ok()
    .map(|d| d.claims)
}

fn is_https_request(headers: &HeaderMap) -> bool {
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().eq_ignore_ascii_case("https"))
        .unwrap_or(false)
}

fn host_matches_domain(host: &str, domain: &str) -> bool {
    let h = host.trim().to_lowercase();
    let d = domain.trim().trim_start_matches('.').to_lowercase();
    if h.is_empty() || d.is_empty() {
        return false;
    }
    h == d || h.ends_with(&format!(".{d}"))
}

fn resolve_shared_cookie_domain(
    state: &AppState,
    headers: &HeaderMap,
    require_homepage_enabled: bool,
) -> Option<String> {
    if require_homepage_enabled && !crate::settings::effective_homepage_enabled(state) {
        return None;
    }
    let req_host = extract_request_host(headers)?;
    if req_host == "localhost"
        || req_host.starts_with('[')
        || req_host.parse::<std::net::IpAddr>().is_ok()
    {
        return None;
    }
    let base = crate::settings::effective_base_domain(state)?
        .trim()
        .trim_start_matches('.')
        .to_lowercase();
    if !base.contains('.') || base.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    if !host_matches_domain(&req_host, &base) {
        return None;
    }
    if require_homepage_enabled {
        let hp_dom = crate::settings::effective_homepage_domain(state)?;
        if !host_matches_domain(&hp_dom, &base) {
            return None;
        }
    }
    Some(base)
}

fn build_auth_cookie(
    token: &str,
    secure: bool,
    max_age_secs: i64,
    domain: Option<&str>,
) -> String {
    let clear = max_age_secs <= 0;
    let max_age = if clear { 0 } else { max_age_secs };
    let val = if clear { "" } else { token };
    let domain_attr = match domain.map(str::trim).filter(|d| !d.is_empty()) {
        Some(d) => format!("; Domain={d}"),
        None => String::new(),
    };
    let sec = if secure { "; Secure" } else { "" };
    format!(
        "{COOKIE_NAME}={val}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{domain_attr}{sec}"
    )
}

fn append_auth_cookies(
    resp: &mut Response,
    token: &str,
    secure: bool,
    max_age_secs: i64,
    shared_domain: Option<&str>,
) {
    let clean_domain = shared_domain.map(str::trim).filter(|d| !d.is_empty());
    if max_age_secs <= 0 {
        let host_clear = build_auth_cookie("", secure, 0, None);
        if let Ok(val) = HeaderValue::from_str(&host_clear) {
            resp.headers_mut().append(header::SET_COOKIE, val);
        }
        if let Some(d) = clean_domain {
            let shared_clear = build_auth_cookie("", secure, 0, Some(d));
            if let Ok(val) = HeaderValue::from_str(&shared_clear) {
                resp.headers_mut().append(header::SET_COOKIE, val);
            }
        }
        return;
    }

    if let Some(d) = clean_domain {
        // Clear any legacy host-only cookie so it never shadows the shared-domain cookie
        let host_clear = build_auth_cookie("", secure, 0, None);
        if let Ok(val) = HeaderValue::from_str(&host_clear) {
            resp.headers_mut().append(header::SET_COOKIE, val);
        }
        let shared = build_auth_cookie(token, secure, max_age_secs, Some(d));
        if let Ok(val) = HeaderValue::from_str(&shared) {
            resp.headers_mut().append(header::SET_COOKIE, val);
        }
    } else {
        let host_only = build_auth_cookie(token, secure, max_age_secs, None);
        if let Ok(val) = HeaderValue::from_str(&host_only) {
            resp.headers_mut().append(header::SET_COOKIE, val);
        }
    }
}

fn has_any_user(state: &AppState) -> Result<bool, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    Ok(count > 0)
}

pub fn reset_admin_user(
    db: &crate::db::DbPool,
    email: &str,
    password: &str,
) -> Result<String, String> {
    let username = email.trim().to_lowercase();
    if username.len() < 3 || username.len() > 128 {
        return Err("Admin email/username must be between 3 and 128 characters.".to_string());
    }
    if password.len() < 8 {
        return Err("Admin password must be at least 8 characters long.".to_string());
    }

    let hash = hash_password(password)?;
    let now = Utc::now().timestamp();
    let mut conn = db.lock().map_err(|e| e.to_string())?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM users", [])
        .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO users (username, password_hash, role, must_change_password, created_at) VALUES (?1, ?2, 'superadmin', 1, ?3)",
        rusqlite::params![username, hash, now],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(username)
}

pub fn bootstrap_admin_user(state: &AppState) {
    if matches!(has_any_user(state), Ok(true)) {
        return;
    }

    let (Some(email), Some(password)) = (
        state.config.admin_email.as_deref(),
        state.config.admin_password.as_deref(),
    ) else {
        return;
    };

    let username = email.trim().to_lowercase();
    if username.len() < 3 || username.len() > 128 {
        tracing::warn!("Invalid STACKYDECK_ADMIN_EMAIL ignored for default admin account creation.");
        return;
    }
    if password.len() < 8 {
        tracing::warn!(
            "STACKYDECK_ADMIN_PASSWORD too short (< 8 characters) ignored for default admin account creation."
        );
        return;
    }

    let hash = match hash_password(password) {
        Ok(h) => h,
        Err(e) => {
            tracing::warn!("Failed to hash STACKYDECK_ADMIN_PASSWORD: {e}");
            return;
        }
    };

    let now = Utc::now().timestamp();
    let created = {
        let Ok(conn) = state.db.lock() else {
            return;
        };
        match conn.execute(
            "INSERT INTO users (username, password_hash, role, must_change_password, created_at) VALUES (?1, ?2, 'superadmin', 1, ?3)",
            rusqlite::params![username, hash, now],
        ) {
            Ok(_) => {
                tracing::info!("Default administrator account created for {username} (change password after signing in).");
                true
            }
            Err(e) => {
                tracing::warn!("Failed to create default administrator account: {e}");
                false
            }
        }
    };
    if created {
        let _ = crate::authelia::sync_users_file(state);
    }
}

pub fn extract_request_host(headers: &HeaderMap) -> Option<String> {
    let raw = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))
        .and_then(|v| v.to_str().ok())?;
    let first = raw.split(',').next()?.trim();
    if first.is_empty() {
        return None;
    }
    let host = if first.starts_with('[') {
        first
            .split(']')
            .next()
            .map(|h| format!("{h}]"))
            .unwrap_or_else(|| first.to_string())
    } else if let Some((h, port)) = first.rsplit_once(':') {
        if port.chars().all(|c| c.is_ascii_digit()) {
            h.to_string()
        } else {
            first.to_string()
        }
    } else {
        first.to_string()
    };
    let clean = host.trim().to_lowercase();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

pub fn is_homepage_request(state: &AppState, headers: &HeaderMap) -> bool {
    let req_host = extract_request_host(headers);
    crate::settings::effective_homepage_enabled(state)
        && crate::settings::effective_homepage_domain(state)
            .as_deref()
            .zip(req_host.as_deref())
            .map(|(cfg, req)| cfg.eq_ignore_ascii_case(req))
            .unwrap_or(false)
}

pub fn is_fallback_404_request(state: &AppState, headers: &HeaderMap) -> bool {
    let req_host = extract_request_host(headers);
    crate::settings::effective_fallback_404_enabled(state)
        && crate::settings::effective_fallback_404_domain(state)
            .as_deref()
            .zip(req_host.as_deref())
            .map(|(cfg, req)| cfg.eq_ignore_ascii_case(req))
            .unwrap_or(false)
}

fn is_allowed_homepage_api_request(method: &Method, path: &str, require_auth: bool) -> bool {
    (matches!(*method, Method::GET | Method::HEAD)
        && matches!(path, "/api/auth/status" | "/api/homepage/apps"))
        || (*method == Method::POST && path == "/api/auth/logout")
        || (require_auth && *method == Method::POST && path == "/api/auth/login")
}

/// Strictly isolates the standalone Homepage domain (`apps.<base_domain>`) and the built-in
/// 404 fallback domain (`404.<base_domain>`) so only static assets and the minimal API
/// allowlist are reachable on those hosts.
pub async fn enforce_homepage_host_isolation(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path();
    if path == "/api" || path.starts_with("/api/") {
        if is_fallback_404_request(&state, req.headers()) {
            let allowed =
                matches!(*req.method(), Method::GET | Method::HEAD) && path == "/api/auth/status";
            if !allowed {
                return (
                    StatusCode::FORBIDDEN,
                    Json(serde_json::json!({
                        "error": "This endpoint is not available on the 404 fallback domain."
                    })),
                )
                    .into_response();
            }
        } else if is_homepage_request(&state, req.headers()) {
            let require_auth = crate::settings::effective_homepage_require_auth(&state);
            if !is_allowed_homepage_api_request(req.method(), path, require_auth) {
                return (
                    StatusCode::FORBIDDEN,
                    Json(serde_json::json!({
                        "error": "This endpoint is not available on the standalone homepage domain."
                    })),
                )
                    .into_response();
            }
        }
    }
    next.run(req).await
}

pub fn is_request_authenticated(state: &AppState, headers: &HeaderMap) -> bool {
    extract_valid_token_and_claims(headers, &state.config.jwt_secret)
        .and_then(|(_, c)| lookup_user_record(&state.db, &c.sub))
        .is_some()
}

pub fn is_request_admin(state: &AppState, headers: &HeaderMap) -> bool {
    extract_valid_token_and_claims(headers, &state.config.jwt_secret)
        .and_then(|(_, c)| lookup_user_record(&state.db, &c.sub))
        .map(|(_, _, role, _)| is_admin_role(&role))
        .unwrap_or(false)
}

pub async fn status(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if is_fallback_404_request(&state, &headers) {
        return Json(AuthStatus {
            initialized: true,
            authenticated: false,
            username: None,
            role: None,
            must_change_password: false,
            default_username: None,
            base_domain: None,
            ssl_email: None,
            version: state.config.app_version.clone(),
            is_prerelease: crate::update::is_prerelease_version(&state.config.app_version),
            homepage_mode: false,
            homepage_require_auth: false,
            homepage_server_name: None,
            homepage_deck_url: None,
            homepage_url: None,
            login_hostname: None,
            default_page: crate::settings::DEFAULT_PAGE_FALLBACK.to_string(),
            app_categories: Vec::new(),
            not_found_mode: true,
            not_found_title: crate::settings::effective_fallback_404_title(&state),
            not_found_message: crate::settings::effective_fallback_404_message(&state),
            not_found_apps_url: None,
        })
        .into_response();
    }

    let initialized = has_any_user(&state).unwrap_or(false);
    let valid_token_claims = extract_valid_token_and_claims(&headers, &state.config.jwt_secret);

    let user_record = valid_token_claims
        .as_ref()
        .and_then(|(_, c)| lookup_user_record(&state.db, &c.sub));

    let (authenticated, username, role, must_change_password) = match user_record {
        Some((_id, canonical, role, must_change)) => {
            (true, Some(canonical), Some(role), must_change)
        }
        None => (false, None, None, false),
    };
    let is_admin = role.as_deref().map(is_admin_role).unwrap_or(false);

    let homepage_mode = is_homepage_request(&state, &headers);
    let homepage_require_auth = if homepage_mode {
        crate::settings::effective_homepage_require_auth(&state)
    } else {
        false
    };
    let homepage_server_name = if homepage_mode {
        let (detected_hostname, _) = crate::settings::get_detected_host();
        Some(crate::settings::effective_server_name(&detected_hostname))
    } else {
        None
    };
    let homepage_deck_url = if homepage_mode {
        crate::proxy::effective_admin_deck_url(&state)
    } else {
        None
    };
    let homepage_url = if !homepage_mode
        && authenticated
        && crate::settings::effective_homepage_enabled(&state)
    {
        crate::settings::effective_homepage_domain(&state).map(|dom| {
            let scheme = if crate::proxy::homepage_host_ssl_active(&state) {
                "https"
            } else {
                "http"
            };
            format!("{scheme}://{dom}")
        })
    } else {
        None
    };
    let login_hostname = if !homepage_mode && crate::settings::effective_login_show_hostname(&state)
    {
        Some(crate::settings::effective_server_name_for_state(&state))
    } else {
        None
    };

    let mut resp = Json(AuthStatus {
        initialized,
        authenticated,
        username,
        role,
        must_change_password,
        default_username: if !homepage_mode && (!authenticated || is_admin) {
            state.config.admin_email.clone()
        } else {
            None
        },
        base_domain: if !homepage_mode && is_admin {
            crate::settings::effective_base_domain(&state)
        } else {
            None
        },
        ssl_email: if !homepage_mode && is_admin {
            crate::settings::effective_ssl_email(&state)
        } else {
            None
        },
        version: state.config.app_version.clone(),
        is_prerelease: crate::update::is_prerelease_version(&state.config.app_version),
        homepage_mode,
        homepage_require_auth,
        homepage_server_name,
        homepage_deck_url,
        homepage_url,
        login_hostname,
        default_page: if !homepage_mode && authenticated {
            crate::settings::effective_default_page(&state)
        } else {
            crate::settings::DEFAULT_PAGE_FALLBACK.to_string()
        },
        app_categories: if (homepage_mode && (!homepage_require_auth || authenticated))
            || (!homepage_mode && authenticated)
        {
            crate::settings::effective_app_categories(&state)
        } else {
            Vec::new()
        },
        not_found_mode: false,
        not_found_title: None,
        not_found_message: None,
        not_found_apps_url: None,
    })
    .into_response();

    if authenticated {
        if let (Some((token, claims)), Some(shared_dom)) = (
            valid_token_claims,
            resolve_shared_cookie_domain(&state, &headers, true),
        ) {
            let remaining = (claims.exp as i64)
                .saturating_sub(Utc::now().timestamp())
                .max(60);
            append_auth_cookies(
                &mut resp,
                &token,
                state.config.cookie_secure || is_https_request(&headers),
                remaining,
                Some(&shared_dom),
            );
        }
    }
    resp
}

pub async fn setup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<AuthPayload>,
) -> Response {
    let username = payload.username.trim();
    if username.len() < 3 || username.len() > 128 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Username must be between 3 and 128 characters." })),
        )
            .into_response();
    }
    if !is_valid_email(username) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "Super-admin account requires a valid email address (used for SSL certificates)."
            })),
        )
            .into_response();
    }
    if payload.password.len() < 8 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Password must be at least 8 characters long." })),
        )
            .into_response();
    }

    match has_any_user(&state) {
        Ok(true) => {
            return (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({ "error": "StackyDeck is already initialized." })),
            )
                .into_response();
        }
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
        Ok(false) => {}
    }

    let hash = match hash_password(&payload.password) {
        Ok(h) => h,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    };

    let now = Utc::now().timestamp();
    {
        let conn = match state.db.lock() {
            Ok(c) => c,
            Err(e) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": e.to_string() })),
                )
                    .into_response();
            }
        };
        if let Err(e) = conn.execute(
            "INSERT INTO users (username, password_hash, role, must_change_password, created_at) VALUES (?1, ?2, 'superadmin', 0, ?3)",
            rusqlite::params![username, hash, now],
        ) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    }

    let _ = crate::authelia::sync_users_file(&state);

    let token = match create_token(username, &state.config.jwt_secret) {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    };

    let mut resp = (
        StatusCode::CREATED,
        Json(serde_json::json!({ "ok": true, "username": username })),
    )
        .into_response();
    let shared_domain = resolve_shared_cookie_domain(&state, &headers, true);
    append_auth_cookies(
        &mut resp,
        &token,
        state.config.cookie_secure || is_https_request(&headers),
        TOKEN_TTL_SECS,
        shared_domain.as_deref(),
    );
    resp
}

pub async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<AuthPayload>,
) -> Response {
    let username = payload.username.trim();
    let stored: Option<(String, String)> = {
        let conn = match state.db.lock() {
            Ok(c) => c,
            Err(e) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": e.to_string() })),
                )
                    .into_response();
            }
        };
        conn.query_row(
            "SELECT username, password_hash FROM users WHERE LOWER(username) = LOWER(?1)",
            [username],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .unwrap_or(None)
    };

    let Some((canonical_username, hash)) = stored else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "Invalid credentials." })),
        )
            .into_response();
    };

    if !verify_password(&payload.password, &hash) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "Invalid credentials." })),
        )
            .into_response();
    }

    let token = match create_token(&canonical_username, &state.config.jwt_secret) {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    };

    let mut resp =
        Json(serde_json::json!({ "ok": true, "username": canonical_username })).into_response();
    let shared_domain = resolve_shared_cookie_domain(&state, &headers, true);
    append_auth_cookies(
        &mut resp,
        &token,
        state.config.cookie_secure || is_https_request(&headers),
        TOKEN_TTL_SECS,
        shared_domain.as_deref(),
    );
    resp
}

pub async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let mut resp = Json(serde_json::json!({ "ok": true })).into_response();
    let shared_domain = resolve_shared_cookie_domain(&state, &headers, false);
    append_auth_cookies(
        &mut resp,
        "",
        state.config.cookie_secure || is_https_request(&headers),
        0,
        shared_domain.as_deref(),
    );
    resp
}

fn validate_new_password(new_password: &str, confirm_password: &str) -> Result<(), &'static str> {
    if new_password.len() < 8 {
        return Err("New password must be at least 8 characters long.");
    }
    if new_password != confirm_password {
        return Err("Passwords do not match.");
    }
    Ok(())
}

pub async fn change_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<ChangePasswordPayload>,
) -> Response {
    let Some((_, claims)) = extract_valid_token_and_claims(&headers, &state.config.jwt_secret)
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "Not authenticated." })),
        )
            .into_response();
    };

    if let Err(msg) = validate_new_password(&payload.new_password, &payload.confirm_password) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": msg })),
        )
            .into_response();
    }

    let user_exists: bool = {
        let conn = state.db.lock().unwrap();
        conn.query_row(
            "SELECT 1 FROM users WHERE LOWER(username) = LOWER(?1)",
            [&claims.sub],
            |_| Ok(()),
        )
        .optional()
        .unwrap_or(None)
        .is_some()
    };

    if !user_exists {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "User not found." })),
        )
            .into_response();
    }

    let new_hash = match hash_password(&payload.new_password) {
        Ok(h) => h,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    };

    let conn = state.db.lock().unwrap();
    if let Err(e) = conn.execute(
        "UPDATE users SET password_hash = ?1, must_change_password = 0 WHERE LOWER(username) = LOWER(?2)",
        rusqlite::params![new_hash, &claims.sub],
    ) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    drop(conn);
    let _ = crate::authelia::sync_users_file(&state);

    Json(serde_json::json!({ "ok": true })).into_response()
}

pub async fn list_users(State(state): State<AppState>) -> Response {
    let conn = match state.db.lock() {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    };
    let mut stmt = match conn.prepare(
        "SELECT id, username, role, must_change_password, created_at FROM users ORDER BY id ASC",
    ) {
        Ok(s) => s,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    };
    let users: Vec<UserInfo> = stmt
        .query_map([], |row| {
            let role_raw: String = row.get(2)?;
            let role = normalize_role(&role_raw).to_string();
            Ok(UserInfo {
                id: row.get(0)?,
                username: row.get(1)?,
                role,
                must_change_password: row.get::<_, i64>(3)? != 0,
                created_at: row.get(4)?,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default();

    Json(users).into_response()
}

pub async fn create_user(
    State(state): State<AppState>,
    Json(payload): Json<CreateUserPayload>,
) -> Response {
    let username = payload.username.trim().to_string();
    if username.len() < 3
        || username.len() > 128
        || username.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "Username must be between 3 and 128 characters without spaces."
            })),
        )
            .into_response();
    }
    if payload.password.len() < 8 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Password must be at least 8 characters long." })),
        )
            .into_response();
    }
    let role = match validate_role(&payload.role) {
        Ok(r) => r,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };

    let hash = match hash_password(&payload.password) {
        Ok(h) => h,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response();
        }
    };

    let must_change = payload.must_change_password.unwrap_or(false);
    let now = Utc::now().timestamp();
    let conn = match state.db.lock() {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    };

    let duplicate: bool = conn
        .query_row(
            "SELECT 1 FROM users WHERE LOWER(username) = LOWER(?1)",
            [&username],
            |_| Ok(()),
        )
        .optional()
        .unwrap_or(None)
        .is_some();
    if duplicate {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": "A user with this username already exists." })),
        )
            .into_response();
    }

    if let Err(e) = conn.execute(
        "INSERT INTO users (username, password_hash, role, must_change_password, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![username, hash, role, if must_change { 1 } else { 0 }, now],
    ) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    let id = conn.last_insert_rowid();
    drop(conn);
    let _ = crate::authelia::sync_users_file(&state);

    (
        StatusCode::CREATED,
        Json(UserInfo {
            id,
            username,
            role: role.to_string(),
            must_change_password: must_change,
            created_at: now,
        }),
    )
        .into_response()
}

pub async fn update_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
    Json(payload): Json<UpdateUserPayload>,
) -> Response {
    let caller_role = extract_valid_token_and_claims(&headers, &state.config.jwt_secret)
        .and_then(|(_, c)| lookup_user_record(&state.db, &c.sub))
        .map(|(_, _, role, _)| role);

    let new_hash = match payload.password.as_deref().filter(|p| !p.is_empty()) {
        Some(pwd) => {
            if pwd.len() < 8 {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": "Password must be at least 8 characters long." })),
                )
                    .into_response();
            }
            match hash_password(pwd) {
                Ok(h) => Some(h),
                Err(e) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(serde_json::json!({ "error": e })),
                    )
                        .into_response();
                }
            }
        }
        None => None,
    };

    let conn = match state.db.lock() {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    };

    let existing: Option<(String, String, bool, i64)> = conn
        .query_row(
            "SELECT username, role, must_change_password, created_at FROM users WHERE id = ?1",
            [id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)? != 0,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()
        .unwrap_or(None);

    let Some((username, current_role_raw, current_must_change, created_at)) = existing else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "User not found." })),
        )
            .into_response();
    };
    let current_role = normalize_role(&current_role_raw);

    if current_role == "superadmin" {
        if let Some(requested_role) = payload.role.as_deref() {
            if !requested_role.trim().eq_ignore_ascii_case("superadmin") {
                return (
                    StatusCode::FORBIDDEN,
                    Json(serde_json::json!({
                        "error": "Super administrator role cannot be changed."
                    })),
                )
                    .into_response();
            }
        }
        if caller_role.as_deref() != Some("superadmin") {
            return (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "error": "Only the super administrator can modify this account."
                })),
            )
                .into_response();
        }
    }

    let new_role = if current_role == "superadmin" {
        Some("superadmin")
    } else {
        match payload.role.as_deref() {
            Some(r) => match validate_role(r) {
                Ok(valid) => Some(valid),
                Err(msg) => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(serde_json::json!({ "error": msg })),
                    )
                        .into_response();
                }
            },
            None => None,
        }
    };

    if let Some(target_role) = new_role {
        if is_admin_role(current_role) && !is_admin_role(target_role) {
            let admins = count_admins(&conn).unwrap_or(1);
            if admins <= 1 {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "error": "Cannot demote the last remaining administrator."
                    })),
                )
                    .into_response();
            }
        }
    }

    let final_role = new_role.unwrap_or(current_role);
    let final_must_change = payload.must_change_password.unwrap_or(current_must_change);

    let res = if let Some(hash) = new_hash {
        conn.execute(
            "UPDATE users SET role = ?1, must_change_password = ?2, password_hash = ?3 WHERE id = ?4",
            rusqlite::params![final_role, if final_must_change { 1 } else { 0 }, hash, id],
        )
    } else {
        conn.execute(
            "UPDATE users SET role = ?1, must_change_password = ?2 WHERE id = ?3",
            rusqlite::params![final_role, if final_must_change { 1 } else { 0 }, id],
        )
    };

    if let Err(e) = res {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    drop(conn);
    let _ = crate::authelia::sync_users_file(&state);

    Json(UserInfo {
        id,
        username,
        role: final_role.to_string(),
        must_change_password: final_must_change,
        created_at,
    })
    .into_response()
}

pub async fn delete_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Response {
    let caller = extract_valid_token_and_claims(&headers, &state.config.jwt_secret)
        .map(|(_, c)| c.sub.to_lowercase());

    let conn = match state.db.lock() {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    };

    let existing: Option<(String, String)> = conn
        .query_row(
            "SELECT username, role FROM users WHERE id = ?1",
            [id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .unwrap_or(None);

    let Some((target_username, target_role)) = existing else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "User not found." })),
        )
            .into_response();
    };

    if normalize_role(&target_role) == "superadmin" {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Super administrator account cannot be deleted." })),
        )
            .into_response();
    }

    if caller.as_deref() == Some(target_username.to_lowercase().as_str()) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "You cannot delete your own account." })),
        )
            .into_response();
    }

    if !target_role.eq_ignore_ascii_case("user") && count_admins(&conn).unwrap_or(1) <= 1 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Cannot delete the last remaining administrator." })),
        )
            .into_response();
    }

    if let Err(e) = conn.execute("DELETE FROM users WHERE id = ?1", [id]) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response();
    }
    drop(conn);
    let _ = crate::authelia::sync_users_file(&state);

    Json(serde_json::json!({ "ok": true })).into_response()
}

pub async fn require_auth(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let authorized = extract_valid_token_and_claims(req.headers(), &state.config.jwt_secret)
        .and_then(|(_, c)| lookup_user_record(&state.db, &c.sub))
        .is_some();

    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "Authentication required." })),
        )
            .into_response();
    }
    next.run(req).await
}

pub async fn require_admin(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let user = extract_valid_token_and_claims(req.headers(), &state.config.jwt_secret)
        .and_then(|(_, c)| lookup_user_record(&state.db, &c.sub));

    let Some((_id, _username, role, _must_change)) = user else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "Authentication required." })),
        )
            .into_response();
    };
    if !is_admin_role(&role) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Administrator privileges required." })),
        )
            .into_response();
    }
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::db;
    use std::path::PathBuf;
    use std::sync::Arc;
    use tokio::sync::{broadcast, RwLock};

    fn test_state(email: Option<&str>, password: Option<&str>) -> AppState {
        let cfg = Config {
            listen_addr: "127.0.0.1:0".to_string(),
            data_dir: PathBuf::from("/tmp"),
            stacks_dir: PathBuf::from("/tmp"),
            configs_dir: PathBuf::from("/tmp"),
            data_root_dir: PathBuf::from("/tmp"),
            nginx_conf_dir: PathBuf::from("/tmp"),
            letsencrypt_dir: PathBuf::from("/tmp"),
            nginx_container: "nginx".to_string(),
            certbot_container: "certbot".to_string(),
            app_version: "0.1.0".to_string(),
            github_repo: "abobier/stackydeck".to_string(),
            admin_domain: None,
            admin_email: email.map(|s| s.to_string()),
            admin_password: password.map(|s| s.to_string()),
            jwt_secret: "0123456789abcdef0123456789abcdef".to_string(),
            cookie_secure: false,
            metrics_interval_secs: 5,
            metrics_retention_hours: 168,
        };
        let db_pool = db::init_db(std::path::Path::new(":memory:")).expect("in-memory db");
        let (metrics_tx, _) = broadcast::channel(4);
        AppState {
            config: cfg,
            db: db_pool,
            docker: None,
            latest_metrics: Arc::new(RwLock::new(None)),
            metrics_tx,
            update_cache: Arc::new(RwLock::new(None)),
        }
    }

    #[test]
    fn bootstrap_admin_user_creates_once_and_does_not_overwrite() {
        let state = test_state(Some("Admin@Example.BE"), Some("InitialPass12345"));
        bootstrap_admin_user(&state);

        let (username, hash, must_change): (String, String, i64) = {
            let conn = state.db.lock().unwrap();
            conn.query_row(
                "SELECT username, password_hash, must_change_password FROM users LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("admin user should exist")
        };
        assert_eq!(username, "admin@example.be");
        assert_eq!(must_change, 1);
        assert!(verify_password("InitialPass12345", &hash));

        // Update password and clear flag, then re-run bootstrap with a different password
        let updated_hash = hash_password("NewStrongPass999").unwrap();
        {
            let conn = state.db.lock().unwrap();
            conn.execute(
                "UPDATE users SET password_hash = ?1, must_change_password = 0 WHERE username = ?2",
                rusqlite::params![updated_hash, username],
            )
            .unwrap();
        }

        let mut state_new_env = state.clone();
        state_new_env.config.admin_password = Some("DifferentBootPass1".to_string());
        bootstrap_admin_user(&state_new_env);

        let (count, final_hash, final_flag): (i64, String, i64) = {
            let conn = state.db.lock().unwrap();
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))
                .unwrap();
            let (h, f): (String, i64) = conn
                .query_row(
                    "SELECT password_hash, must_change_password FROM users LIMIT 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            (count, h, f)
        };
        assert_eq!(count, 1);
        assert_eq!(final_flag, 0);
        assert!(verify_password("NewStrongPass999", &final_hash));
        assert!(!verify_password("DifferentBootPass1", &final_hash));
    }

    #[test]
    fn reset_admin_user_replaces_existing_account() {
        let state = test_state(Some("old@example.com"), Some("OldPassword123"));
        bootstrap_admin_user(&state);

        let updated =
            reset_admin_user(&state.db, "NewAdmin@Example.com", "FreshPass987654")
                .expect("reset should succeed");
        assert_eq!(updated, "newadmin@example.com");

        let (count, username, hash, must_change): (i64, String, String, i64) = {
            let conn = state.db.lock().unwrap();
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))
                .unwrap();
            let (u, h, f): (String, String, i64) = conn
                .query_row(
                    "SELECT username, password_hash, must_change_password FROM users LIMIT 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            (count, u, h, f)
        };
        assert_eq!(count, 1);
        assert_eq!(username, "newadmin@example.com");
        assert_eq!(must_change, 1);
        assert!(verify_password("FreshPass987654", &hash));
        assert!(!verify_password("OldPassword123", &hash));
    }

    #[tokio::test]
    async fn change_password_validates_confirmation_without_current_password() {
        let state = test_state(Some("admin@example.com"), Some("InitialPass12345"));
        bootstrap_admin_user(&state);
        let token = create_token("admin@example.com", &state.config.jwt_secret).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );

        // Short password rejected
        let resp_short = change_password(
            State(state.clone()),
            headers.clone(),
            Json(ChangePasswordPayload {
                new_password: "short".to_string(),
                confirm_password: "short".to_string(),
            }),
        )
        .await;
        assert_eq!(resp_short.status(), StatusCode::BAD_REQUEST);

        // Mismatch rejected
        let resp_mismatch = change_password(
            State(state.clone()),
            headers.clone(),
            Json(ChangePasswordPayload {
                new_password: "NewStrongPassword1".to_string(),
                confirm_password: "NewStrongPassword2".to_string(),
            }),
        )
        .await;
        assert_eq!(resp_mismatch.status(), StatusCode::BAD_REQUEST);

        // Matching password succeeds and clears must_change_password
        let resp_ok = change_password(
            State(state.clone()),
            headers,
            Json(ChangePasswordPayload {
                new_password: "NewStrongPassword1".to_string(),
                confirm_password: "NewStrongPassword1".to_string(),
            }),
        )
        .await;
        assert_eq!(resp_ok.status(), StatusCode::OK);

        let (hash, must_change): (String, i64) = {
            let conn = state.db.lock().unwrap();
            conn.query_row(
                "SELECT password_hash, must_change_password FROM users WHERE username = 'admin@example.com'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
        };
        assert_eq!(must_change, 0);
        assert!(verify_password("NewStrongPassword1", &hash));
    }

    #[tokio::test]
    async fn creates_updates_and_protects_last_admin_user() {
        let state = test_state(Some("admin@example.com"), Some("InitialPass12345"));
        bootstrap_admin_user(&state);
        let (admin_id, _name, admin_role, _) =
            lookup_user_record(&state.db, "admin@example.com").unwrap();
        assert_eq!(admin_role, "superadmin");

        let admin_token = create_token("admin@example.com", &state.config.jwt_secret).unwrap();
        let mut admin_headers = HeaderMap::new();
        admin_headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {admin_token}")).unwrap(),
        );

        // Cannot create another superadmin via API
        let create_sa = create_user(
            State(state.clone()),
            Json(CreateUserPayload {
                username: "other-sa@example.com".to_string(),
                password: "StrongPassword1".to_string(),
                role: "superadmin".to_string(),
                must_change_password: None,
            }),
        )
        .await;
        assert_eq!(create_sa.status(), StatusCode::BAD_REQUEST);

        // Cannot change superadmin role
        let demote_sa = update_user(
            State(state.clone()),
            admin_headers.clone(),
            Path(admin_id),
            Json(UpdateUserPayload {
                role: Some("admin".to_string()),
                password: None,
                must_change_password: None,
            }),
        )
        .await;
        assert_eq!(demote_sa.status(), StatusCode::FORBIDDEN);

        // Cannot delete superadmin account
        let self_del = delete_user(State(state.clone()), admin_headers.clone(), Path(admin_id)).await;
        assert_eq!(self_del.status(), StatusCode::FORBIDDEN);

        // Create a standard user
        let created = create_user(
            State(state.clone()),
            Json(CreateUserPayload {
                username: "viewer@example.com".to_string(),
                password: "ViewerPassword1".to_string(),
                role: "user".to_string(),
                must_change_password: Some(true),
            }),
        )
        .await;
        assert_eq!(created.status(), StatusCode::CREATED);

        // Duplicate rejected
        let dup = create_user(
            State(state.clone()),
            Json(CreateUserPayload {
                username: "VIEWER@example.com".to_string(),
                password: "ViewerPassword2".to_string(),
                role: "user".to_string(),
                must_change_password: None,
            }),
        )
        .await;
        assert_eq!(dup.status(), StatusCode::CONFLICT);

        let viewer_id = lookup_user_record(&state.db, "viewer@example.com").unwrap().0;

        // Promote viewer to admin
        let promoted = update_user(
            State(state.clone()),
            admin_headers.clone(),
            Path(viewer_id),
            Json(UpdateUserPayload {
                role: Some("admin".to_string()),
                password: None,
                must_change_password: None,
            }),
        )
        .await;
        assert_eq!(promoted.status(), StatusCode::OK);
        assert_eq!(
            lookup_user_record(&state.db, "viewer@example.com").unwrap().2,
            "admin"
        );

        // Regular admin cannot delete or reset superadmin password
        let viewer_token = create_token("viewer@example.com", &state.config.jwt_secret).unwrap();
        let mut viewer_headers = HeaderMap::new();
        viewer_headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {viewer_token}")).unwrap(),
        );
        let admin_del_sa =
            delete_user(State(state.clone()), viewer_headers.clone(), Path(admin_id)).await;
        assert_eq!(admin_del_sa.status(), StatusCode::FORBIDDEN);
        let admin_pwd_sa = update_user(
            State(state.clone()),
            viewer_headers,
            Path(admin_id),
            Json(UpdateUserPayload {
                role: None,
                password: Some("HackedPassword1".to_string()),
                must_change_password: None,
            }),
        )
        .await;
        assert_eq!(admin_pwd_sa.status(), StatusCode::FORBIDDEN);

        // Superadmin can demote and delete regular admin/user
        let demoted = update_user(
            State(state.clone()),
            admin_headers.clone(),
            Path(viewer_id),
            Json(UpdateUserPayload {
                role: Some("user".to_string()),
                password: Some("NewViewerPass99".to_string()),
                must_change_password: Some(false),
            }),
        )
        .await;
        assert_eq!(demoted.status(), StatusCode::OK);

        let deleted = delete_user(State(state.clone()), admin_headers, Path(viewer_id)).await;
        assert_eq!(deleted.status(), StatusCode::OK);
        assert!(lookup_user_record(&state.db, "viewer@example.com").is_none());
    }

    #[test]
    fn extracts_normalized_request_host_from_headers() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, HeaderValue::from_static("Home.Example.BE:443"));
        assert_eq!(extract_request_host(&h).as_deref(), Some("home.example.be"));

        h.insert(
            "x-forwarded-host",
            HeaderValue::from_static("apps.example.be:8443, deck.example.be"),
        );
        assert_eq!(extract_request_host(&h).as_deref(), Some("apps.example.be"));

        let mut h_bare = HeaderMap::new();
        h_bare.insert(header::HOST, HeaderValue::from_static("home.example.be"));
        assert_eq!(
            extract_request_host(&h_bare).as_deref(),
            Some("home.example.be")
        );

        let mut h_v6 = HeaderMap::new();
        h_v6.insert(header::HOST, HeaderValue::from_static("[::1]:3001"));
        assert_eq!(extract_request_host(&h_v6).as_deref(), Some("[::1]"));
    }

    #[test]
    fn homepage_api_allowlist_blocks_admin_and_control_routes() {
        for require_auth in [false, true] {
            assert!(is_allowed_homepage_api_request(
                &Method::GET,
                "/api/auth/status",
                require_auth
            ));
            assert!(is_allowed_homepage_api_request(
                &Method::HEAD,
                "/api/homepage/apps",
                require_auth
            ));
            assert!(is_allowed_homepage_api_request(
                &Method::POST,
                "/api/auth/logout",
                require_auth
            ));
        }

        // Login only allowed when homepage authentication is enabled
        assert!(!is_allowed_homepage_api_request(
            &Method::POST,
            "/api/auth/login",
            false
        ));
        assert!(is_allowed_homepage_api_request(
            &Method::POST,
            "/api/auth/login",
            true
        ));

        // Admin, setup, container, stack, and WebSocket endpoints are always blocked
        for path in [
            "/api/settings",
            "/api/containers",
            "/api/apps",
            "/api/auth/setup",
            "/api/auth/password",
            "/api/ws/metrics",
            "/api/stacks/foo/action",
        ] {
            assert!(!is_allowed_homepage_api_request(&Method::GET, path, true));
            assert!(!is_allowed_homepage_api_request(&Method::POST, path, true));
            assert!(!is_allowed_homepage_api_request(&Method::GET, path, false));
        }
    }

    #[test]
    fn shared_cookie_format_and_multi_cookie_extraction() {
        assert!(host_matches_domain("deck.example.be", "example.be"));
        assert!(host_matches_domain("home.example.be", "example.be"));
        assert!(host_matches_domain("example.be", "example.be"));
        assert!(!host_matches_domain("evil-example.be", "example.be"));

        let shared = build_auth_cookie("tok123", true, 3600, Some("example.be"));
        assert!(shared.contains("Domain=example.be"));
        assert!(shared.contains("Max-Age=3600"));
        assert!(shared.contains("; Secure"));

        let host_only = build_auth_cookie("tok123", false, 3600, None);
        assert!(!host_only.contains("Domain="));
        assert!(!host_only.contains("; Secure"));

        let secret = "0123456789abcdef0123456789abcdef";
        let valid_jwt = create_token("owner@example.be", secret).unwrap();
        let mut h = HeaderMap::new();
        h.insert(
            header::COOKIE,
            HeaderValue::from_str(&format!(
                "stackydeck_token=; stackydeck_token=invalid; stackydeck_token={valid_jwt}"
            ))
            .unwrap(),
        );
        let (tok, claims) = extract_valid_token_and_claims(&h, secret).unwrap();
        assert_eq!(tok, valid_jwt);
        assert_eq!(claims.sub, "owner@example.be");
    }

    #[test]
    fn validates_superadmin_email_properly() {
        assert!(is_valid_email("owner@example.be"));
        assert!(is_valid_email("  admin.user+ssl@sub.domain.org  "));
        assert!(!is_valid_email("alice"));
        assert!(!is_valid_email("alice@localhost"));
        assert!(!is_valid_email("bad email@example.be"));
        assert!(!is_valid_email(""));
    }
}
