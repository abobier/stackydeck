mod apps;
mod auth;
mod authelia;
mod backups;
mod config;
mod db;
mod docker_api;
mod docker_run_parser;
mod metrics;
mod proxy;
mod security;
mod security_admin;
mod settings;
mod stacks;
mod state;
mod system_updates;
mod update;
#[cfg(test)]
mod integration_tests;

use crate::config::Config;
use crate::state::AppState;
use axum::{
    extract::DefaultBodyLimit,
    http::{header, StatusCode, Uri},
    middleware,
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Router,
};
use bollard::Docker;
use rust_embed::RustEmbed;
use std::sync::Arc;
use tokio::sync::{broadcast, RwLock};
use tower_http::trace::TraceLayer;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[derive(RustEmbed)]
#[folder = "../frontend/dist"]
struct FrontendAssets;

async fn serve_spa(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let target = if path.is_empty() { "index.html" } else { path };

    if let Some(asset) = FrontendAssets::get(target) {
        let mime = mime_guess::from_path(target).first_or_octet_stream();
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, mime.as_ref())],
            asset.data,
        )
            .into_response();
    }

    if let Some(index) = FrontendAssets::get("index.html") {
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            index.data,
        )
            .into_response();
    }

    (
        StatusCode::NOT_FOUND,
        "Frontend not built (run `npm run build` in frontend/).",
    )
        .into_response()
}

