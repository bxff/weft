//! Loopback health endpoint + shared daemon state. The single HTTP surface,
//! bound to loopback for `weft doctor`; never exposed off-device.

use axum::{extract::State, routing::get, Json, Router};
use serde_json::json;
use tokio::sync::broadcast;

use crate::{encrypted::OfflineHistory, store::Store};

#[derive(Clone)]
pub struct AppState {
    pub store: Store,
    pub dbus: Option<crate::dbus::Bus>,
    /// Local notebook ID and, for a native page save, its page ID.
    pub events: broadcast::Sender<(String, Option<String>)>,
    pub firmware: String,
    pub model: String,
    pub templates_dir: std::path::PathBuf,
}

/// The daemon's only HTTP route: a health probe for `weft doctor`.
pub fn health_router(state: AppState, offline: Option<OfflineHistory>) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .with_state((state, offline))
}

async fn health(
    State((state, offline)): State<(AppState, Option<OfflineHistory>)>,
) -> Json<serde_json::Value> {
    let mut result = json!({
        "daemon": "rmsyncd",
        "version": env!("CARGO_PKG_VERSION"),
        "firmware": state.firmware,
        "model": state.model,
        "dbus": state.dbus.is_some(),
    });
    if let Some(history) = offline {
        result["historyPending"] = json!(history.pending());
    }
    Json(result)
}
