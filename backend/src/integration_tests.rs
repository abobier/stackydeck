use crate::build_app;
use crate::config::Config;
use crate::db;
use crate::state::AppState;
use axum::body::Body;
use axum::http::{header, HeaderMap, Method, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, RwLock};
use tower::ServiceExt;

static TEMP_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempTestDir {
    root: PathBuf,
    data_dir: PathBuf,
    stacks_dir: PathBuf,
    configs_dir: PathBuf,
    data_root_dir: PathBuf,
    nginx_conf_dir: PathBuf,
    letsencrypt_dir: PathBuf,
}

impl TempTestDir {
    fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let seq = TEMP_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!("stackydeck_it_{prefix}_{nanos}_{seq}"));
        let data_dir = root.join("data");
        let stacks_dir = root.join("stacks");
        let configs_dir = root.join("configs");
        let data_root_dir = root.join("app_data");
        let nginx_conf_dir = root.join("nginx_conf");
        let letsencrypt_dir = root.join("letsencrypt");
        for dir in [
            &data_dir,
            &stacks_dir,
            &configs_dir,
            &data_root_dir,
            &nginx_conf_dir,
            &letsencrypt_dir,
        ] {
            fs::create_dir_all(dir).expect("create temp test dir");
        }
        Self {
            root,
            data_dir,
            stacks_dir,
            configs_dir,
            data_root_dir,
            nginx_conf_dir,
            letsencrypt_dir,
        }
    }
}

impl Drop for TempTestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn test_app(prefix: &str) -> (Router, AppState, TempTestDir) {
    let dirs = TempTestDir::new(prefix);
    let cfg = Config {
        listen_addr: "127.0.0.1:0".to_string(),
        data_dir: dirs.data_dir.clone(),
        stacks_dir: dirs.stacks_dir.clone(),
        configs_dir: dirs.configs_dir.clone(),
        data_root_dir: dirs.data_root_dir.clone(),
        nginx_conf_dir: dirs.nginx_conf_dir.clone(),
        letsencrypt_dir: dirs.letsencrypt_dir.clone(),
        nginx_container: "stackydeck-nginx-test".to_string(),
        certbot_container: "stackydeck-certbot-test".to_string(),
        app_version: "0.4.5".to_string(),
        github_repo: "abobier/stackydeck".to_string(),
        admin_domain: Some("deck.example.be".to_string()),
        admin_email: Some("admin@example.be".to_string()),
        admin_password: None,
        jwt_secret: "0123456789abcdef0123456789abcdef".to_string(),
        cookie_secure: false,
        metrics_interval_secs: 5,
        metrics_retention_hours: 168,
    };
    let db_pool = db::init_db(Path::new(":memory:")).expect("in-memory db");
    let (metrics_tx, _) = broadcast::channel(8);
    let state = AppState {
        config: cfg,
        db: db_pool,
        docker: None,
        latest_metrics: Arc::new(RwLock::new(None)),
        metrics_tx,
        update_cache: Arc::new(RwLock::new(None)),
    };
    let app = build_app(state.clone());
    (app, state, dirs)
}

async fn send_req(
    app: &Router,
    method: Method,
    uri: &str,
    cookie: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(c) = cookie {
        builder = builder.header(header::COOKIE, c);
    }
    let req = if let Some(payload) = body {
        builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };

    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let json_val = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, headers, json_val)
}

fn extract_session_cookie(headers: &HeaderMap) -> Option<String> {
    for val in headers.get_all(header::SET_COOKIE) {
        if let Ok(s) = val.to_str() {
            if let Some(pair) = s.split(';').next() {
                if pair.trim().starts_with("stackydeck_token=") {
                    return Some(pair.trim().to_string());
                }
            }
        }
    }
    None
}