pub(crate) fn build_app(app_state: AppState) -> Router {
    let public_api = Router::new()
        .route("/api/auth/status", get(auth::status))
        .route("/api/auth/setup", post(auth::setup))
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/logout", post(auth::logout))
        .route("/api/homepage/apps", get(apps::list_homepage_apps));

    let authenticated_api = Router::new()
        .route("/api/auth/password", post(auth::change_password))
        // Metrics & host security stats (read-only)
        .route("/api/metrics/current", get(metrics::get_current))
        .route("/api/metrics/history", get(metrics::get_history))
        .route("/api/ws/metrics", get(metrics::ws_metrics))
        .route("/api/security/stats", get(security::get_security_stats))
        .route("/api/system/host-updates", get(system_updates::get_host_updates))
        // Read-only containers list for Dashboard & apps launcher list
        .route("/api/containers", get(docker_api::list_containers))
        .route("/api/apps", get(apps::list_apps))
        .route("/api/apps/categories", get(apps::list_app_categories))
        .layer(middleware::from_fn_with_state(
            app_state.clone(),
            auth::require_auth,
        ));

    let admin_api = Router::new()
        // User & role management
        .route("/api/users", get(auth::list_users).post(auth::create_user))
        .route(
            "/api/users/:id",
            put(auth::update_user).delete(auth::delete_user),
        )
        // System updates & settings
        .route("/api/system/update", get(update::check_update))
        .route("/api/system/update/apply", post(update::apply_update))
        .route(
            "/api/system/update/versions",
            get(update::list_rollback_versions),
        )
        .route(
            "/api/settings",
            get(settings::get_settings).put(settings::update_settings),
        )
        // Docker container management
        .route(
            "/api/containers/updates",
            get(docker_api::check_container_updates),
        )
        .route(
            "/api/containers/update-all",
            post(docker_api::update_all_containers),
        )
        .route("/api/containers/prune", post(docker_api::prune_docker))
        .route("/api/containers/bulk", post(docker_api::bulk_container_action))
        .route(
            "/api/containers/:id/update",
            post(docker_api::update_container),
        )
        .route("/api/containers/:id/start", post(docker_api::start_container))
        .route("/api/containers/:id/stop", post(docker_api::stop_container))
        .route("/api/containers/:id/restart", post(docker_api::restart_container))
        .route("/api/containers/:id", delete(docker_api::remove_container))
        .route("/api/containers/:id/logs", get(docker_api::get_container_logs))
        .route("/api/ws/containers/:id/logs", get(docker_api::ws_container_logs))
        .route("/api/ws/containers/:id/exec", get(docker_api::ws_container_exec))
        // Applications launcher management
        .route("/api/apps", post(apps::create_app_tile))
        .route(
            "/api/apps/:key",
            put(apps::save_app_tile).delete(apps::delete_app_tile),
        )
        // Compose stacks
        .route("/api/stacks", get(stacks::list_stacks).post(stacks::create_stack))
        .route("/api/stacks/convert-run", post(stacks::convert_run_endpoint))
        .route("/api/stacks/parse-wizard", post(stacks::parse_wizard_endpoint))
        .route("/api/stacks/bulk", post(stacks::bulk_stack_action))
        .route(
            "/api/stacks/bulk/stream",
            post(stacks::bulk_stack_action_stream),
        )
        .route(
            "/api/stacks/:name",
            get(stacks::get_stack)
                .put(stacks::save_stack)
                .delete(stacks::delete_stack),
        )
        .route("/api/stacks/:name/action", post(stacks::stack_action))
        .route(
            "/api/stacks/:name/action/stream",
            post(stacks::stack_action_stream),
        )
        .route("/api/stacks/:name/prune", post(docker_api::prune_stack_docker))
        .route("/api/stacks/:name/logs", get(stacks::get_stack_logs))
        .route("/api/ws/stacks/:name/logs", get(stacks::ws_stack_logs))
        // Stack Backups, Export & Import
        .route("/api/backups", get(backups::list_backups))
        .route("/api/backups/run", post(backups::run_backup))
        .route("/api/backups/full/run", post(backups::run_full_backup))
        .route("/api/backups/export", post(backups::export_stack))
        .route("/api/backups/export-batch", post(backups::export_stacks_batch))
        .route("/api/backups/bulk-delete", post(backups::delete_backups_bulk))
        .route("/api/backups/schedule", put(backups::update_schedule))
        .route(
            "/api/backups/import/inspect",
            post(backups::inspect_import).layer(DefaultBodyLimit::disable()),
        )
        .route("/api/backups/import/commit", post(backups::commit_import))
        .route(
            "/api/backups/import/stage/:token",
            delete(backups::cancel_import_stage),
        )
        .route("/api/backups/:id/download", get(backups::download_backup))
        .route("/api/backups/:id/restore", post(backups::restore_backup))
        .route("/api/backups/:id", delete(backups::delete_backup))
        // Nginx Proxy & SSL
        .route("/api/proxy/hosts", get(proxy::list_hosts).post(proxy::create_host))
        .route("/api/proxy/hosts/bulk", post(proxy::bulk_hosts_action))
        .route(
            "/api/proxy/hosts/:id",
            put(proxy::update_host).delete(proxy::delete_host),
        )
        .route("/api/proxy/hosts/:id/ssl", post(proxy::issue_ssl))
        .route(
            "/api/proxy/redirects",
            get(proxy::list_redirects).post(proxy::create_redirect),
        )
        .route("/api/proxy/redirects/bulk", post(proxy::bulk_redirects_action))
        .route(
            "/api/proxy/redirects/:id",
            put(proxy::update_redirect).delete(proxy::delete_redirect),
        )
        .route(
            "/api/proxy/redirects/:id/ssl",
            post(proxy::issue_redirect_ssl),
        )
        .route("/api/proxy/reload", post(proxy::reload_nginx))
        .route("/api/proxy/renew", post(proxy::renew_all_ssl))
        .route("/api/proxy/fail2ban-info", get(proxy::fail2ban_info))
        .route(
            "/api/proxy/ignored-containers",
            get(proxy::list_ignored_containers).post(proxy::ignore_container),
        )
        .route(
            "/api/proxy/ignored-containers/:name",
            delete(proxy::unignore_container),
        )
        // Authelia SSO management (Lot 1: opt-in Forward Auth)
        .route("/api/authelia/status", get(authelia::status_endpoint))
        .route("/api/authelia/sync", post(authelia::sync_endpoint))
        .route(
            "/api/proxy/pending-migrations",
            get(proxy::pending_migrations),
        )
        .route(
            "/api/proxy/migrate-base-domain",
            post(proxy::migrate_base_domain_hosts),
        )
        // Live security management (Fail2ban & UFW)
        .route("/api/security/config", get(security_admin::get_security_config))
        .route("/api/security/fail2ban/ban", post(security_admin::fail2ban_ban))
        .route("/api/security/fail2ban/unban", post(security_admin::fail2ban_unban))
        .route(
            "/api/security/fail2ban/unban-bulk",
            post(security_admin::fail2ban_unban_bulk),
        )
        .route(
            "/api/security/fail2ban/jails/:name",
            put(security_admin::fail2ban_update_jail),
        )
        .route(
            "/api/security/fail2ban/reload",
            post(security_admin::fail2ban_reload),
        )
        .route(
            "/api/security/fail2ban/setup-proxy-jail",
            post(security_admin::fail2ban_setup_proxy_jail),
        )
        .route(
            "/api/security/firewall/toggle",
            post(security_admin::firewall_toggle),
        )
        .route(
            "/api/security/firewall/defaults",
            put(security_admin::firewall_update_defaults),
        )
        .route(
            "/api/security/firewall/rules",
            post(security_admin::firewall_add_rule),
        )
        .route(
            "/api/security/firewall/rules/bulk-delete",
            post(security_admin::firewall_delete_rules_bulk),
        )
        .route(
            "/api/security/firewall/rules/:num",
            delete(security_admin::firewall_delete_rule),
        )
        .route(
            "/api/security/firewall/reload",
            post(security_admin::firewall_reload),
        )
        .layer(middleware::from_fn_with_state(
            app_state.clone(),
            auth::require_admin,
        ));

    Router::new()
        .merge(public_api)
        .merge(authenticated_api)
        .merge(admin_api)
        .fallback(serve_spa)
        .layer(middleware::from_fn_with_state(
            app_state.clone(),
            auth::enforce_homepage_host_isolation,
        ))
        .with_state(app_state)
        .layer(TraceLayer::new_for_http())
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "stackydeck=info,tower_http=info".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    let cfg = Config::from_env()?;
    let db_pool = db::init_db(&cfg.db_path())?;

    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("reset-admin") {
        let email = args
            .get(2)
            .map(String::as_str)
            .or(cfg.admin_email.as_deref())
            .unwrap_or("");
        let password = args
            .get(3)
            .map(String::as_str)
            .or(cfg.admin_password.as_deref())
            .unwrap_or("");
        match auth::reset_admin_user(&db_pool, email, password) {
            Ok(username) => {
                println!("Admin account reset for {username}.");
                return Ok(());
            }
            Err(e) => {
                eprintln!("Error: {e}");
                std::process::exit(1);
            }
        }
    }

    if args.get(1).map(String::as_str) == Some("list-domains") {
        let (metrics_tx, _) = broadcast::channel(8);
        let cli_state = AppState {
            config: cfg.clone(),
            db: db_pool,
            docker: None,
            latest_metrics: Arc::new(RwLock::new(None)),
            metrics_tx,
            update_cache: Arc::new(RwLock::new(None)),
        };
        println!("{}", proxy::cli_list_domains(&cli_state));
        return Ok(());
    }

    if args.get(1).map(String::as_str) == Some("recover-domain") {
        let Some(domain) = args.get(2).map(String::as_str) else {
            eprintln!("Usage: stackydeck recover-domain <deck.domain.com> [--email <addr>] [--no-ssl]");
            std::process::exit(1);
        };
        let mut email_override: Option<String> = None;
        let mut no_ssl = false;
        let mut i = 3usize;
        while i < args.len() {
            match args[i].as_str() {
                "--no-ssl" => no_ssl = true,
                "--email" => {
                    if let Some(val) = args.get(i + 1) {
                        email_override = Some(val.clone());
                        i += 1;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        let docker = match Docker::connect_with_local_defaults() {
            Ok(d) => match d.ping().await {
                Ok(_) => Some(d),
                Err(_) => None,
            },
            Err(_) => None,
        };
        let (metrics_tx, _) = broadcast::channel(8);
        let cli_state = AppState {
            config: cfg.clone(),
            db: db_pool,
            docker,
            latest_metrics: Arc::new(RwLock::new(None)),
            metrics_tx,
            update_cache: Arc::new(RwLock::new(None)),
        };
        match proxy::cli_recover_domain(&cli_state, domain, email_override.as_deref(), no_ssl).await
        {
            Ok(msg) => {
                println!("{msg}");
                return Ok(());
            }
            Err(e) => {
                eprintln!("Error: {e}");
                std::process::exit(1);
            }
        }
    }

    let docker = match Docker::connect_with_local_defaults() {
        Ok(d) => match d.ping().await {
            Ok(_) => {
                tracing::info!("Connected to Docker daemon.");
                Some(d)
            }
            Err(e) => {
                tracing::warn!("Docker ping failed: {e}");
                None
            }
        },
        Err(e) => {
            tracing::warn!("Failed to connect to Docker: {e}");
            None
        }
    };

    let (metrics_tx, _) = broadcast::channel(64);
    let app_state = AppState {
        config: cfg.clone(),
        db: db_pool,
        docker,
        latest_metrics: Arc::new(RwLock::new(None)),
        metrics_tx,
        update_cache: Arc::new(RwLock::new(None)),
    };

    auth::bootstrap_admin_user(&app_state);
    let _ = settings::write_effective_global_env_file(&app_state);
    metrics::spawn_collector(app_state.clone());
    backups::spawn_scheduler(app_state.clone());
    proxy::sync_all_configs(&app_state).await;
    proxy::bootstrap_admin_host(app_state.clone()).await;
    let _ = proxy::sync_homepage_host(&app_state).await;
    let _ = proxy::sync_fallback_404_config(&app_state, false).await;
    if authelia::effective_authelia_enabled(&app_state) {
        let _ = authelia::sync_authelia(&app_state, false).await;
    }

    let app = build_app(app_state);

    let listener = tokio::net::TcpListener::bind(&cfg.listen_addr).await?;
    tracing::info!("StackyDeck listening on http://{}", cfg.listen_addr);
    axum::serve(listener, app).await?;

    Ok(())
}
