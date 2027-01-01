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
            fail2ban_enabled INTEGER NOT NULL DEFAULT 0,
            authelia_policy TEXT NOT NULL DEFAULT 'none',
            authelia_access TEXT NOT NULL DEFAULT 'all',
            authelia_bypass_paths TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS redirect_hosts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            domains TEXT NOT NULL,
            forward_scheme TEXT NOT NULL DEFAULT 'https',
            forward_domain TEXT NOT NULL,
            http_code INTEGER NOT NULL DEFAULT 301,
            preserve_path INTEGER NOT NULL DEFAULT 1,
            ssl_enabled INTEGER NOT NULL DEFAULT 0,
            force_ssl INTEGER NOT NULL DEFAULT 1,
            custom_nginx TEXT NOT NULL DEFAULT '',
            enabled INTEGER NOT NULL DEFAULT 1,
            ssl_email TEXT NOT NULL DEFAULT '',
            fail2ban_enabled INTEGER NOT NULL DEFAULT 0,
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
            admin_only INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0,
            is_custom INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS backup_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            stack_name TEXT NOT NULL,
            filename TEXT NOT NULL UNIQUE,
            file_path TEXT NOT NULL,
            size_bytes INTEGER NOT NULL DEFAULT 0,
            trigger_type TEXT NOT NULL DEFAULT 'manual',
            status TEXT NOT NULL DEFAULT 'ok',
            error_message TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL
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
    let _ = conn.execute(
        "ALTER TABLE proxy_hosts ADD COLUMN fail2ban_enabled INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE app_tiles ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "UPDATE app_tiles SET created_at = updated_at WHERE created_at = 0 AND updated_at > 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE app_tiles ADD COLUMN admin_only INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE proxy_hosts ADD COLUMN authelia_policy TEXT NOT NULL DEFAULT 'none'",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE proxy_hosts ADD COLUMN authelia_access TEXT NOT NULL DEFAULT 'all'",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE proxy_hosts ADD COLUMN authelia_bypass_paths TEXT NOT NULL DEFAULT ''",
        [],
    );

    Ok(Arc::new(Mutex::new(conn)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn initializes_schema_and_is_idempotent() {
        let pool = init_db(Path::new(":memory:")).expect("init in-memory db");
        let conn = pool.lock().unwrap();
        let tables: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .unwrap();
            stmt.query_map([], |row| row.get(0))
                .unwrap()
                .filter_map(Result::ok)
                .collect()
        };
        for expected in [
            "app_tiles",
            "backup_records",
            "metrics_history",
            "proxy_hosts",
            "redirect_hosts",
            "settings",
            "users",
        ] {
            assert!(
                tables.iter().any(|t| t == expected),
                "missing table {expected}"
            );
        }
    }

    #[test]
    fn promotes_first_legacy_admin_to_superadmin_once() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let db_path = std::env::temp_dir().join(format!("stackydeck_db_test_{unique}.sqlite"));

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT NOT NULL UNIQUE,
                    password_hash TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                INSERT INTO users (username, password_hash, created_at) VALUES
                    ('first@example.com', 'hash1', 100),
                    ('second@example.com', 'hash2', 200);",
            )
            .unwrap();
        }

        let pool = init_db(&db_path).expect("migrate legacy db");
        let roles: Vec<(String, String)> = {
            let conn = pool.lock().unwrap();
            let mut stmt = conn
                .prepare("SELECT username, role FROM users ORDER BY id")
                .unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .filter_map(Result::ok)
                .collect()
        };
        assert_eq!(
            roles,
            vec![
                ("first@example.com".to_string(), "superadmin".to_string()),
                ("second@example.com".to_string(), "admin".to_string()),
            ]
        );
        drop(pool);

        // Re-running init_db is idempotent and does not promote second admin
        let pool2 = init_db(&db_path).expect("re-init migrated db");
        let roles_after: Vec<(String, String)> = {
            let conn = pool2.lock().unwrap();
            let mut stmt = conn
                .prepare("SELECT username, role FROM users ORDER BY id")
                .unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .filter_map(Result::ok)
                .collect()
        };
        assert_eq!(roles_after, roles);
        drop(pool2);
        let _ = std::fs::remove_file(&db_path);
    }

    #[test]
    fn adds_fail2ban_enabled_column_on_fresh_and_legacy_db() {
        let pool = init_db(Path::new(":memory:")).expect("init fresh db");
        {
            let conn = pool.lock().unwrap();
            let has_col: bool = conn
                .prepare("PRAGMA table_info(proxy_hosts)")
                .unwrap()
                .query_map([], |row| row.get::<_, String>(1))
                .unwrap()
                .filter_map(Result::ok)
                .any(|name| name == "fail2ban_enabled");
            assert!(has_col, "expected fail2ban_enabled on fresh proxy_hosts");
        }

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let db_path = std::env::temp_dir().join(format!("stackydeck_f2b_test_{unique}.sqlite"));
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE proxy_hosts (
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
                INSERT INTO proxy_hosts (domains, forward_host, forward_port, created_at, updated_at)
                VALUES ('app.example.be', 'my-app', 8080, 100, 100);",
            )
            .unwrap();
        }

        let pool_legacy = init_db(&db_path).expect("migrate legacy proxy_hosts");
        let val: i64 = {
            let conn = pool_legacy.lock().unwrap();
            conn.query_row(
                "SELECT fail2ban_enabled FROM proxy_hosts WHERE domains = 'app.example.be'",
                [],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(val, 0);
        drop(pool_legacy);
        let _ = std::fs::remove_file(&db_path);
    }
}
