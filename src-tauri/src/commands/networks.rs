use std::sync::Arc;
use tauri::State;

use crate::docker::models::NetworkItem;
use crate::state::AppState;

#[tauri::command]
pub async fn list_networks(state: State<'_, Arc<AppState>>) -> Result<Vec<NetworkItem>, String> {
    list_networks_core(&state).await
}

/// App-free core of [`list_networks`], shared with the MCP server.
pub(crate) async fn list_networks_core(state: &AppState) -> Result<Vec<NetworkItem>, String> {
    let client = state.get_client().await?;
    client.list_networks().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn create_network(
    state: State<'_, Arc<AppState>>,
    name: String,
    driver: String,
    subnet: Option<String>,
    gateway: Option<String>,
    internal: Option<bool>,
    attachable: Option<bool>,
) -> Result<(), String> {
    let subnet_str = subnet.as_deref().unwrap_or_default().trim();
    let gateway_str = gateway.as_deref().unwrap_or_default().trim();
    if !gateway_str.is_empty() && subnet_str.is_empty() {
        return Err("A subnet is required when specifying a gateway".to_string());
    }
    let client = state.get_client().await?;
    client
        .create_network(
            &name,
            &driver,
            subnet_str,
            gateway_str,
            internal.unwrap_or(false),
            attachable.unwrap_or(true),
            std::collections::HashMap::new(),
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remove_network(state: State<'_, Arc<AppState>>, id: String) -> Result<(), String> {
    remove_network_core(&state, &id).await
}

/// App-free core of [`remove_network`].
pub(crate) async fn remove_network_core(state: &AppState, id: &str) -> Result<(), String> {
    let id = id.trim();
    let client = state.get_client().await?;
    let networks = client.list_networks().await.map_err(|e| e.to_string())?;
    if networks
        .iter()
        .any(|n| n.protected && (n.id == id || n.name == id || (!id.is_empty() && n.id.starts_with(id))))
    {
        return Err(
            "The 'kind' network carries every cluster node. Remove the cluster \
             from the Kubernetes page instead."
                .to_string(),
        );
    }
    client.remove_network(id).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn prune_networks(state: State<'_, Arc<AppState>>) -> Result<u64, String> {
    prune_networks_core(&state).await
}

/// App-free core of [`prune_networks`].
pub(crate) async fn prune_networks_core(state: &AppState) -> Result<u64, String> {
    let client = state.get_client().await?;
    client.prune_networks().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn repair_container_network(
    state: State<'_, Arc<AppState>>,
    container_id: String,
    old_network: String,
    target_network: String,
    recreate_if_missing: bool,
) -> Result<(), String> {
    repair_container_network_core(&state, &container_id, &old_network, &target_network, recreate_if_missing).await
}

pub(crate) async fn repair_container_network_core(
    state: &AppState,
    container_id: &str,
    old_network: &str,
    target_network: &str,
    recreate_if_missing: bool,
) -> Result<(), String> {
    let client = state.get_client().await?;
    client
        .repair_container_network(container_id, old_network, target_network, recreate_if_missing)
        .await
        .map_err(|e| e.to_string())
}
