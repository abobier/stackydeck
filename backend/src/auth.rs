use crate::state::AppState;
use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

const COOKIE_NAME: &str = "vpsdeck_token";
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
    pub must_change_password: bool,
    pub default_username: Option<String>,
    pub base_domain: Option<String>,
    pub ssl_email: Option<String>,
    pub version: String,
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
            return Some(token.trim().to_string());
        }
    }
    if let Some(cookie_hdr) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) {
        for part in cookie_hdr.split(';') {
            let trimmed = part.trim();
            if let Some(val) = trimmed.strip_prefix(&format!("{COOKIE_NAME}=")) {
                return Some(val.to_string());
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

fn build_auth_cookie(token: &str, secure: bool, clear: bool) -> String {
    let max_age = if clear { 0 } else { TOKEN_TTL_SECS };
    let val = if clear { "" } else { token };
    let sec = if secure { "; Secure" } else { "" };
    format!("{COOKIE_NAME}={val}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{sec}")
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
        "INSERT INTO users (username, password_hash, must_change_password, created_at) VALUES (?1, ?2, 1, ?3)",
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
        tracing::warn!("Invalid VPSDECK_ADMIN_EMAIL ignored for default admin account creation.");
        return;
    }
    if password.len() < 8 {
        tracing::warn!(
            "VPSDECK_ADMIN_PASSWORD too short (< 8 characters) ignored for default admin account creation."
        );
        return;
    }

    let hash = match hash_password(password) {
        Ok(h) => h,
        Err(e) => {
            tracing::warn!("Failed to hash VPSDECK_ADMIN_PASSWORD: {e}");
            return;
        }
    };

    let now = Utc::now().timestamp();
    let Ok(conn) = state.db.lock() else {
        return;
    };
    match conn.execute(
        "INSERT INTO users (username, password_hash, must_change_password, created_at) VALUES (?1, ?2, 1, ?3)",
        rusqlite::params![username, hash, now],
    ) {
        Ok(_) => {
            tracing::info!("Default administrator account created for {username} (change password after signing in).");
        }
        Err(e) => {
            tracing::warn!("Failed to create default administrator account: {e}");
        }
    }
}

pub async fn status(State(state): State<AppState>, headers: HeaderMap) -> impl IntoResponse {
    let initialized = has_any_user(&state).unwrap_or(false);
    let claims = extract_token_from_headers(&headers)
        .and_then(|t| verify_token(&t, &state.config.jwt_secret));

    let must_change_password = match &claims {
        Some(c) => state
            .db
            .lock()
            .ok()
            .and_then(|conn| {
                conn.query_row(
                    "SELECT must_change_password FROM users WHERE LOWER(username) = LOWER(?1)",
                    [&c.sub],
                    |row| row.get::<_, i64>(0),
                )
                .optional()
                .ok()
                .flatten()
            })
            .map(|v| v != 0)
            .unwrap_or(false),
        None => false,
    };

    Json(AuthStatus {
        initialized,
        authenticated: claims.is_some(),
        username: claims.map(|c| c.sub),
        must_change_password,
        default_username: state.config.admin_email.clone(),
        base_domain: crate::settings::effective_base_domain(&state),
        ssl_email: crate::settings::effective_ssl_email(&state),
        version: state.config.app_version.clone(),
    })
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
                Json(serde_json::json!({ "error": "VpsDeck is already initialized." })),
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
            "INSERT INTO users (username, password_hash, must_change_password, created_at) VALUES (?1, ?2, 0, ?3)",
            rusqlite::params![username, hash, now],
        ) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    }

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
    let cookie = build_auth_cookie(
        &token,
        state.config.cookie_secure || is_https_request(&headers),
        false,
    );
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(header::SET_COOKIE, val);
    }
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
    let cookie = build_auth_cookie(
        &token,
        state.config.cookie_secure || is_https_request(&headers),
        false,
    );
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(header::SET_COOKIE, val);
    }
    resp
}

pub async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let mut resp = Json(serde_json::json!({ "ok": true })).into_response();
    let cookie = build_auth_cookie(
        "",
        state.config.cookie_secure || is_https_request(&headers),
        true,
    );
    if let Ok(val) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(header::SET_COOKIE, val);
    }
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
    let Some(claims) = extract_token_from_headers(&headers)
        .and_then(|t| verify_token(&t, &state.config.jwt_secret))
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

    Json(serde_json::json!({ "ok": true })).into_response()
}

pub async fn require_auth(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let authorized = extract_token_from_headers(req.headers())
        .and_then(|t| verify_token(&t, &state.config.jwt_secret))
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
            github_repo: "abobier/vpsdeck".to_string(),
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
}