async fn setup_superadmin(app: &Router) -> String {
    let (status, headers, _) = send_req(
        app,
        Method::POST,
        "/api/auth/setup",
        None,
        Some(json!({
            "username": "owner@example.be",
            "password": "SuperStrongPassword1"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    extract_session_cookie(&headers).expect("setup should return session cookie")
}

async fn login_cookie(app: &Router, username: &str, password: &str) -> String {
    let (status, headers, _) = send_req(
        app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": username,
            "password": password
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    extract_session_cookie(&headers).expect("login should return session cookie")
}

#[tokio::test]
async fn auth_setup_login_password_change_and_logout_flow() {
    let (app, _state, _dirs) = test_app("auth_flow");

    let (st, _, status_body) = send_req(&app, Method::GET, "/api/auth/status", None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(status_body["initialized"], false);
    assert_eq!(status_body["authenticated"], false);

    // Protected routes reject unauthenticated calls
    for path in ["/api/settings", "/api/stacks", "/api/apps"] {
        let (st, _, _) = send_req(&app, Method::GET, path, None, None).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED, "expected 401 for {path}");
    }

    // Initial setup succeeds and issues cookie
    let cookie = setup_superadmin(&app).await;

    // Second setup attempt is rejected
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/auth/setup",
        None,
        Some(json!({
            "username": "attacker@example.be",
            "password": "AttackerPassword123"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Wrong password rejected
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "owner@example.be",
            "password": "WrongPassword999"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Valid login succeeds
    let (st, headers, _) = send_req(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "owner@example.be",
            "password": "SuperStrongPassword1"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(extract_session_cookie(&headers).is_some());

    // Change password succeeds
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/auth/password",
        Some(&cookie),
        Some(json!({
            "new_password": "BrandNewPassword2027",
            "confirm_password": "BrandNewPassword2027"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Status reflects authenticated superadmin and must_change_password = false
    let (st, _, me) = send_req(&app, Method::GET, "/api/auth/status", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(me["authenticated"], true);
    assert_eq!(me["role"], "superadmin");
    assert_eq!(me["must_change_password"], false);

    // Old password no longer works, new password works
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/auth/login",
        None,
        Some(json!({
            "username": "owner@example.be",
            "password": "SuperStrongPassword1"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let _ = login_cookie(&app, "owner@example.be", "BrandNewPassword2027").await;

    // Logout clears session cookie
    let (st, headers, _) = send_req(&app, Method::POST, "/api/auth/logout", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    let set_cookie = headers
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(set_cookie.contains("stackydeck_token="));
    assert!(set_cookie.contains("Max-Age=0") || set_cookie.contains("Expires="));
}

#[tokio::test]
async fn rbac_enforces_superadmin_admin_and_user_boundaries() {
    let (app, _state, _dirs) = test_app("rbac");
    let sa_cookie = setup_superadmin(&app).await;

    // Fetch superadmin ID
    let (st, _, users_list) = send_req(&app, Method::GET, "/api/users", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    let sa_id = users_list[0]["id"].as_i64().expect("superadmin id");

    // Superadmin creates a standard user and a regular admin
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({
            "username": "viewer@example.be",
            "password": "ViewerPassword123",
            "role": "user"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({
            "username": "ops@example.be",
            "password": "OpsAdminPassword123",
            "role": "admin"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let user_cookie = login_cookie(&app, "viewer@example.be", "ViewerPassword123").await;
    let admin_cookie = login_cookie(&app, "ops@example.be", "OpsAdminPassword123").await;

    // Standard user can read apps, metrics, security stats, host updates, and change own password
    for allowed in [
        "/api/apps",
        "/api/metrics/current",
        "/api/security/stats",
        "/api/system/host-updates",
    ] {
        let (st, _, _) = send_req(&app, Method::GET, allowed, Some(&user_cookie), None).await;
        assert_eq!(st, StatusCode::OK, "expected 200 for user on {allowed}");
    }
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/auth/password",
        Some(&user_cookie),
        Some(json!({
            "new_password": "ViewerPassword456",
            "confirm_password": "ViewerPassword456"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Standard user is blocked from admin endpoints
    for forbidden in ["/api/settings", "/api/stacks", "/api/users", "/api/proxy/hosts"] {
        let (st, _, _) = send_req(&app, Method::GET, forbidden, Some(&user_cookie), None).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "expected 403 for user on {forbidden}");
    }
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/apps",
        Some(&user_cookie),
        Some(json!({ "display_name": "Blocked App" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Regular admin can read settings and users, but cannot modify or delete superadmin
    let (st, _, _) = send_req(&app, Method::GET, "/api/settings", Some(&admin_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_req(&app, Method::GET, "/api/users", Some(&admin_cookie), None).await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        &format!("/api/users/{sa_id}"),
        Some(&admin_cookie),
        Some(json!({ "role": "user" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        &format!("/api/users/{sa_id}"),
        Some(&admin_cookie),
        Some(json!({ "password": "HackedPassword123" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _, _) = send_req(
        &app,
        Method::DELETE,
        &format!("/api/users/{sa_id}"),
        Some(&admin_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn stacks_crud_parse_wizard_and_system_stack_protection() {
    let (app, _state, dirs) = test_app("stacks_crud");
    let cookie = setup_superadmin(&app).await;

    let (st, _, list) = send_req(&app, Method::GET, "/api/stacks", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list.as_array().unwrap().len(), 0);

    let compose_yaml = r#"services:
  web:
    image: nginx:alpine
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:80"
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost"]
    networks:
      - default
      - stackydeck-net
networks:
  stackydeck-net:
    external: true
"#;

    // Invalid YAML rejected
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks",
        Some(&cookie),
        Some(json!({
            "name": "bad-yaml",
            "compose_yaml": "services:\n  web:\n    image: [unclosed",
            "deploy": false,
            "proxy": { "enabled": false }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Protected system stack rejected
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks",
        Some(&cookie),
        Some(json!({
            "name": "stackydeck",
            "compose_yaml": compose_yaml,
            "deploy": false,
            "proxy": { "enabled": false }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Create stack
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks",
        Some(&cookie),
        Some(json!({
            "name": "demo",
            "compose_yaml": compose_yaml,
            "env_content": "APP_ENV=staging\n",
            "deploy": false,
            "proxy": { "enabled": false }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert!(dirs.stacks_dir.join("demo/compose.yaml").is_file());
    assert!(dirs.stacks_dir.join("demo/.env").is_file());

    // Duplicate stack rejected
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks",
        Some(&cookie),
        Some(json!({
            "name": "demo",
            "compose_yaml": compose_yaml,
            "deploy": false,
            "proxy": { "enabled": false }
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // Read stack back
    let (st, _, detail) = send_req(&app, Method::GET, "/api/stacks/demo", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(detail["name"], "demo");
    assert_eq!(detail["env_content"], "APP_ENV=staging\n");

    // Parse for wizard preserves healthcheck
    let (st, _, parsed) = send_req(
        &app,
        Method::POST,
        "/api/stacks/parse-wizard",
        Some(&cookie),
        Some(json!({ "compose_yaml": compose_yaml })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(parsed["services"][0]["name"], "web");
    assert_eq!(parsed["services"][0]["attach_proxy_net"], true);
    assert!(parsed["services"][0]["extra_yaml"]
        .as_str()
        .unwrap_or("")
        .contains("healthcheck:"));

    // Update stack files on disk
    let updated_yaml = "services:\n  web:\n    image: nginx:1.27-alpine\n";
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/stacks/demo",
        Some(&cookie),
        Some(json!({
            "compose_yaml": updated_yaml,
            "env_content": "APP_ENV=production\n"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        fs::read_to_string(dirs.stacks_dir.join("demo/compose.yaml")).unwrap(),
        updated_yaml
    );
    assert_eq!(
        fs::read_to_string(dirs.stacks_dir.join("demo/.env")).unwrap(),
        "APP_ENV=production\n"
    );

    // Delete stack removes directory and returns 404 on subsequent GET
    let (st, _, _) = send_req(&app, Method::DELETE, "/api/stacks/demo", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!dirs.stacks_dir.join("demo").exists());
    let (st, _, _) = send_req(&app, Method::GET, "/api/stacks/demo", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn settings_storage_mode_and_global_env_materialization() {
    let (app, _state, dirs) = test_app("settings_env");
    let cookie = setup_superadmin(&app).await;

    // Default storage mode is unified with CONFIGS_DIR & DATA_DIR omitted from detected_env
    let (st, _, initial) = send_req(&app, Method::GET, "/api/settings", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(initial["storage_mode"], "unified");
    assert_eq!(initial["stack_logs_refresh_secs"], 10);
    assert!(initial["detected_env"]["configs_dir"].is_null());
    assert!(initial["detected_env"]["data_dir"].is_null());

    // Invalid stack_logs_refresh_secs rejected
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "stack_logs_refresh_secs": 1 })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Valid stack_logs_refresh_secs persisted (30s and 0 manual)
    let (st, _, upd30) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "stack_logs_refresh_secs": 30 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(upd30["stack_logs_refresh_secs"], 30);

    let (st, _, upd0) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "stack_logs_refresh_secs": 0 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(upd0["stack_logs_refresh_secs"], 0);

    // Invalid storage_mode rejected
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "storage_mode": "invalid" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Switch to separate mode and persist custom global_env
    let cfg_path = dirs.stacks_dir.join("configs").to_string_lossy().to_string();
    let data_path = dirs.stacks_dir.join("data").to_string_lossy().to_string();
    let (st, _, sep) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({
            "storage_mode": "separate",
            "configs_dir": cfg_path,
            "data_dir": data_path,
            "global_env": "CUSTOM_KEY=42\n"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sep["storage_mode"], "separate");
    assert_eq!(sep["detected_env"]["configs_dir"], cfg_path);
    assert_eq!(sep["detected_env"]["data_dir"], data_path);

    let env_sep = fs::read_to_string(dirs.data_dir.join("global.env")).expect("global.env written");
    assert!(env_sep.contains("STACKS_DIR="));
    assert!(env_sep.contains(&format!("CONFIGS_DIR={cfg_path}\n")));
    assert!(env_sep.contains(&format!("DATA_DIR={data_path}\n")));
    assert!(env_sep.contains("CUSTOM_KEY=42\n"));

    // Switch back to unified mode: omits CONFIGS_DIR & DATA_DIR, keeps STACKS_DIR & CUSTOM_KEY
    let (st, _, uni) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "storage_mode": "unified" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(uni["storage_mode"], "unified");
    assert!(uni["detected_env"]["configs_dir"].is_null());
    assert!(uni["detected_env"]["data_dir"].is_null());

    // include_prereleases defaults to false and persists true/false
    assert_eq!(uni["include_prereleases"], false);
    let (st, _, pre_on) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "include_prereleases": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pre_on["include_prereleases"], true);

    let (st, _, pre_off) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "include_prereleases": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pre_off["include_prereleases"], false);

    // login_show_hostname defaults to false and controls unauthenticated /api/auth/status login_hostname
    assert_eq!(uni["login_show_hostname"], false);
    let (st, _, status_off) = send_req(&app, Method::GET, "/api/auth/status", None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(status_off["login_hostname"].is_null());

    let (st, _, host_on) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "server_name": "my-deck-node", "login_show_hostname": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(host_on["login_show_hostname"], true);
    let (st, _, status_on) = send_req(&app, Method::GET, "/api/auth/status", None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(status_on["login_hostname"], "my-deck-node");

    let (st, _, host_off) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "login_show_hostname": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(host_off["login_show_hostname"], false);
    let (st, _, status_back_off) =
        send_req(&app, Method::GET, "/api/auth/status", None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(status_back_off["login_hostname"].is_null());

    let env_uni = fs::read_to_string(dirs.data_dir.join("global.env")).expect("global.env updated");
    assert!(env_uni.contains("STACKS_DIR="));
    assert!(!env_uni.contains("CONFIGS_DIR="));
    assert!(!env_uni.contains("DATA_DIR="));
    assert!(env_uni.contains("CUSTOM_KEY=42\n"));
}

#[tokio::test]
async fn proxy_hosts_crud_nginx_files_and_protected_host_guard() {
    let (app, _state, dirs) = test_app("proxy_crud");
    let cookie = setup_superadmin(&app).await;

    // Create normal proxy host
    let (st, _, created) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts",
        Some(&cookie),
        Some(json!({
            "domains": ["app.example.be"],
            "forward_host": "my-app",
            "forward_port": 8080,
            "websockets": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(created["fail2ban_enabled"], false);
    let host_id = created["id"].as_i64().expect("host id");
    let conf_file = dirs.nginx_conf_dir.join(format!("stackydeck-host-{host_id}.conf"));
    assert!(conf_file.is_file(), "expected nginx conf file to be created");
    let initial_conf = fs::read_to_string(&conf_file).unwrap();
    assert!(!initial_conf.contains("fail2ban-access.log"));

    // List hosts
    let (st, _, hosts) = send_req(&app, Method::GET, "/api/proxy/hosts", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hosts.as_array().unwrap().len(), 1);

    // Update host (including enabling Fail2ban access logging)
    let (st, _, updated) = send_req(
        &app,
        Method::PUT,
        &format!("/api/proxy/hosts/{host_id}"),
        Some(&cookie),
        Some(json!({
            "domains": ["app2.example.be"],
            "forward_host": "my-app",
            "forward_port": 9090,
            "fail2ban_enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(updated["forward_port"], 9090);
    assert_eq!(updated["fail2ban_enabled"], true);
    let conf_content = fs::read_to_string(&conf_file).unwrap();
    assert!(conf_content.contains("app2.example.be"));
    assert!(conf_content.contains("my-app:9090"));
    assert!(conf_content.contains("access_log /var/log/nginx/fail2ban-access.log;"));

    // Fail2ban info endpoint reports enabled host count & log path
    let (st, _, f2b_info) =
        send_req(&app, Method::GET, "/api/proxy/fail2ban-info", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(f2b_info["enabled_hosts_count"], 1);
    assert_eq!(
        f2b_info["log_file_path"],
        "/var/log/stackydeck-nginx/fail2ban-access.log"
    );

    // Delete host removes row and nginx file
    let (st, _, _) = send_req(
        &app,
        Method::DELETE,
        &format!("/api/proxy/hosts/{host_id}"),
        Some(&cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!conf_file.exists());

    // Protected StackyDeck host allows PUT but rejects DELETE
    let (st, _, protected) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts",
        Some(&cookie),
        Some(json!({
            "domains": ["deck.example.be"],
            "forward_host": "stackydeck",
            "forward_port": 3001
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(protected["is_protected"], true);
    let protected_id = protected["id"].as_i64().unwrap();

    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        &format!("/api/proxy/hosts/{protected_id}"),
        Some(&cookie),
        Some(json!({
            "domains": ["panel.example.be"],
            "forward_host": "stackydeck",
            "forward_port": 3001
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, _) = send_req(
        &app,
        Method::DELETE,
        &format!("/api/proxy/hosts/{protected_id}"),
        Some(&cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn apps_launcher_crud_and_xss_validation() {
    let (app, _state, _dirs) = test_app("apps_crud");
    let cookie = setup_superadmin(&app).await;

    // Reject javascript: URL
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/apps",
        Some(&cookie),
        Some(json!({
            "display_name": "Evil App",
            "url": "javascript:alert(1)"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Reject SVG data URI
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/apps",
        Some(&cookie),
        Some(json!({
            "display_name": "SVG App",
            "url": "https://safe.example.be",
            "icon_url": "data:image/svg+xml;base64,PHN2Zz4="
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Create valid custom app tile
    let (st, _, created) = send_req(
        &app,
        Method::POST,
        "/api/apps",
        Some(&cookie),
        Some(json!({
            "display_name": "Uptime Kuma",
            "description": "Service monitoring",
            "url": "https://status.example.be",
            "category": "Monitoring",
            "accent": "emerald"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tile_key = created["tile_key"].as_str().expect("tile_key").to_string();

    // List tiles includes created app
    let (st, _, list) = send_req(&app, Method::GET, "/api/apps", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(list
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["tile_key"] == tile_key && t["display_name"] == "Uptime Kuma"));

    // Update tile
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        &format!("/api/apps/{tile_key}"),
        Some(&cookie),
        Some(json!({
            "display_name": "Status Page",
            "category": "Ops"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, updated_list) = send_req(&app, Method::GET, "/api/apps", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(updated_list
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["tile_key"] == tile_key && t["display_name"] == "Status Page" && t["category"] == "Ops"));

    // Delete tile
    let (st, _, _) = send_req(
        &app,
        Method::DELETE,
        &format!("/api/apps/{tile_key}"),
        Some(&cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, final_list) = send_req(&app, Method::GET, "/api/apps", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!final_list
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["tile_key"] == tile_key));
}

#[tokio::test]
async fn bulk_container_update_and_prune_enforce_admin_rbac_and_validation() {
    let (app, _state, dirs) = test_app("bulk_ops");
    let sa_cookie = setup_superadmin(&app).await;

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({
            "username": "viewer@example.be",
            "password": "ViewerPassword123",
            "role": "user"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let user_cookie = login_cookie(&app, "viewer@example.be", "ViewerPassword123").await;

    // Standard user gets 403 on bulk update and prune endpoints
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/containers/update-all",
        Some(&user_cookie),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/containers/prune",
        Some(&user_cookie),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _, _) = send_req(
        &app,
        Method::GET,
        "/api/containers/updates",
        Some(&user_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/containers/test-id/update",
        Some(&user_cookie),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Admin gets 400 when no resource type is selected for prune
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/containers/prune",
        Some(&sa_cookie),
        Some(json!({
            "containers": false,
            "images": false,
            "all_unused_images": false,
            "volumes": false,
            "networks": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Admin gets 502 when Docker daemon is unavailable in test state
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/containers/update-all",
        Some(&sa_cookie),
        Some(json!({ "include_stopped_stacks": false })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/containers/prune",
        Some(&sa_cookie),
        Some(json!({ "containers": true, "images": true })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);

    let (st, _, _) = send_req(
        &app,
        Method::GET,
        "/api/containers/updates",
        Some(&sa_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/containers/test-id/update",
        Some(&sa_cookie),
        Some(json!({})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);

    // Per-stack Docker prune RBAC & validation
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/demo/prune",
        Some(&user_cookie),
        Some(json!({ "containers": true })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/stackydeck/prune",
        Some(&sa_cookie),
        Some(json!({ "containers": true })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/demo/prune",
        Some(&sa_cookie),
        Some(json!({
            "containers": false,
            "images": false,
            "all_unused_images": false,
            "volumes": false,
            "networks": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/does-not-exist/prune",
        Some(&sa_cookie),
        Some(json!({ "containers": true })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    let demo_stack_dir = dirs.stacks_dir.join("prune-demo");
    fs::create_dir_all(&demo_stack_dir).unwrap();
    fs::write(
        demo_stack_dir.join("compose.yaml"),
        "services:\n  web:\n    image: nginx:alpine\n",
    )
    .unwrap();
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/prune-demo/prune",
        Some(&sa_cookie),
        Some(json!({ "containers": true, "images": true })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn standalone_homepage_settings_proxy_and_access_control() {
    let (app, _state, _dirs) = test_app("homepage_e2e");
    let sa_cookie = setup_superadmin(&app).await;

    // Disabled by default -> 404
    let (st, _, _) = send_req(&app, Method::GET, "/api/homepage/apps", None, None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Create one visible and one hidden custom tile
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/apps",
        Some(&sa_cookie),
        Some(json!({
            "display_name": "Public App",
            "url": "https://pub.example.be",
            "hidden": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/apps",
        Some(&sa_cookie),
        Some(json!({
            "display_name": "Secret App",
            "url": "https://secret.example.be",
            "hidden": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // Enable standalone homepage -> defaults to apps.<base_domain>
    let (st, _, body) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({
            "base_domain": "example.be",
            "homepage_enabled": true,
            "homepage_require_auth": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["effective_homepage_domain"], "apps.example.be");
    assert_eq!(body["homepage_url"], "http://apps.example.be");

    // Verify Nginx proxy host apps.example.be -> stackydeck:3001 was created
    let (st, _, hosts) = send_req(&app, Method::GET, "/api/proxy/hosts", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(hosts
        .as_array()
        .unwrap()
        .iter()
        .any(|h| h["domains"][0] == "apps.example.be"
            && h["forward_host"] == "stackydeck"
            && h["forward_port"] == 3001));

    // Check /api/auth/status with Host: apps.example.be
    let status_req = Request::builder()
        .method(Method::GET)
        .uri("/api/auth/status")
        .header(header::HOST, "apps.example.be")
        .body(Body::empty())
        .unwrap();
    let status_resp = app.clone().oneshot(status_req).await.unwrap();
    assert_eq!(status_resp.status(), StatusCode::OK);
    let status_bytes = status_resp.into_body().collect().await.unwrap().to_bytes();
    let status_json: Value = serde_json::from_slice(&status_bytes).unwrap();
    assert_eq!(status_json["homepage_mode"], true);
    assert_eq!(status_json["homepage_require_auth"], false);
    assert_eq!(status_json["homepage_deck_url"], "http://deck.example.be");
    assert!(status_json["homepage_url"].is_null());
    assert!(status_json["default_username"].is_null());

    // Check /api/auth/status with Host: deck.example.be while authenticated
    let deck_status_req = Request::builder()
        .method(Method::GET)
        .uri("/api/auth/status")
        .header(header::HOST, "deck.example.be")
        .header(header::COOKIE, &sa_cookie)
        .body(Body::empty())
        .unwrap();
    let deck_status_resp = app.clone().oneshot(deck_status_req).await.unwrap();
    assert_eq!(deck_status_resp.status(), StatusCode::OK);
    let deck_status_bytes = deck_status_resp.into_body().collect().await.unwrap().to_bytes();
    let deck_status_json: Value = serde_json::from_slice(&deck_status_bytes).unwrap();
    assert_eq!(deck_status_json["homepage_mode"], false);
    assert_eq!(deck_status_json["homepage_url"], "http://apps.example.be");
    assert!(deck_status_json["homepage_deck_url"].is_null());

    // Public access returns only non-hidden tiles
    let (st, _, tiles) = send_req(&app, Method::GET, "/api/homepage/apps", None, None).await;
    assert_eq!(st, StatusCode::OK);
    let arr = tiles.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["display_name"], "Public App");

    // Strict isolation: admin/control/login routes are blocked on apps.example.be even with superadmin cookie
    for path in ["/api/settings", "/api/containers", "/api/apps"] {
        let req = Request::builder()
            .method(Method::GET)
            .uri(path)
            .header(header::HOST, "apps.example.be")
            .header(header::COOKIE, &sa_cookie)
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN, "expected 403 for {path} on homepage host");
    }
    let login_blocked_req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header(header::HOST, "apps.example.be")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "username": "admin@example.be", "password": "wrong" }).to_string(),
        ))
        .unwrap();
    let login_blocked_resp = app.clone().oneshot(login_blocked_req).await.unwrap();
    assert_eq!(login_blocked_resp.status(), StatusCode::FORBIDDEN);

    // Admin domain still allows normal access
    let deck_req = Request::builder()
        .method(Method::GET)
        .uri("/api/settings")
        .header(header::HOST, "deck.example.be")
        .header(header::COOKIE, &sa_cookie)
        .body(Body::empty())
        .unwrap();
    let deck_resp = app.clone().oneshot(deck_req).await.unwrap();
    assert_eq!(deck_resp.status(), StatusCode::OK);

    // Require auth -> 401 when unauthenticated, 200 when authenticated; login route reachable on homepage
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "homepage_require_auth": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let login_allowed_req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/login")
        .header(header::HOST, "apps.example.be")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({ "username": "admin@example.be", "password": "wrong" }).to_string(),
        ))
        .unwrap();
    let login_allowed_resp = app.clone().oneshot(login_allowed_req).await.unwrap();
    assert_eq!(login_allowed_resp.status(), StatusCode::UNAUTHORIZED);
    let (st, _, _) = send_req(&app, Method::GET, "/api/homepage/apps", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, _, _) = send_req(&app, Method::GET, "/api/homepage/apps", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);

    // Bidirectional SSO cookies: login on deck.example.be and apps.example.be set Domain=example.be
    for host in ["deck.example.be", "apps.example.be"] {
        let login_ok_req = Request::builder()
            .method(Method::POST)
            .uri("/api/auth/login")
            .header(header::HOST, host)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({ "username": "owner@example.be", "password": "SuperStrongPassword1" })
                    .to_string(),
            ))
            .unwrap();
        let login_ok_resp = app.clone().oneshot(login_ok_req).await.unwrap();
        assert_eq!(login_ok_resp.status(), StatusCode::OK);
        let set_cookies: Vec<String> = login_ok_resp
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok().map(String::from))
            .collect();
        assert!(
            set_cookies
                .iter()
                .any(|c| c.contains("Max-Age=0") && !c.contains("Domain=")),
            "expected legacy host-only clear cookie on {host}: {set_cookies:?}"
        );
        assert!(
            set_cookies
                .iter()
                .any(|c| c.contains("Domain=example.be") && !c.contains("Max-Age=0")),
            "expected shared Domain=example.be cookie on {host}: {set_cookies:?}"
        );
    }

    // Logout on apps.example.be clears both host-only and shared Domain=example.be cookies
    let logout_req = Request::builder()
        .method(Method::POST)
        .uri("/api/auth/logout")
        .header(header::HOST, "apps.example.be")
        .body(Body::empty())
        .unwrap();
    let logout_resp = app.clone().oneshot(logout_req).await.unwrap();
    assert_eq!(logout_resp.status(), StatusCode::OK);
    let logout_cookies: Vec<String> = logout_resp
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok().map(String::from))
        .collect();
    assert!(logout_cookies
        .iter()
        .any(|c| c.contains("Max-Age=0") && !c.contains("Domain=")));
    assert!(logout_cookies
        .iter()
        .any(|c| c.contains("Max-Age=0") && c.contains("Domain=example.be")));

    // Custom subdomain label resolves against base_domain, and clearing resets to apps.<base_domain>
    let (st, _, sub_body) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "homepage_domain": "portal" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sub_body["effective_homepage_domain"], "portal.example.be");
    assert_eq!(sub_body["homepage_url"], "http://portal.example.be");

    let (st, _, reset_body) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "homepage_domain": "" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reset_body["effective_homepage_domain"], "apps.example.be");
    assert_eq!(reset_body["homepage_url"], "http://apps.example.be");

    // Disable -> 404 again and proxy host removed
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "homepage_enabled": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_req(&app, Method::GET, "/api/homepage/apps", None, None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _, hosts_after) =
        send_req(&app, Method::GET, "/api/proxy/hosts", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!hosts_after
        .as_array()
        .unwrap()
        .iter()
        .any(|h| h["domains"][0] == "apps.example.be"));

    // Once disabled, /api/auth/status on deck host must no longer expose homepage_url
    let disabled_status_req = Request::builder()
        .method(Method::GET)
        .uri("/api/auth/status")
        .header(header::HOST, "deck.example.be")
        .header(header::COOKIE, &sa_cookie)
        .body(Body::empty())
        .unwrap();
    let disabled_status_resp = app.clone().oneshot(disabled_status_req).await.unwrap();
    assert_eq!(disabled_status_resp.status(), StatusCode::OK);
    let disabled_status_bytes = disabled_status_resp
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes();
    let disabled_status_json: Value = serde_json::from_slice(&disabled_status_bytes).unwrap();
    assert!(disabled_status_json["homepage_url"].is_null());
}

#[tokio::test]
async fn base_domain_change_migrates_protected_hosts_and_proposes_app_migration() {
    let (app, state, _dirs) = test_app("base_domain_mig");
    let sa_cookie = setup_superadmin(&app).await;

    // Configure initial base domain and enable standalone homepage (apps.old.be)
    let (st, _, init_settings) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({
            "base_domain": "old.be",
            "homepage_enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(init_settings["effective_homepage_domain"], "apps.old.be");

    // Create protected admin proxy host (deck.old.be -> stackydeck:3001)
    let (st, _, deck_host) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["deck.old.be"],
            "forward_host": "stackydeck",
            "forward_port": 3001
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    assert_eq!(deck_host["is_protected"], true);

    // Create one matching app host (portainer.old.be) and one unrelated app host (other.org)
    let (st, _, portainer_host) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["portainer.old.be"],
            "forward_host": "portainer",
            "forward_port": 9000
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let portainer_id = portainer_host["id"].as_i64().unwrap();

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["unrelated.org"],
            "forward_host": "myapp",
            "forward_port": 8080
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    // Change base domain old.be -> new.be
    let (st, _, updated) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "base_domain": "new.be" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(updated["effective_base_domain"], "new.be");
    assert_eq!(updated["effective_homepage_domain"], "apps.new.be");
    assert_eq!(updated["new_admin_url"], "http://deck.new.be");

    let mig = &updated["base_domain_migration"];
    assert_eq!(mig["old_base_domain"], "old.be");
    assert_eq!(mig["new_base_domain"], "new.be");

    let prot = mig["protected_updated"].as_array().unwrap();
    assert!(prot
        .iter()
        .any(|p| p["old_domains"][0] == "deck.old.be" && p["new_domains"][0] == "deck.new.be"));
    assert!(prot
        .iter()
        .any(|p| p["old_domains"][0] == "apps.old.be" && p["new_domains"][0] == "apps.new.be"));

    let candidates = mig["app_candidates"].as_array().unwrap();
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0]["old_domains"][0], "portainer.old.be");
    assert_eq!(candidates[0]["new_domains"][0], "portainer.new.be");

    // Protected hosts are already updated in proxy hosts list
    let (st, _, hosts_mid) = send_req(&app, Method::GET, "/api/proxy/hosts", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    let arr_mid = hosts_mid.as_array().unwrap();
    assert!(arr_mid.iter().any(|h| h["domains"][0] == "deck.new.be"));
    assert!(arr_mid.iter().any(|h| h["domains"][0] == "apps.new.be"));
    assert!(arr_mid.iter().any(|h| h["domains"][0] == "portainer.old.be"));

    // Run selective app migration (without SSL issuance in test environment)
    let (st, _, mig_res) = send_req(
        &app,
        Method::POST,
        "/api/proxy/migrate-base-domain",
        Some(&sa_cookie),
        Some(json!({
            "old_base_domain": "old.be",
            "new_base_domain": "new.be",
            "host_ids": [portainer_id],
            "issue_ssl": false,
            "include_protected_ssl": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(mig_res["ok"], true);
    assert_eq!(mig_res["migrated_count"], 1);

    // portainer migrated, unrelated untouched
    let (st, _, hosts_after) =
        send_req(&app, Method::GET, "/api/proxy/hosts", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    let arr_after = hosts_after.as_array().unwrap();
    assert!(arr_after.iter().any(|h| h["domains"][0] == "portainer.new.be"));
    assert!(arr_after.iter().any(|h| h["domains"][0] == "unrelated.org"));
    assert!(!arr_after.iter().any(|h| h["domains"][0] == "portainer.old.be"));
}

#[tokio::test]
async fn proactive_pending_migration_and_cli_recovery() {
    let (app, state, _dirs) = test_app("pending_mig_cli");
    let sa_cookie = setup_superadmin(&app).await;

    // base_domain is already set to abobier.be (with no deck.abobier.be host yet)
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "base_domain": "abobier.be" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Existing hosts are still on the old sslip.io domain
    let (st, _, sslip_deck) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["deck.159-173-144-32.sslip.io"],
            "forward_host": "stackydeck",
            "forward_port": 3001
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sslip_deck_id = sslip_deck["id"].as_i64().unwrap();

    let (st, _, sslip_memos) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["memos.159-173-144-32.sslip.io"],
            "forward_host": "memos",
            "forward_port": 5230
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let sslip_memos_id = sslip_memos["id"].as_i64().unwrap();

    let (st, _, pending) = send_req(
        &app,
        Method::GET,
        "/api/proxy/pending-migrations",
        Some(&sa_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let sslip_group = pending
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["old_base_domain"] == "159-173-144-32.sslip.io")
        .expect("expected pending migration for 159-173-144-32.sslip.io");
    assert_eq!(sslip_group["new_base_domain"], "abobier.be");
    assert!(sslip_group["protected_pending"]
        .as_array()
        .unwrap()
        .iter()
        .any(|h| h["old_domains"][0] == "deck.159-173-144-32.sslip.io"));
    assert!(sslip_group["app_candidates"]
        .as_array()
        .unwrap()
        .iter()
        .any(|h| h["old_domains"][0] == "memos.159-173-144-32.sslip.io"));

    // Migrate both protected deck host and app host in one call
    let (st, _, res_both) = send_req(
        &app,
        Method::POST,
        "/api/proxy/migrate-base-domain",
        Some(&sa_cookie),
        Some(json!({
            "old_base_domain": "159-173-144-32.sslip.io",
            "new_base_domain": "abobier.be",
            "host_ids": [sslip_deck_id, sslip_memos_id],
            "include_protected_hosts": true,
            "issue_ssl": false,
            "include_protected_ssl": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res_both["ok"], true);
    assert_eq!(res_both["migrated_count"], 2);
    assert_eq!(res_both["new_admin_url"], "http://deck.abobier.be");

    let (st, _, pending_after) = send_req(
        &app,
        Method::GET,
        "/api/proxy/pending-migrations",
        Some(&sa_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!pending_after
        .as_array()
        .unwrap()
        .iter()
        .any(|g| g["old_base_domain"] == "159-173-144-32.sslip.io"));

    // SSH CLI recovery command restores admin host & base_domain
    let recover_out = crate::proxy::cli_recover_domain(&state, "deck.recovery.be", None, true)
        .await
        .expect("cli_recover_domain succeeds");
    assert!(recover_out.contains("http://deck.recovery.be"));
    assert_eq!(
        crate::settings::effective_base_domain(&state).as_deref(),
        Some("recovery.be")
    );
    let listed = crate::proxy::cli_list_domains(&state);
    assert!(listed.contains("deck.recovery.be"));
}

#[tokio::test]
async fn redirect_hosts_crud_nginx_files_and_conflict_guard() {
    let (app, _state, dirs) = test_app("redirects_crud");
    let sa_cookie = setup_superadmin(&app).await;

    // 1. Create redirect abobier.be, www.abobier.be -> https://apps.abobier.be (301, preserve_path)
    let (st, _, created) = send_req(
        &app,
        Method::POST,
        "/api/proxy/redirects",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["abobier.be", "www.abobier.be"],
            "forward_scheme": "https",
            "forward_domain": "apps.abobier.be",
            "http_code": 301,
            "preserve_path": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let rid = created["id"].as_i64().unwrap();
    let conf_file = dirs.nginx_conf_dir.join(format!("redirect-{rid}.conf"));
    let conf_txt = fs::read_to_string(&conf_file).expect("redirect nginx conf written");
    assert!(conf_txt.contains("server_name abobier.be www.abobier.be;"));
    assert!(conf_txt.contains("return 301 https://apps.abobier.be$request_uri;"));

    // 2. Conflicting domain returns 400
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/proxy/redirects",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["www.abobier.be"],
            "forward_scheme": "https",
            "forward_domain": "other.example.org",
            "http_code": 302
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // 3. Update redirect -> 302, preserve_path=false, with path
    let (st, _, updated) = send_req(
        &app,
        Method::PUT,
        &format!("/api/proxy/redirects/{rid}"),
        Some(&sa_cookie),
        Some(json!({
            "domains": ["abobier.be", "www.abobier.be"],
            "forward_scheme": "https",
            "forward_domain": "example.org/landing",
            "http_code": 302,
            "preserve_path": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(updated["http_code"], 302);
    assert_eq!(updated["preserve_path"], false);
    let conf_updated = fs::read_to_string(&conf_file).expect("updated redirect nginx conf");
    assert!(conf_updated.contains("return 302 https://example.org/landing;"));

    // 4. Delete redirect removes file and empties list
    let (st, _, _) = send_req(
        &app,
        Method::DELETE,
        &format!("/api/proxy/redirects/{rid}"),
        Some(&sa_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!conf_file.exists());
    let (st, _, list_after) =
        send_req(&app, Method::GET, "/api/proxy/redirects", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_after.as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn fallback_404_nginx_config_isolation_and_custom_url() {
    let (app, _state, dirs) = test_app("fallback_404");
    let sa_cookie = setup_superadmin(&app).await;
    let conf_file = dirs.nginx_conf_dir.join("fallback-404.conf");
    let html_file = dirs.nginx_conf_dir.join("default-site.html");

    // 1. Invalid mode, invalid URL, and redirect with empty URL fail with 400 Bad Request
    for bad_payload in [
        json!({ "fallback_404_mode": "invalid" }),
        json!({ "fallback_404_mode": "redirect", "fallback_404_url": "" }),
        json!({ "fallback_404_mode": "redirect", "fallback_404_url": "ftp://bad.example.be" }),
    ] {
        let (st, _, _) = send_req(
            &app,
            Method::PUT,
            "/api/settings",
            Some(&sa_cookie),
            Some(bad_payload),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
    }

    // 2. Mode "404" direct (NPM default): serves default-site.html directly with HTTP 404
    let (st, _, body_direct) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({
            "base_domain": "abobier.be",
            "fallback_404_mode": "404",
            "fallback_404_use_subdomain": false,
            "fallback_404_title": "Oups <introuvable>",
            "fallback_404_message": "Ce sous-domaine n'existe pas.",
            "homepage_enabled": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body_direct["fallback_404_mode"], "404");
    assert_eq!(body_direct["fallback_404_use_subdomain"], false);
    assert_eq!(body_direct["fallback_404_enabled"], true);
    let conf_direct = fs::read_to_string(&conf_file).expect("direct 404 conf written");
    assert!(conf_direct.contains("server_name ~^.+$;"));
    assert!(conf_direct.contains("error_page 404 /_stackydeck_default.html;"));
    assert!(conf_direct.contains("return 404;"));
    assert!(conf_direct.contains("listen 443 ssl default_server;"));
    assert!(!conf_direct.contains("listen 80 default_server;"));
    let html_direct = fs::read_to_string(&html_file).expect("default-site.html written");
    assert!(html_direct.contains("Oups &lt;introuvable&gt;"));
    assert!(html_direct.contains("Ce sous-domaine n&#39;existe pas."));
    assert!(!html_direct.contains("apps.abobier.be"));

    // 3. Mode "404" subdomain: redirects unknown hosts to 404.abobier.be & isolates API
    let (st, _, body_sub) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({
            "fallback_404_mode": "404",
            "fallback_404_use_subdomain": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body_sub["fallback_404_domain"], "404.abobier.be");
    assert_eq!(body_sub["fallback_404_effective_target"], "http://404.abobier.be");
    assert!(!html_file.exists());
    let conf_sub = fs::read_to_string(&conf_file).expect("subdomain 404 conf written");
    assert!(conf_sub.contains("server_name ~^.+$;"));
    assert!(conf_sub.contains("return 302 http://404.abobier.be;"));
    assert!(conf_sub.contains("server_name 404.abobier.be;"));
    assert!(conf_sub.contains("listen 443 ssl default_server;"));
    assert!(!conf_sub.contains("listen 80 default_server;"));

    // GET /api/auth/status on 404.abobier.be returns isolated not_found_mode even with admin cookie
    let status_req = Request::builder()
        .method(Method::GET)
        .uri("/api/auth/status")
        .header(header::HOST, "404.abobier.be")
        .header(header::COOKIE, &sa_cookie)
        .body(Body::empty())
        .unwrap();
    let status_resp = app.clone().oneshot(status_req).await.unwrap();
    assert_eq!(status_resp.status(), StatusCode::OK);
    let status_bytes = status_resp.into_body().collect().await.unwrap().to_bytes();
    let status_json: Value = serde_json::from_slice(&status_bytes).unwrap();
    assert_eq!(status_json["not_found_mode"], true);
    assert_eq!(status_json["authenticated"], false);
    assert_eq!(status_json["not_found_title"], "Oups <introuvable>");
    assert!(status_json["not_found_apps_url"].is_null());

    // All other /api/* endpoints are blocked with 403 on 404.abobier.be
    for path in ["/api/settings", "/api/apps"] {
        let req = Request::builder()
            .method(Method::GET)
            .uri(path)
            .header(header::HOST, "404.abobier.be")
            .header(header::COOKIE, &sa_cookie)
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "expected 403 for {path} on 404 host"
        );
    }

    // 4. Mode "redirect": redirects unknown hosts to custom URL
    let (st, _, body_redir) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({
            "fallback_404_mode": "redirect",
            "fallback_404_url": "https://example.org/custom-404"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        body_redir["fallback_404_effective_target"],
        "https://example.org/custom-404"
    );
    let conf_custom = fs::read_to_string(&conf_file).expect("updated fallback-404.conf");
    assert!(conf_custom.contains("return 302 https://example.org/custom-404;"));
    assert!(!conf_custom.contains("server_name 404.abobier.be;"));
    assert!(!html_file.exists());

    // 5. Mode "html": serves custom HTML directly
    let (st, _, body_html) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({
            "fallback_404_mode": "html",
            "fallback_404_html": "<h1>Maintenance</h1>"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body_html["fallback_404_mode"], "html");
    let conf_html = fs::read_to_string(&conf_file).expect("html conf written");
    assert!(conf_html.contains("rewrite ^ /_stackydeck_default.html last;"));
    let html_custom = fs::read_to_string(&html_file).expect("custom html written");
    assert!(html_custom.contains("<h1>Maintenance</h1>"));

    // 6. Mode "444": removes default-site.html and rejects unknown port 443 TLS handshakes
    let (st, _, body_444) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "fallback_404_mode": "444" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body_444["fallback_404_enabled"], false);
    assert!(!html_file.exists());
    let conf_444 = fs::read_to_string(&conf_file).expect("444 fallback-404.conf written");
    assert!(conf_444.contains("listen 443 ssl default_server;"));
    assert!(conf_444.contains("ssl_reject_handshake on;"));
    assert!(!conf_444.contains("listen 80 default_server;"));
}

#[tokio::test]
async fn security_settings_and_admin_endpoints_validation() {
    let (app, _state, _dirs) = test_app("security_admin");
    let sa_cookie = setup_superadmin(&app).await;

    // Create a standard user
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({
            "username": "viewer@example.be",
            "password": "ViewerPassword123",
            "role": "user"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let user_cookie = login_cookie(&app, "viewer@example.be", "ViewerPassword123").await;

    // Non-admin user gets 403 on live security endpoints
    let (st, _, _) = send_req(&app, Method::GET, "/api/security/config", Some(&user_cookie), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/security/fail2ban/ban",
        Some(&user_cookie),
        Some(json!({ "jail": "sshd", "ip": "203.0.113.10" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/security/firewall/rules",
        Some(&user_cookie),
        Some(json!({ "action": "allow", "port": "8080", "proto": "tcp" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Admin can read defaults and update all 6 security_* settings
    let (st, _, initial) = send_req(&app, Method::GET, "/api/settings", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(initial["security_management_enabled"], true);
    assert_eq!(initial["security_protected_ports"], "22, 80, 443");
    assert_eq!(initial["security_f2b_bantime"], "1h");
    assert_eq!(initial["security_f2b_findtime"], "10m");
    assert_eq!(initial["security_f2b_maxretry"], 10);

    // Invalid security settings return 400
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "security_f2b_ignoreip": "not-an-ip" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "security_f2b_maxretry": 0 })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Valid security settings persist cleanly
    let (st, _, updated) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({
            "security_management_enabled": false,
            "security_protected_ports": "22, 80, 443, 2222",
            "security_f2b_bantime": "2h",
            "security_f2b_findtime": "15m",
            "security_f2b_maxretry": 5,
            "security_f2b_ignoreip": "127.0.0.1/8, ::1"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(updated["security_management_enabled"], false);
    assert_eq!(updated["security_protected_ports"], "22, 80, 443, 2222");
    assert_eq!(updated["security_f2b_bantime"], "2h");
    assert_eq!(updated["security_f2b_findtime"], "15m");
    assert_eq!(updated["security_f2b_maxretry"], 5);
    assert_eq!(updated["security_f2b_ignoreip"], "127.0.0.1/8 ::1");

    // Disabled management blocks mutating endpoints with 403
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/security/fail2ban/ban",
        Some(&sa_cookie),
        Some(json!({ "jail": "sshd", "ip": "203.0.113.10" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/security/firewall/rules",
        Some(&sa_cookie),
        Some(json!({ "action": "allow", "port": "8080", "proto": "tcp" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Re-enable management and test strict input validation
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "security_management_enabled": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/security/fail2ban/ban",
        Some(&sa_cookie),
        Some(json!({ "jail": "sshd;id", "ip": "203.0.113.10" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/security/fail2ban/ban",
        Some(&sa_cookie),
        Some(json!({ "jail": "sshd", "ip": "bad-ip" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/security/firewall/rules",
        Some(&sa_cookie),
        Some(json!({ "action": "allow", "port": "8000:8100", "proto": "any" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // GET /api/security/config succeeds gracefully without Docker daemon
    let (st, _, cfg) = send_req(&app, Method::GET, "/api/security/config", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cfg["management_enabled"], true);
    assert_eq!(cfg["protected_ports"], json!([22, 80, 443, 2222]));
    assert_eq!(cfg["defaults"]["f2b_maxretry"], 5);

    // Container logs snapshot endpoint enforces admin RBAC and reports Docker unavailable cleanly
    let (st, _, _) =
        send_req(&app, Method::GET, "/api/containers/test-id/logs", Some(&user_cookie), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _, _) =
        send_req(&app, Method::GET, "/api/containers/test-id/logs", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn stack_backups_crud_download_restore_retention_and_schedule() {
    let (app, _state, dirs) = test_app("stack_backups");
    let sa_cookie = setup_superadmin(&app).await;

    // Create a standard user for RBAC checks
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({
            "username": "viewer@example.be",
            "password": "ViewerPassword123",
            "role": "user"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let user_cookie = login_cookie(&app, "viewer@example.be", "ViewerPassword123").await;

    // Non-admin user gets 403 on backup endpoints
    let (st, _, _) = send_req(&app, Method::GET, "/api/backups", Some(&user_cookie), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/backups/run",
        Some(&user_cookie),
        Some(json!({ "stack": "demo" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/backups/schedule",
        Some(&user_cookie),
        Some(json!({
            "enabled": true,
            "mode": "daily",
            "hour": 3,
            "minute": 0,
            "weekday": 0,
            "retention_count": 7
        })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Prepare two stack directories (demo + notes) with compose.yaml, .env, and local data
    let demo_dir = dirs.stacks_dir.join("demo");
    let notes_dir = dirs.stacks_dir.join("notes");
    fs::create_dir_all(demo_dir.join("data")).unwrap();
    fs::create_dir_all(notes_dir.join("data")).unwrap();
    fs::write(demo_dir.join("compose.yaml"), "services:\n  web:\n    image: nginx:alpine\n").unwrap();
    fs::write(demo_dir.join(".env"), "APP_MODE=prod\n").unwrap();
    fs::write(demo_dir.join("data/app.txt"), "v1").unwrap();
    fs::write(notes_dir.join("compose.yaml"), "services:\n  notes:\n    image: nginx:alpine\n").unwrap();
    fs::write(notes_dir.join("data/note.txt"), "hello").unwrap();

    // 1. Run full backup across all stacks (single .tar.gz archive)
    let (st, _, full_res) =
        send_req(&app, Method::POST, "/api/backups/full/run", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(full_res["ok"], true);
    let full_id = full_res["record"]["id"].as_i64().expect("full backup id");
    assert_eq!(full_res["record"]["stack_name"], "__all__");
    let full_path = full_res["record"]["file_path"].as_str().unwrap().to_string();
    assert!(std::path::Path::new(&full_path).is_file());

    // List backups returns full_records and size > 0
    let (st, _, list_res) = send_req(&app, Method::GET, "/api/backups", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_res["full_records"].as_array().unwrap().len(), 1);
    assert_eq!(list_res["export_records"].as_array().unwrap().len(), 0);
    assert!(list_res["full_records"][0]["size_bytes"].as_u64().unwrap() > 0);

    // Download full backup returns streaming application/gzip with gzip magic bytes
    let dl_req = Request::builder()
        .method(Method::GET)
        .uri(format!("/api/backups/{full_id}/download"))
        .header(header::COOKIE, &sa_cookie)
        .body(Body::empty())
        .unwrap();
    let dl_resp = app.clone().oneshot(dl_req).await.unwrap();
    assert_eq!(dl_resp.status(), StatusCode::OK);
    assert_eq!(
        dl_resp.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()),
        Some("application/gzip")
    );
    let dl_bytes = dl_resp.into_body().collect().await.unwrap().to_bytes();
    assert!(dl_bytes.len() > 2 && dl_bytes[0] == 0x1f && dl_bytes[1] == 0x8b);

    // Mutate BOTH stacks then restore full backup and verify both recover
    fs::write(demo_dir.join("data/app.txt"), "corrupted").unwrap();
    fs::write(notes_dir.join("data/note.txt"), "gone").unwrap();
    let (st, _, restore_res) = send_req(
        &app,
        Method::POST,
        &format!("/api/backups/{full_id}/restore"),
        Some(&sa_cookie),
        Some(json!({ "redeploy": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(restore_res["ok"], true);
    assert_eq!(fs::read_to_string(demo_dir.join("data/app.txt")).unwrap(), "v1");
    assert_eq!(fs::read_to_string(notes_dir.join("data/note.txt")).unwrap(), "hello");

    // Reject invalid cron expression
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/backups/schedule",
        Some(&sa_cookie),
        Some(json!({
            "enabled": true,
            "mode": "cron",
            "hour": 2,
            "minute": 30,
            "weekday": 0,
            "cron_expression": "bad cron",
            "retention_count": 1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Save valid cron schedule with retention_count = 1
    let (st, _, sched_res) = send_req(
        &app,
        Method::PUT,
        "/api/backups/schedule",
        Some(&sa_cookie),
        Some(json!({
            "enabled": true,
            "mode": "cron",
            "hour": 2,
            "minute": 30,
            "weekday": 0,
            "cron_expression": "30 2 * * *",
            "retention_count": 1
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sched_res["schedule"]["enabled"], true);
    assert!(sched_res["next_run_at"].as_i64().is_some());

    // 2. Single-stack export for 'demo'
    let (st, _, exp_res) = send_req(
        &app,
        Method::POST,
        "/api/backups/export",
        Some(&sa_cookie),
        Some(json!({ "stack": "demo" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let export_id = exp_res["record"]["id"].as_i64().unwrap();
    let export_path = exp_res["record"]["file_path"].as_str().unwrap().to_string();
    assert!(std::path::Path::new(&export_path).is_file());

    // Running a second full backup prunes first full backup (retention_count = 1)
    // WITHOUT touching the per-stack export
    let (st, _, full2_res) =
        send_req(&app, Method::POST, "/api/backups/full/run", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    let full2_id = full2_res["record"]["id"].as_i64().unwrap();
    let full2_path = full2_res["record"]["file_path"].as_str().unwrap().to_string();
    assert!(!std::path::Path::new(&full_path).exists());
    assert!(std::path::Path::new(&full2_path).is_file());
    assert!(std::path::Path::new(&export_path).is_file());

    let (st, _, list2_res) = send_req(&app, Method::GET, "/api/backups", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list2_res["full_records"].as_array().unwrap().len(), 1);
    assert_eq!(list2_res["full_records"][0]["id"], full2_id);
    assert_eq!(list2_res["export_records"].as_array().unwrap().len(), 1);

    // 3. Streaming stack import: inspect -> conflict -> rename -> replace
    let export_bytes = fs::read(&export_path).unwrap();
    let insp_req = Request::builder()
        .method(Method::POST)
        .uri("/api/backups/import/inspect")
        .header(header::COOKIE, &sa_cookie)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .body(Body::from(export_bytes.clone()))
        .unwrap();
    let insp_resp = app.clone().oneshot(insp_req).await.unwrap();
    assert_eq!(insp_resp.status(), StatusCode::OK);
    let insp_json: Value = serde_json::from_slice(
        &insp_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    let token = insp_json["token"].as_str().unwrap().to_string();
    assert_eq!(insp_json["detected_stack"], "demo");
    assert_eq!(insp_json["exists"], true);
    assert_eq!(insp_json["has_compose_file"], true);

    // mode = create on existing stack returns 409 Conflict
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/backups/import/commit",
        Some(&sa_cookie),
        Some(json!({ "token": token, "mode": "create", "redeploy": false })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    // mode = rename imports cleanly as 'demo-clone' without overwriting 'demo'
    let (st, _, ren_res) = send_req(
        &app,
        Method::POST,
        "/api/backups/import/commit",
        Some(&sa_cookie),
        Some(json!({
            "token": token,
            "mode": "rename",
            "target_name": "demo-clone",
            "redeploy": false
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ren_res["stack_name"], "demo-clone");
    assert_eq!(
        fs::read_to_string(dirs.stacks_dir.join("demo-clone/data/app.txt")).unwrap(),
        "v1"
    );

    // Re-upload and commit with mode = replace after mutating 'demo'
    fs::write(demo_dir.join("data/app.txt"), "mutated").unwrap();
    let insp_req2 = Request::builder()
        .method(Method::POST)
        .uri("/api/backups/import/inspect")
        .header(header::COOKIE, &sa_cookie)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .body(Body::from(export_bytes))
        .unwrap();
    let insp_resp2 = app.clone().oneshot(insp_req2).await.unwrap();
    assert_eq!(insp_resp2.status(), StatusCode::OK);
    let insp_json2: Value = serde_json::from_slice(
        &insp_resp2.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    let token2 = insp_json2["token"].as_str().unwrap().to_string();
    let (st, _, rep_res) = send_req(
        &app,
        Method::POST,
        "/api/backups/import/commit",
        Some(&sa_cookie),
        Some(json!({ "token": token2, "mode": "replace", "redeploy": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rep_res["stack_name"], "demo");
    assert_eq!(fs::read_to_string(demo_dir.join("data/app.txt")).unwrap(), "v1");

    // Delete full backup and export records removes files
    let (st, _, _) = send_req(
        &app,
        Method::DELETE,
        &format!("/api/backups/{full2_id}"),
        Some(&sa_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!std::path::Path::new(&full2_path).exists());

    let (st, _, _) = send_req(
        &app,
        Method::DELETE,
        &format!("/api/backups/{export_id}"),
        Some(&sa_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!std::path::Path::new(&export_path).exists());
}

#[tokio::test]
async fn bulk_actions_endpoints_enforce_validation_rbac_and_protection() {
    let (app, _state, dirs) = test_app("bulk_actions");
    let sa_cookie = setup_superadmin(&app).await;

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({
            "username": "viewer-bulk@example.be",
            "password": "ViewerPassword123",
            "role": "user"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let user_cookie = login_cookie(&app, "viewer-bulk@example.be", "ViewerPassword123").await;

    // Non-admin receives 403 on all bulk routes
    for (path, body) in [
        ("/api/containers/bulk", json!({ "ids": ["a"], "action": "stop" })),
        ("/api/stacks/bulk", json!({ "names": ["demo"], "action": "down" })),
        ("/api/backups/export-batch", json!({ "stacks": ["demo"] })),
        ("/api/backups/bulk-delete", json!({ "ids": [1] })),
        ("/api/proxy/hosts/bulk", json!({ "ids": [1], "action": "disable" })),
        ("/api/proxy/redirects/bulk", json!({ "ids": [1], "action": "disable" })),
        (
            "/api/security/fail2ban/unban-bulk",
            json!({ "items": [{ "jail": "sshd", "ip": "1.2.3.4" }] }),
        ),
        (
            "/api/security/firewall/rules/bulk-delete",
            json!({ "nums": [1], "force": false }),
        ),
    ] {
        let (st, _, _) = send_req(&app, Method::POST, path, Some(&user_cookie), Some(body)).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "expected 403 for {path}");
    }

    // 1. Containers bulk validation
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/containers/bulk",
        Some(&sa_cookie),
        Some(json!({ "ids": [], "action": "stop" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/containers/bulk",
        Some(&sa_cookie),
        Some(json!({ "ids": ["abc"], "action": "nuke" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // 2. Backups export-batch & bulk-delete
    let demo_dir = dirs.stacks_dir.join("demo");
    let notes_dir = dirs.stacks_dir.join("notes");
    fs::create_dir_all(&demo_dir).unwrap();
    fs::create_dir_all(&notes_dir).unwrap();
    fs::write(demo_dir.join("compose.yaml"), "services:\n  web:\n    image: nginx:alpine\n").unwrap();
    fs::write(notes_dir.join("compose.yaml"), "services:\n  app:\n    image: nginx:alpine\n").unwrap();

    let (st, _, batch_res) = send_req(
        &app,
        Method::POST,
        "/api/backups/export-batch",
        Some(&sa_cookie),
        Some(json!({ "stacks": ["demo", "notes", "demo"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(batch_res["ok"], true);
    let recs = batch_res["records"].as_array().unwrap();
    assert_eq!(recs.len(), 2);
    let id1 = recs[0]["id"].as_i64().unwrap();
    let id2 = recs[1]["id"].as_i64().unwrap();
    let path1 = recs[0]["file_path"].as_str().unwrap().to_string();
    let path2 = recs[1]["file_path"].as_str().unwrap().to_string();
    assert!(std::path::Path::new(&path1).is_file());
    assert!(std::path::Path::new(&path2).is_file());

    let (st, _, del_res) = send_req(
        &app,
        Method::POST,
        "/api/backups/bulk-delete",
        Some(&sa_cookie),
        Some(json!({ "ids": [id1, id2, 99999] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(del_res["deleted_count"], 2);
    assert_eq!(del_res["missing_ids"].as_array().unwrap().len(), 1);
    assert!(!std::path::Path::new(&path1).exists());
    assert!(!std::path::Path::new(&path2).exists());

    // 3. Stacks bulk validation & delete
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/bulk",
        Some(&sa_cookie),
        Some(json!({ "names": ["stackydeck"], "action": "delete" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/bulk",
        Some(&sa_cookie),
        Some(json!({ "names": ["demo"], "action": "invalid" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _, stk_del) = send_req(
        &app,
        Method::POST,
        "/api/stacks/bulk",
        Some(&sa_cookie),
        Some(json!({ "names": ["demo", "notes"], "action": "delete" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(stk_del["ok"], true);
    assert_eq!(stk_del["succeeded"].as_array().unwrap().len(), 2);
    assert!(!demo_dir.exists());
    assert!(!notes_dir.exists());

    // 4. Proxy hosts & redirects bulk enable / disable / delete
    let (st, _, h1) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["one.example.be"],
            "scheme": "http",
            "forward_host": "app1",
            "forward_port": 8080
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let h1_id = h1["id"].as_i64().unwrap();

    let (st, _, h2) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["two.example.be"],
            "scheme": "http",
            "forward_host": "app2",
            "forward_port": 8081
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let h2_id = h2["id"].as_i64().unwrap();

    let (st, _, prot) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["deck-test.example.be"],
            "scheme": "http",
            "forward_host": "stackydeck",
            "forward_port": 3001
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let prot_id = prot["id"].as_i64().unwrap();

    // Disable both user hosts + attempt protected host (protected skipped with error)
    let (st, _, dis_res) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts/bulk",
        Some(&sa_cookie),
        Some(json!({ "ids": [h1_id, h2_id, prot_id], "action": "disable" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(dis_res["ok"], false);
    assert_eq!(dis_res["count"], 2);
    assert_eq!(dis_res["errors"].as_array().unwrap().len(), 1);

    let (st, _, en_res) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts/bulk",
        Some(&sa_cookie),
        Some(json!({ "ids": [h1_id, h2_id], "action": "enable" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(en_res["ok"], true);
    assert_eq!(en_res["count"], 2);

    let (st, _, rm_res) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts/bulk",
        Some(&sa_cookie),
        Some(json!({ "ids": [h1_id, h2_id], "action": "delete" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rm_res["count"], 2);

    // Redirect hosts bulk
    let (st, _, r1) = send_req(
        &app,
        Method::POST,
        "/api/proxy/redirects",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["old1.example.be"],
            "forward_scheme": "https",
            "forward_domain": "new1.example.be",
            "http_code": 301
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let r1_id = r1["id"].as_i64().unwrap();

    let (st, _, r2) = send_req(
        &app,
        Method::POST,
        "/api/proxy/redirects",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["old2.example.be"],
            "forward_scheme": "https",
            "forward_domain": "new2.example.be",
            "http_code": 302
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let r2_id = r2["id"].as_i64().unwrap();

    let (st, _, r_dis) = send_req(
        &app,
        Method::POST,
        "/api/proxy/redirects/bulk",
        Some(&sa_cookie),
        Some(json!({ "ids": [r1_id, r2_id], "action": "disable" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(r_dis["count"], 2);

    let (st, _, r_del) = send_req(
        &app,
        Method::POST,
        "/api/proxy/redirects/bulk",
        Some(&sa_cookie),
        Some(json!({ "ids": [r1_id, r2_id], "action": "delete" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(r_del["count"], 2);

    // 5. Security bulk endpoints (management disabled -> 403)
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "security_management_enabled": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/security/fail2ban/unban-bulk",
        Some(&sa_cookie),
        Some(json!({ "items": [{ "jail": "sshd", "ip": "1.2.3.4" }] })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/security/firewall/rules/bulk-delete",
        Some(&sa_cookie),
        Some(json!({ "nums": [1], "force": false })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Re-enable management -> empty/invalid payloads return 400
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "security_management_enabled": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/security/fail2ban/unban-bulk",
        Some(&sa_cookie),
        Some(json!({ "items": [] })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/security/firewall/rules/bulk-delete",
        Some(&sa_cookie),
        Some(json!({ "nums": [0], "force": false })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn stack_action_stream_endpoints_validate_and_emit_ndjson() {
    let (app, _state, dirs) = test_app("stack_stream");
    let sa_cookie = setup_superadmin(&app).await;

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({
            "username": "viewer-stream@example.be",
            "password": "ViewerPassword123",
            "role": "user"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let user_cookie = login_cookie(&app, "viewer-stream@example.be", "ViewerPassword123").await;

    // RBAC 403 for non-admin
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/demo/action/stream",
        Some(&user_cookie),
        Some(json!({ "action": "restart" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/bulk/stream",
        Some(&user_cookie),
        Some(json!({ "names": ["demo"], "action": "restart" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Pre-stream validations
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/stackydeck/action/stream",
        Some(&sa_cookie),
        Some(json!({ "action": "restart" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/nonexistent/action/stream",
        Some(&sa_cookie),
        Some(json!({ "action": "restart" })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/stacks/bulk/stream",
        Some(&sa_cookie),
        Some(json!({ "names": ["demo"], "action": "invalid" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Create temp stack and stream bulk delete NDJSON events
    let tmp_dir = dirs.stacks_dir.join("stream-demo");
    fs::create_dir_all(&tmp_dir).unwrap();
    fs::write(
        tmp_dir.join("compose.yaml"),
        "services:\n  web:\n    image: nginx:alpine\n",
    )
    .unwrap();

    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/stacks/bulk/stream")
        .header(header::COOKIE, &sa_cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::to_vec(&json!({ "names": ["stream-demo"], "action": "delete" })).unwrap(),
        ))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(ct.contains("application/x-ndjson"), "unexpected content-type: {ct}");
    assert_eq!(
        resp.headers()
            .get("x-accel-buffering")
            .and_then(|v| v.to_str().ok()),
        Some("no")
    );

    let body_bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let body_text = String::from_utf8_lossy(&body_bytes);
    let events: Vec<Value> = body_text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("valid ndjson line"))
        .collect();
    assert!(events.iter().any(|e| e["type"] == "meta"));
    assert!(events.iter().any(|e| e["type"] == "log"));
    let done = events
        .iter()
        .find(|e| e["type"] == "done")
        .expect("done event present");
    assert_eq!(done["ok"], true);
    assert!(!tmp_dir.exists());
}

#[tokio::test]
async fn settings_default_page_persists_and_exposes_in_auth_status() {
    let (app, _state, _dirs) = test_app("settings_default_page");
    let cookie = setup_superadmin(&app).await;

    // Initial default_page is dashboard in both /api/settings and /api/auth/status
    let (st, _, initial) = send_req(&app, Method::GET, "/api/settings", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(initial["default_page"], "dashboard");

    let (st, _, status_init) =
        send_req(&app, Method::GET, "/api/auth/status", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(status_init["default_page"], "dashboard");

    // Persist a valid default page
    let (st, _, updated) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "default_page": "apps" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(updated["default_page"], "apps");

    let (st, _, status_after) =
        send_req(&app, Method::GET, "/api/auth/status", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(status_after["default_page"], "apps");

    // Unauthenticated /api/auth/status always returns fallback dashboard
    let (st, _, status_anon) = send_req(&app, Method::GET, "/api/auth/status", None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(status_anon["default_page"], "dashboard");

    // Invalid default page is rejected with 400
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "default_page": "invalid_page" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Empty string resets back to dashboard
    let (st, _, reset) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "default_page": "" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reset["default_page"], "dashboard");
}

#[tokio::test]
async fn app_categories_settings_and_auto_registration() {
    let (app, _state, _dirs) = test_app("app_categories");
    let cookie = setup_superadmin(&app).await;

    // Initially empty in settings and /api/apps/categories
    let (st, _, initial) = send_req(&app, Method::GET, "/api/settings", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(initial["app_categories"], json!([]));

    let (st, _, cats_init) =
        send_req(&app, Method::GET, "/api/apps/categories", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cats_init, json!([]));

    // Saving deduplicates case-insensitively and preserves order
    let (st, _, updated) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "app_categories": ["Media", "Tools", "media", "  "] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(updated["app_categories"], json!(["Media", "Tools"]));

    let (st, _, auth_status) =
        send_req(&app, Method::GET, "/api/auth/status", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(auth_status["app_categories"], json!(["Media", "Tools"]));

    // Creating an app with a new category auto-registers it into app_categories
    let (st, _, created) = send_req(
        &app,
        Method::POST,
        "/api/apps",
        Some(&cookie),
        Some(json!({
            "display_name": "Home Assistant",
            "category": "Domotique",
            "url": "https://ha.example.com"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let tile_key = created["tile_key"].as_str().unwrap().to_string();

    let (st, _, cats_after) =
        send_req(&app, Method::GET, "/api/apps/categories", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cats_after, json!(["Media", "Tools", "Domotique"]));

    // Updating an app with existing category in different case canonicalizes without duplicating
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        &format!("/api/apps/{tile_key}"),
        Some(&cookie),
        Some(json!({
            "display_name": "Home Assistant",
            "category": "media",
            "url": "https://ha.example.com"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, cats_final) =
        send_req(&app, Method::GET, "/api/apps/categories", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cats_final, json!(["Media", "Tools", "Domotique"]));

    let (st, _, apps_list) = send_req(&app, Method::GET, "/api/apps", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    let tile = apps_list
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["tile_key"] == tile_key)
        .unwrap();
    assert_eq!(tile["category"], "Media");
    let created_at = tile["created_at"].as_i64().unwrap_or(0);
    assert!(created_at > 0, "expected positive created_at on app tile");

    // Re-updating the tile preserves its original created_at
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        &format!("/api/apps/{tile_key}"),
        Some(&cookie),
        Some(json!({
            "display_name": "Home Assistant Updated",
            "category": "Media",
            "url": "https://ha.example.com"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, apps_after) = send_req(&app, Method::GET, "/api/apps", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    let tile_after = apps_after
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["tile_key"] == tile_key)
        .unwrap();
    assert_eq!(tile_after["created_at"].as_i64(), Some(created_at));

    // Overlong category is rejected with 400
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({ "app_categories": ["x".repeat(33)] })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Renaming a category updates app_categories and assigned tiles atomically
    let (st, _, renamed) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({
            "app_categories": ["Médias", "Tools", "Domotique"],
            "app_category_renames": [{ "from": "Media", "to": "Médias" }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(renamed["app_categories"], json!(["Médias", "Tools", "Domotique"]));

    let (st, _, cats_renamed) =
        send_req(&app, Method::GET, "/api/apps/categories", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cats_renamed, json!(["Médias", "Tools", "Domotique"]));

    let (st, _, apps_renamed) = send_req(&app, Method::GET, "/api/apps", Some(&cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    let tile_renamed = apps_renamed
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["tile_key"] == tile_key)
        .unwrap();
    assert_eq!(tile_renamed["category"], "Médias");

    // Empty rename target is rejected with 400
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&cookie),
        Some(json!({
            "app_category_renames": [{ "from": "Médias", "to": "   " }]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn app_admin_only_visibility_and_plain_usernames() {
    let (app, _state, _dirs) = test_app("app_admin_only");

    // Super-admin setup rejects a plain username without email
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/auth/setup",
        None,
        Some(json!({ "username": "myadmin", "password": "SuperStrongPassword1" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let sa_cookie = setup_superadmin(&app).await;

    // Plain usernames (no email) work for both user and admin accounts
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({ "username": "alice", "password": "UserPassword123", "role": "user" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({ "username": "bob", "password": "AdminPassword123", "role": "admin" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let alice_cookie = login_cookie(&app, "alice", "UserPassword123").await;
    let bob_cookie = login_cookie(&app, "bob", "AdminPassword123").await;

    // Create one public (default) app and one admin-only app
    let (st, _, pub_created) = send_req(
        &app,
        Method::POST,
        "/api/apps",
        Some(&sa_cookie),
        Some(json!({ "display_name": "Public App", "url": "https://pub.example.be" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let pub_key = pub_created["tile_key"].as_str().unwrap().to_string();

    let (st, _, adm_created) = send_req(
        &app,
        Method::POST,
        "/api/apps",
        Some(&sa_cookie),
        Some(json!({
            "display_name": "Admin Tool",
            "url": "https://adm.example.be",
            "admin_only": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let adm_key = adm_created["tile_key"].as_str().unwrap().to_string();

    // Admins see both apps
    let (st, _, bob_apps) = send_req(&app, Method::GET, "/api/apps", Some(&bob_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    let bob_keys: Vec<&str> = bob_apps
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["tile_key"].as_str())
        .collect();
    assert!(bob_keys.contains(&pub_key.as_str()));
    assert!(bob_keys.contains(&adm_key.as_str()));

    // Regular user only sees public app
    let (st, _, alice_apps) =
        send_req(&app, Method::GET, "/api/apps", Some(&alice_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    let alice_keys: Vec<&str> = alice_apps
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["tile_key"].as_str())
        .collect();
    assert!(alice_keys.contains(&pub_key.as_str()));
    assert!(!alice_keys.contains(&adm_key.as_str()));

    // Switching public app to admin_only hides it from regular user immediately
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        &format!("/api/apps/{pub_key}"),
        Some(&sa_cookie),
        Some(json!({
            "display_name": "Public App",
            "url": "https://pub.example.be",
            "admin_only": true
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, alice_apps_after) =
        send_req(&app, Method::GET, "/api/apps", Some(&alice_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(alice_apps_after
        .as_array()
        .unwrap()
        .iter()
        .all(|t| t["tile_key"] != pub_key));
}

#[tokio::test]
async fn proxy_ignored_containers_rbac_and_lifecycle() {
    let (app, _state, _dirs) = test_app("proxy_ignored_containers");
    let sa_cookie = setup_superadmin(&app).await;

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({
            "username": "viewer",
            "password": "ViewerPassword123",
            "role": "user"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let user_cookie = login_cookie(&app, "viewer", "ViewerPassword123").await;

    // Regular users cannot read or mutate ignored containers
    for (method, path, body) in [
        (Method::GET, "/api/proxy/ignored-containers", None),
        (
            Method::POST,
            "/api/proxy/ignored-containers",
            Some(json!({ "name": "postgres-db" })),
        ),
        (
            Method::DELETE,
            "/api/proxy/ignored-containers/postgres-db",
            None,
        ),
    ] {
        let (st, _, _) = send_req(&app, method, path, Some(&user_cookie), body).await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }

    // Initially empty
    let (st, _, list) = send_req(
        &app,
        Method::GET,
        "/api/proxy/ignored-containers",
        Some(&sa_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list, json!([]));

    // Invalid names rejected
    for bad in ["", "bad name"] {
        let (st, _, _) = send_req(
            &app,
            Method::POST,
            "/api/proxy/ignored-containers",
            Some(&sa_cookie),
            Some(json!({ "name": bad })),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
    }

    // Add and deduplicate normalized container name
    let (st, _, res) = send_req(
        &app,
        Method::POST,
        "/api/proxy/ignored-containers",
        Some(&sa_cookie),
        Some(json!({ "name": "  /Postgres-DB  " })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res["ignored"], json!(["postgres-db"]));

    let (st, _, res) = send_req(
        &app,
        Method::POST,
        "/api/proxy/ignored-containers",
        Some(&sa_cookie),
        Some(json!({ "name": "postgres-db" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res["ignored"], json!(["postgres-db"]));

    // Restore / remove
    let (st, _, res) = send_req(
        &app,
        Method::DELETE,
        "/api/proxy/ignored-containers/postgres-db",
        Some(&sa_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(res["ignored"], json!([]));

    let (st, _, list_after) = send_req(
        &app,
        Method::GET,
        "/api/proxy/ignored-containers",
        Some(&sa_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(list_after, json!([]));
}

#[tokio::test]
async fn authelia_opt_in_settings_user_sync_and_proxy_forward_auth() {
    let (app, state, dirs) = test_app("authelia_lot1");
    let sa_cookie = setup_superadmin(&app).await;

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({
            "username": "alice",
            "password": "AlicePassword123",
            "role": "user"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let user_cookie = login_cookie(&app, "alice", "AlicePassword123").await;

    // Non-admin blocked from Authelia admin endpoints
    let (st, _, _) = send_req(
        &app,
        Method::GET,
        "/api/authelia/status",
        Some(&user_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/authelia/sync",
        Some(&user_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Disabled by default
    let (st, _, settings) =
        send_req(&app, Method::GET, "/api/settings", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(settings["authelia_enabled"], json!(false));

    let (st, _, status) =
        send_req(&app, Method::GET, "/api/authelia/status", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(status["enabled"], json!(false));

    // Invalid Authelia domain and policy fail with 400
    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "authelia_domain": "bad domain!" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _, _) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "authelia_default_policy": "three_factor" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Configure base_domain and enable Authelia SSO
    let (st, _, settings) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({
            "base_domain": "example.be",
            "authelia_enabled": true,
            "authelia_default_policy": "one_factor"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(settings["authelia_enabled"], json!(true));
    assert_eq!(
        settings["effective_authelia_domain"],
        json!("auth.example.be")
    );

    // Users database & configuration.yml created with Argon2 hashes and groups
    let authelia_dir = state.config.data_dir.join("authelia");
    let users_yaml = fs::read_to_string(authelia_dir.join("users_database.yml")).unwrap();
    assert!(users_yaml.contains("$argon2"));
    assert!(users_yaml.contains("- 'admins'"));
    assert!(users_yaml.contains("'alice':"));
    assert!(users_yaml.contains("email: 'alice@example.be'"));

    let cfg_yaml = fs::read_to_string(authelia_dir.join("configuration.yml")).unwrap();
    assert!(cfg_yaml.contains("domain: 'auth.example.be'\n      policy: 'bypass'"));

    // Protected auth.example.be proxy host was registered automatically
    let (st, _, hosts) =
        send_req(&app, Method::GET, "/api/proxy/hosts", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(hosts.as_array().unwrap().iter().any(|h| {
        h["domains"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d == "auth.example.be")
            && h["is_protected"] == json!(true)
    }));

    // Create a user proxy host protected by Authelia (2FA, admins only, bypass /api/)
    let (st, _, created_host) = send_req(
        &app,
        Method::POST,
        "/api/proxy/hosts",
        Some(&sa_cookie),
        Some(json!({
            "domains": ["notes.example.be"],
            "scheme": "http",
            "forward_host": "memos",
            "forward_port": 5230,
            "authelia_policy": "two_factor",
            "authelia_access": "admins",
            "authelia_bypass_paths": "/api/, /webhooks/"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let notes_id = created_host["id"].as_i64().unwrap();
    let notes_conf =
        fs::read_to_string(dirs.nginx_conf_dir.join(format!("stackydeck-host-{notes_id}.conf")))
            .unwrap();
    assert!(notes_conf.contains("auth_request /internal/authelia/authz;"));

    let cfg_yaml_after = fs::read_to_string(authelia_dir.join("configuration.yml")).unwrap();
    assert!(cfg_yaml_after.contains("'^/api/'"));
    assert!(cfg_yaml_after.contains("subject:\n        - 'group:admins'"));
    assert!(cfg_yaml_after.contains("policy: 'two_factor'"));

    // Creating a new user hot-syncs users_database.yml
    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({
            "username": "bob",
            "password": "BobPassword123",
            "role": "user"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let users_yaml_after = fs::read_to_string(authelia_dir.join("users_database.yml")).unwrap();
    assert!(users_yaml_after.contains("'bob':"));

    // Disabling Authelia cleans up auth.example.be and removes auth_request from notes.example.be
    let (st, _, settings_off) = send_req(
        &app,
        Method::PUT,
        "/api/settings",
        Some(&sa_cookie),
        Some(json!({ "authelia_enabled": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(settings_off["authelia_enabled"], json!(false));

    let notes_conf_off =
        fs::read_to_string(dirs.nginx_conf_dir.join(format!("stackydeck-host-{notes_id}.conf")))
            .unwrap();
    assert!(!notes_conf_off.contains("auth_request /internal/authelia/authz;"));

    let (st, _, hosts_off) =
        send_req(&app, Method::GET, "/api/proxy/hosts", Some(&sa_cookie), None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(hosts_off.as_array().unwrap().iter().all(|h| {
        !h["domains"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d == "auth.example.be")
    }));
}

#[tokio::test]
async fn system_update_rollback_rbac_and_validation() {
    let (app, _state, _dirs) = test_app("update_rollback");
    let sa_cookie = setup_superadmin(&app).await;

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/users",
        Some(&sa_cookie),
        Some(json!({
            "username": "viewer",
            "password": "ViewerPassword123",
            "role": "user"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let user_cookie = login_cookie(&app, "viewer", "ViewerPassword123").await;

    let (st, _, _) = send_req(
        &app,
        Method::GET,
        "/api/system/update/versions",
        Some(&user_cookie),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let (st, _, _) = send_req(
        &app,
        Method::POST,
        "/api/system/update/apply",
        Some(&user_cookie),
        Some(json!({ "target_version": "0.10.0" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    for bad in ["bad tag!", "99.99.99", "0.9.0"] {
        let (st, _, _) = send_req(
            &app,
            Method::POST,
            "/api/system/update/apply",
            Some(&sa_cookie),
            Some(json!({ "target_version": bad })),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "expected 400 for {bad}");
    }
}
