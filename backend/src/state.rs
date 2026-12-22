use crate::config::Config;
use crate::db::DbPool;
use crate::metrics::MetricsSnapshot;
use crate::update::UpdateInfo;
use bollard::Docker;
use std::sync::Arc;
use tokio::sync::{broadcast, RwLock};

#[derive(Clone)]
pub struct AppState {
    pub config: Config,
    pub db: DbPool,
    pub docker: Option<Docker>,
    pub latest_metrics: Arc<RwLock<Option<MetricsSnapshot>>>,
    pub metrics_tx: broadcast::Sender<MetricsSnapshot>,
    pub update_cache: Arc<RwLock<Option<UpdateInfo>>>,
}
