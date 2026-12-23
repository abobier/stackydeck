use rusqlite::{Connection, Result};
use std::path::Path;
use std::sync::{Arc, Mutex};

pub type DbPool = Arc<Mutex<Connection>>;

pub fn init_db(path: &Path) -> Result<DbPool> {
    let conn = Connection::open(path)?;
    conn.execute_batch(
        "
        PRAGMA auto_vacuum = INCREMENTAL;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA cache_size = -2000;
        PRAGMA mmap_size = 0;
        PRAGMA temp_store = FILE;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'admin',
            must_change_password INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS metrics_history (
            ts INTEGER PRIMARY KEY,
            cpu_percent REAL NOT NULL,
            mem_used_bytes INTEGER NOT NULL,
            mem_total_bytes INTEGER NOT NULL,
            swap_used_bytes INTEGER NOT NULL,
            swap_total_bytes INTEGER NOT NULL,
            disk_used_bytes INTEGER NOT NULL,
            disk_total_bytes INTEGER NOT NULL,
            net_rx_bps REAL NOT NULL,
            net_tx_bps REAL NOT NULL,
            load_1 REAL NOT NULL
        );

        CREATE TABLE IF NOT EXISTS proxy_hosts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            domains TEXT NOT NULL,
            scheme TEXT NOT NULL DEFAULT 'http',
            forward_host TEXT NOT NULL,
            forward_port INTEGER NOT NULL,
            ssl_enabled INTEGER NOT NULL DEFAULT 0,
            force_ssl INTEGER NOT NULL DEFAULT 0,
            websockets INTEGER NOT NULL DEFAULT 1,
            client_max_body_size TEXT NOT NULL DEFAULT '50m',
            custom_nginx TEXT NOT NULL DEFAULT '',
            enabled INTEGER NOT NULL DEFAULT 1,
            ssl_email TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_tiles (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            tile_key TEXT NOT NULL UNIQUE,
            display_name TEXT NOT NULL DEFAULT '',
            description TEXT NOT NULL DEFAULT '',
            url TEXT NOT NULL DEFAULT '',
            icon_url TEXT NOT NULL DEFAULT '',
            icon_name TEXT NOT NULL DEFAULT '',
            accent TEXT NOT NULL DEFAULT 'sky',
            category TEXT NOT NULL DEFAULT '',
            stack_name TEXT NOT NULL DEFAULT '',
            proxy_host_id INTEGER,
            hidden INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0,
            is_custom INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
        );
        ",
    )?;

    // Idempotent migrations for existing databases
    let _ = conn.execute(
        "ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'",
        [],
    );
    let _ = conn.execute(
        "UPDATE users
         SET role = 'superadmin'
         WHERE id = (SELECT MIN(id) FROM users WHERE LOWER(role) = 'admin')
           AND NOT EXISTS (SELECT 1 FROM users WHERE LOWER(role) = 'superadmin')",
        [],
    );

    Ok(Arc::new(Mutex::new(conn)))
}
