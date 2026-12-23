use rand::RngCore;
use std::env;
use std::fs;
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct Config {
    pub listen_addr: String,
    pub data_dir: PathBuf,
    pub stacks_dir: PathBuf,
    pub configs_dir: PathBuf,
    pub data_root_dir: PathBuf,
    pub nginx_conf_dir: PathBuf,
    pub letsencrypt_dir: PathBuf,
    pub nginx_container: String,
    pub certbot_container: String,
    pub app_version: String,
    pub github_repo: String,
    pub admin_domain: Option<String>,
    pub admin_email: Option<String>,
    pub admin_password: Option<String>,
    pub jwt_secret: String,
    pub cookie_secure: bool,
    pub metrics_interval_secs: u64,
    pub metrics_retention_hours: i64,
}

impl Config {
    pub fn from_env() -> Result<Self, Box<dyn std::error::Error>> {
        let listen_addr = env::var("STACKYDECK_LISTEN").unwrap_or_else(|_| "0.0.0.0:3001".to_string());
        let data_dir = PathBuf::from(env::var("STACKYDECK_DATA_DIR").unwrap_or_else(|_| "/data".to_string()));
        let stacks_dir = PathBuf::from(env::var("STACKYDECK_STACKS_DIR").unwrap_or_else(|_| "/opt/stacks".to_string()));
        let configs_dir = PathBuf::from(env::var("STACKYDECK_CONFIGS_DIR").unwrap_or_else(|_| "/opt/configs".to_string()));
        let data_root_dir = PathBuf::from(env::var("STACKYDECK_DATA_ROOT").unwrap_or_else(|_| "/opt/data".to_string()));
        let nginx_conf_dir =
            PathBuf::from(env::var("STACKYDECK_NGINX_CONF_DIR").unwrap_or_else(|_| "/etc/nginx/conf.d".to_string()));
        let letsencrypt_dir =
            PathBuf::from(env::var("STACKYDECK_LETSENCRYPT_DIR").unwrap_or_else(|_| "/etc/letsencrypt".to_string()));
        let nginx_container =
            env::var("STACKYDECK_NGINX_CONTAINER").unwrap_or_else(|_| "stackydeck-nginx".to_string());
        let certbot_container =
            env::var("STACKYDECK_CERTBOT_CONTAINER").unwrap_or_else(|_| "stackydeck-certbot".to_string());
        let app_version = env::var("STACKYDECK_VERSION")
            .ok()
            .map(|s| s.trim().trim_start_matches(|c| c == 'v' || c == 'V').to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
        let github_repo = env::var("STACKYDECK_GITHUB_REPO")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "abobier/stackydeck".to_string());
        let admin_domain = env::var("STACKYDECK_ADMIN_DOMAIN")
            .ok()
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty());
        let admin_email = env::var("STACKYDECK_ADMIN_EMAIL")
            .ok()
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty());
        let admin_password = env::var("STACKYDECK_ADMIN_PASSWORD")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let cookie_secure = env::var("STACKYDECK_COOKIE_SECURE")
            .map(|v| v == "true" || v == "1")
            .unwrap_or(false);
        let metrics_interval_secs = env::var("STACKYDECK_METRICS_INTERVAL")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(5);
        let metrics_retention_hours = env::var("STACKYDECK_METRICS_RETENTION_HOURS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(168); // 7 days

        fs::create_dir_all(&data_dir)?;
        fs::create_dir_all(&stacks_dir)?;
        let _ = fs::create_dir_all(&nginx_conf_dir);

        let jwt_secret = match env::var("STACKYDECK_JWT_SECRET") {
            Ok(s) if s.len() >= 32 => s,
            _ => {
                let secret_path = data_dir.join("jwt.secret");
                if secret_path.exists() {
                    fs::read_to_string(&secret_path)?.trim().to_string()
                } else {
                    let mut bytes = [0u8; 32];
                    rand::thread_rng().fill_bytes(&mut bytes);
                    let generated = hex::encode(bytes);
                    fs::write(&secret_path, &generated)?;
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let _ = fs::set_permissions(&secret_path, fs::Permissions::from_mode(0o600));
                    }
                    generated
                }
            }
        };

        Ok(Self {
            listen_addr,
            data_dir,
            stacks_dir,
            configs_dir,
            data_root_dir,
            nginx_conf_dir,
            letsencrypt_dir,
            nginx_container,
            certbot_container,
            app_version,
            github_repo,
            admin_domain,
            admin_email,
            admin_password,
            jwt_secret,
            cookie_secure,
            metrics_interval_secs,
            metrics_retention_hours,
        })
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("stackydeck.db")
    }
}
