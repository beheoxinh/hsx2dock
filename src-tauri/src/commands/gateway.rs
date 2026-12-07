use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::docker::caddy::{
    check_caddy_update as check_caddy_update_core, clear_app_hosts_entries,
    inspect_hosts_sync, install_caddy_version, is_root_ca_trusted, parse_hosts_file,
    save_raw_hosts_content, update_hosts_file, CaddyInstallStatus, CaddyUpdateInfo, GatewayRoute,
    HostsFileModel, HostsSyncStatus, CADDY_UPDATE_STEPS, CADDY_VERSION,
};
use crate::state::AppState;

#[tauri::command]
pub async fn get_gateway_status(
    state: State<'_, Arc<AppState>>,
) -> Result<CaddyInstallStatus, String> {
    gateway_status_core(&state).await
}

pub(crate) async fn gateway_status_core(state: &AppState) -> Result<CaddyInstallStatus, String> {
    let supervisor = &state.caddy;
    let paths = &supervisor.paths;
    let installed = paths.is_installed();
    let running = supervisor.is_running().await;

    // Copy out and drop the lock before touching /etc/hosts or the CA store.
    let (http_port, https_port, routes, auto_start, auto_clear_orphans) = {
        let config = state.config.read().await;
        (
            config.gateway_http_port,
            config.gateway_https_port,
            config.gateway_routes.clone(),
            config.gateway_auto_start,
            config.gateway_auto_clear_orphans,
        )
    };
    let active_version = paths.active_version();
    let version_file = paths.version_dir(&active_version).join("VERSION");
    let (hosts_status, trusted, version) = tokio::task::spawn_blocking(move || {
        let hosts_status = inspect_hosts_sync(&routes);
        let trusted = is_root_ca_trusted(installed);
        let version = if installed {
            std::fs::read_to_string(&version_file)
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or(Some(active_version))
        } else {
            None
        };
        (hosts_status, trusted, version)
    })
    .await
    .map_err(|e| e.to_string())?;

    Ok(CaddyInstallStatus {
        installed,
        version,
        latest: CADDY_VERSION.to_string(),
        path: installed.then(|| paths.binary().display().to_string()),
        running,
        admin_url: "http://127.0.0.1:2019".to_string(),
        http_port,
        https_port,
        trusted,
        hosts_synced: hosts_status.synced,
        auto_start,
        auto_clear_orphans,
    })
}

#[tauri::command]
pub async fn list_gateway_routes(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<GatewayRoute>, String> {
    let config = state.config.read().await;
    Ok(config.gateway_routes.clone())
}

#[tauri::command]
pub async fn save_gateway_routes(
    state: State<'_, Arc<AppState>>,
    routes: Vec<GatewayRoute>,
) -> Result<(), String> {
    save_gateway_routes_core(&state, routes).await
}

/// App-free core of [`save_gateway_routes`] (kind ingress exposure uses it).
pub(crate) async fn save_gateway_routes_core(
    state: &AppState,
    routes: Vec<GatewayRoute>,
) -> Result<(), String> {
    update_gateway_routes(state, move |_| Ok(routes)).await.map(|_| ())
}

/// Orders route changes end to end. Without it two saves could write in one
/// order and reach Caddy in the other (the older list winning), and a sweep
/// that read the routes, then saved its filtered copy, wiped a route the user
/// added in between.
static ROUTES_SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Read-modify-write of the route list: `edit` receives the list as it is now
/// (under the config lock) and returns the one to keep. Validated, persisted,
/// synced to `/etc/hosts` and applied to Caddy; returns the saved list.
pub(crate) async fn update_gateway_routes(
    state: &AppState,
    edit: impl FnOnce(Vec<GatewayRoute>) -> Result<Vec<GatewayRoute>, String>,
) -> Result<Vec<GatewayRoute>, String> {
    update_gateway_routes_opts(state, true, edit).await
}

/// Variant of [`update_gateway_routes`] where `/etc/hosts` sync is optional
/// (MCP defaults `sync_hosts = false` so background calls do not block on pkexec).
pub(crate) async fn update_gateway_routes_opts(
    state: &AppState,
    sync_hosts: bool,
    edit: impl FnOnce(Vec<GatewayRoute>) -> Result<Vec<GatewayRoute>, String>,
) -> Result<Vec<GatewayRoute>, String> {
    let _serial = ROUTES_SERIAL.lock().await;
    let (routes, http_port, https_port) = {
        // Save a copy, then swap: a failed write left memory holding routes
        // the disk never got, which the next unrelated save then persisted.
        let mut config = state.config.write().await;
        let routes = edit(config.gateway_routes.clone())?;
        crate::docker::caddy::validate_routes(&routes).map_err(|e| e.to_string())?;
        let mut next = config.clone();
        next.gateway_routes = routes.clone();
        next.save().await.map_err(|e| e.to_string())?;
        *config = next;
        (routes, config.gateway_http_port, config.gateway_https_port)
    };

    if sync_hosts {
        // The hosts sync goes first and off the async workers: it may wait on the
        // pkexec password dialog, which used to run with the config lock held and
        // stall every other command, and a reload failure skipped it entirely.
        // It only prompts when the managed block actually changes.
        let hosts_routes = routes.clone();
        match tokio::task::spawn_blocking(move || update_hosts_file(&hosts_routes)).await {
            Ok(Err(e)) => tracing::warn!("Auto-syncing /etc/hosts failed: {e}"),
            Err(e) => tracing::warn!("Auto-syncing /etc/hosts panicked: {e}"),
            Ok(Ok(())) => {}
        }
    }

    if state.caddy.is_running().await {
        state
            .caddy
            .apply_routes(http_port, https_port, &routes)
            .await
            .map_err(|e| format!("Routes saved, but reloading the gateway failed: {e}"))?;
    }

    Ok(routes)
}

#[tauri::command]
pub async fn toggle_gateway(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<bool, String> {
    toggle_gateway_core(&state, enabled).await
}

pub(crate) async fn toggle_gateway_core(state: &AppState, enabled: bool) -> Result<bool, String> {
    let _serial = ROUTES_SERIAL.lock().await;
    // Copy what Caddy needs and release the lock: start polls for up to 3s,
    // and a held read lock stalls every config writer (and, behind it, every
    // reader) for that long.
    let (http_port, https_port, routes) = {
        let config = state.config.read().await;
        (
            config.gateway_http_port,
            config.gateway_https_port,
            config.gateway_routes.clone(),
        )
    };
    if enabled {
        state
            .caddy
            .start(http_port, https_port, &routes)
            .await
            .map_err(|e| e.to_string())?;
    } else {
        state.caddy.stop().await.map_err(|e| e.to_string())?;
    }

    // Persist only what actually happened: saving `enabled` before a start
    // that then failed left the switch on for a gateway that never ran.
    let running = state.caddy.is_running().await;
    {
        // Save a copy first: a failed write must not leave memory and disk
        // disagreeing about whether the gateway is on.
        let mut config = state.config.write().await;
        let mut next = config.clone();
        next.gateway_enabled = running;
        next.save().await.map_err(|e| e.to_string())?;
        *config = next;
    }
    Ok(running)
}

#[tauri::command]
pub async fn trust_gateway_ca(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.caddy.trust_root_ca().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn check_hosts_sync(state: State<'_, Arc<AppState>>) -> Result<HostsSyncStatus, String> {
    let routes = state.config.read().await.gateway_routes.clone();
    tokio::task::spawn_blocking(move || inspect_hosts_sync(&routes))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sync_hosts_file(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    // `update_hosts_file` runs pkexec synchronously; the password dialog can
    // stay open for minutes. Run it off the async workers and without the
    // config lock held.
    let routes = state.config.read().await.gateway_routes.clone();
    tokio::task::spawn_blocking(move || update_hosts_file(&routes))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_gateway_auto_start(
    state: State<'_, Arc<AppState>>,
    auto_start: bool,
) -> Result<(), String> {
    let mut config = state.config.write().await;
    let mut next = config.clone();
    next.gateway_auto_start = auto_start;
    next.save().await.map_err(|e| e.to_string())?;
    *config = next;
    Ok(())
}

/// Which enabled routes' upstreams accept a TCP connection right now.
#[tauri::command]
pub async fn probe_gateway_upstreams(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<crate::docker::caddy::UpstreamProbe>, String> {
    let routes = state.config.read().await.gateway_routes.clone();
    Ok(crate::docker::caddy::probe_upstreams(&routes).await)
}

#[tauri::command]
pub async fn get_hosts_file_model(
    state: State<'_, Arc<AppState>>,
) -> Result<HostsFileModel, String> {
    let routes = state.config.read().await.gateway_routes.clone();
    tokio::task::spawn_blocking(move || parse_hosts_file(&routes))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn check_caddy_update(
    state: State<'_, Arc<AppState>>,
) -> Result<CaddyUpdateInfo, String> {
    check_caddy_update_core(&state.caddy.paths)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn install_caddy_update(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    version: String,
) -> Result<(), String> {
    install_caddy_core(Some(&app), &state, version).await.map(|_| ())
}

pub(crate) async fn install_caddy_core(
    app: Option<&AppHandle>,
    state: &AppState,
    version: String,
) -> Result<String, String> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let version = if version.trim().is_empty() {
        CADDY_VERSION.to_string()
    } else {
        version.trim().trim_start_matches('v').to_string()
    };
    let plan = crate::docker::engine::step_plan(CADDY_UPDATE_STEPS);
    let step = Arc::new(AtomicUsize::new(0));
    let handle = app.cloned();
    let seen = step.clone();
    let paths = &state.caddy.paths;
    let result = install_caddy_version(paths, &version, move |progress| {
        if let Some(index) = progress.step {
            seen.store(index, Ordering::Relaxed);
        }
        if let Some(h) = &handle {
            let _ = h.emit("engine-install-progress", &progress);
        }
    })
    .await;

    match result {
        Ok(_) => {
            // A running gateway keeps executing the old binary until it is
            // restarted, while the UI already reports the new version as
            // active. Restart it on the new one with the saved routes.
            if state.caddy.is_running().await {
                let (http_port, https_port, routes) = {
                    let config = state.config.read().await;
                    (
                        config.gateway_http_port,
                        config.gateway_https_port,
                        config.gateway_routes.clone(),
                    )
                };
                state.caddy.stop().await.map_err(|e| {
                    format!("Caddy {version} installed, but stopping the old gateway failed: {e}")
                })?;
                state
                    .caddy
                    .start(http_port, https_port, &routes)
                    .await
                    .map_err(|e| {
                        format!("Caddy {version} installed, but restarting the gateway failed: {e}")
                    })?;
            }
            Ok(version)
        }
        Err(e) => {
            let msg = format!("{e:#}");
            if let Some(app) = app {
                let failed = crate::docker::engine::InstallProgress::failed(
                    "caddy",
                    &version,
                    &plan,
                    step.load(Ordering::Relaxed),
                    msg.clone(),
                );
                let _ = app.emit("engine-install-progress", &failed);
            }
            Err(msg)
        }
    }
}

#[tauri::command]
pub async fn set_gateway_ports(
    state: State<'_, Arc<AppState>>,
    http_port: u16,
    https_port: u16,
) -> Result<(), String> {
    set_gateway_ports_core(&state, http_port, https_port).await
}

pub(crate) async fn set_gateway_ports_core(
    state: &AppState,
    http_port: u16,
    https_port: u16,
) -> Result<(), String> {
    if http_port == 0 || https_port == 0 {
        return Err("Port numbers must be greater than 0".into());
    }
    if http_port == https_port {
        return Err("HTTP and HTTPS ports must be distinct".into());
    }
    let _serial = ROUTES_SERIAL.lock().await;
    let running = state.caddy.is_running().await;
    let granted_cap = if running {
        state
            .caddy
            .ensure_ports_capability(http_port, https_port)
            .await
            .map_err(|e| format!("{e:#}"))?
    } else {
        false
    };
    let routes = {
        let mut config = state.config.write().await;
        let mut next = config.clone();
        next.gateway_http_port = http_port;
        next.gateway_https_port = https_port;
        next.save().await.map_err(|e| e.to_string())?;
        *config = next;
        config.gateway_routes.clone()
    };
    if running {
        if granted_cap {
            // A running process does not inherit file capabilities granted on
            // disk until re-exec'd; restart Caddy so it binds the privileged port.
            state
                .caddy
                .stop()
                .await
                .map_err(|e| format!("Ports saved, but stopping the gateway failed: {e}"))?;
            state
                .caddy
                .start(http_port, https_port, &routes)
                .await
                .map_err(|e| format!("Ports saved, but restarting the gateway failed: {e}"))?;
        } else {
            state
                .caddy
                .apply_routes(http_port, https_port, &routes)
                .await
                .map_err(|e| format!("Ports saved, but reloading the gateway failed: {e}"))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn save_raw_hosts(new_content: String) -> Result<(), String> {
    // pkexec blocks on the password dialog — keep it off the async workers.
    tokio::task::spawn_blocking(move || save_raw_hosts_content(&new_content))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn clear_app_hosts(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let _ = state;
    tokio::task::spawn_blocking(clear_app_hosts_entries)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Orphaned mapped routes
// ---------------------------------------------------------------------------

/// How often the sweeper looks, and how long a route's container must stay
/// missing before the route goes. `compose up --force-recreate` and the app's
/// own recreate remove a container and create one with the same name a few
/// seconds later; that must not cost the route.
const ORPHAN_TICK: Duration = Duration::from_secs(30);
const ORPHAN_GRACE: Duration = Duration::from_secs(90);

/// Ids of mapped routes (with a `container_name`) whose container is not in
/// `containers`, matched by name, full id or short id like the UI does.
pub(crate) fn orphan_route_ids(
    routes: &[GatewayRoute],
    containers: &[crate::docker::models::ContainerItem],
) -> Vec<String> {
    let mut known: HashSet<&str> = HashSet::new();
    for c in containers {
        known.insert(c.name.trim_start_matches('/'));
        known.insert(c.id.as_str());
        known.insert(c.short_id.as_str());
    }
    routes
        .iter()
        .filter(|r| {
            r.container_name
                .as_deref()
                .map(|w| w.trim().trim_start_matches('/'))
                .is_some_and(|want| !want.is_empty() && !known.contains(want))
        })
        .map(|r| r.id.clone())
        .collect()
}

/// What a sweep removed; sent to the UI as `gateway-routes-pruned`.
#[derive(Debug, Clone, serde::Serialize)]
pub struct PrunedRoutes {
    pub removed: Vec<GatewayRoute>,
    pub routes: Vec<GatewayRoute>,
}

/// Removes the routes with these ids (re-read under the lock, so a route
/// saved meanwhile is kept) and applies the new list like a normal save.
async fn remove_routes(state: &AppState, ids: &HashSet<String>) -> Result<PrunedRoutes, String> {
    // Nothing to remove: skip the save and the Caddy reload.
    {
        let config = state.config.read().await;
        if !config.gateway_routes.iter().any(|r| ids.contains(&r.id)) {
            return Ok(PrunedRoutes { removed: Vec::new(), routes: config.gateway_routes.clone() });
        }
    }
    // The split happens on the list as the save sees it, so a route saved a
    // moment ago is kept instead of being overwritten with a stale copy.
    let mut removed = Vec::new();
    let mut kept_out = Vec::new();
    let result = update_gateway_routes(state, |current| {
        let (gone, kept): (Vec<_>, Vec<_>) = current.into_iter().partition(|r| ids.contains(&r.id));
        removed = gone;
        kept_out = kept.clone();
        Ok(kept)
    })
    .await;
    match result {
        Ok(_) => {}
        // Saved; only the Caddy reload failed. The routes are gone either way.
        Err(e) if e.starts_with("Routes saved") => tracing::warn!("{e}"),
        Err(e) => return Err(e),
    }
    Ok(PrunedRoutes { removed, routes: kept_out })
}

/// Removes every mapped route whose container is gone right now (the
/// "Clear now" button: no grace period, the user asked for it).
#[tauri::command]
pub async fn clear_orphan_gateway_routes(
    state: State<'_, Arc<AppState>>,
) -> Result<PrunedRoutes, String> {
    clear_orphan_gateway_routes_core(&state).await
}

pub(crate) async fn clear_orphan_gateway_routes_core(
    state: &AppState,
) -> Result<PrunedRoutes, String> {
    state.engine_control_guard().await?;
    let client = state.get_client().await?;
    let containers = client.list_containers(true).await.map_err(|e| e.to_string())?;
    let routes = state.config.read().await.gateway_routes.clone();
    let ids: HashSet<String> = orphan_route_ids(&routes, &containers).into_iter().collect();
    remove_routes(state, &ids).await
}

pub(crate) async fn set_gateway_options_core(
    state: &AppState,
    auto_start: Option<bool>,
    auto_clear_orphans: Option<bool>,
) -> Result<(), String> {
    let mut config = state.config.write().await;
    let mut next = config.clone();
    if let Some(v) = auto_start {
        next.gateway_auto_start = v;
    }
    if let Some(v) = auto_clear_orphans {
        next.gateway_auto_clear_orphans = v;
    }
    next.save().await.map_err(|e| e.to_string())?;
    *config = next;
    Ok(())
}

#[tauri::command]
pub async fn set_gateway_auto_clear_orphans(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<(), String> {
    let mut config = state.config.write().await;
    let mut next = config.clone();
    next.gateway_auto_clear_orphans = enabled;
    next.save().await.map_err(|e| e.to_string())?;
    *config = next;
    Ok(())
}

/// Route id → when its container was first seen missing.
fn missing_since() -> &'static Mutex<HashMap<String, Instant>> {
    static M: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Updates the first-missing times with this sweep's orphans and returns the
/// ids missing for at least `grace`. Routes whose container came back drop out.
pub(crate) fn due_orphans(
    seen: &mut HashMap<String, Instant>,
    orphans: &[String],
    now: Instant,
    grace: Duration,
) -> HashSet<String> {
    let current: HashSet<&String> = orphans.iter().collect();
    seen.retain(|id, _| current.contains(id));
    for id in orphans {
        seen.entry(id.clone()).or_insert(now);
    }
    seen.iter()
        .filter(|(_, since)| now.duration_since(**since) >= grace)
        .map(|(id, _)| id.clone())
        .collect()
}

/// Remembers the sweeper's last failure so a route that cannot be removed is
/// logged once, not every 30 s tick. A new message logs again; a success logs
/// the recovery once.
#[derive(Default)]
pub(crate) struct SweepErrorLog {
    last: Option<String>,
}

impl SweepErrorLog {
    /// True when this failure should be logged.
    pub(crate) fn record_failure(&mut self, msg: &str) -> bool {
        if self.last.as_deref() == Some(msg) {
            return false;
        }
        self.last = Some(msg.to_string());
        true
    }

    /// True when this success ends a failure streak (log the recovery).
    pub(crate) fn record_success(&mut self) -> bool {
        self.last.take().is_some()
    }
}

/// Background sweep for `gateway_auto_clear_orphans`, every 30 s.
pub fn spawn_orphan_route_sweeper(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut errors = SweepErrorLog::default();
        loop {
            tokio::time::sleep(ORPHAN_TICK).await;
            let Some(state) = app.try_state::<Arc<AppState>>().map(|s| s.inner().clone()) else {
                continue;
            };
            let lock = || missing_since().lock().unwrap_or_else(|e| e.into_inner());
            // Gateway routes are local; never compare them against a remote endpoint's containers.
            if state.engine_control_guard().await.is_err() {
                lock().clear();
                continue;
            }
            let (enabled, routes) = {
                let cfg = state.config.read().await;
                (cfg.gateway_auto_clear_orphans, cfg.gateway_routes.clone())
            };
            if !enabled || routes.iter().all(|r| r.container_name.as_deref().unwrap_or("").trim().is_empty()) {
                lock().clear();
                continue;
            }
            // Engine down or the list failed: nothing is known to be gone.
            let Ok(client) = state.get_client().await else { continue };
            let cached = {
                let guard = state.cached_containers.read().await;
                guard
                    .as_ref()
                    .filter(|(ts, _)| ts.elapsed() < Duration::from_secs(15))
                    .map(|(_, list)| list.clone())
            };
            let containers = match cached {
                Some(list) => list,
                None => {
                    let Ok(list) = client.list_containers(true).await else { continue };
                    list
                }
            };
            // An empty engine (fresh data dir, mid-reset) would orphan every
            // route at once; leave that to the manual "Clear now".
            if containers.is_empty() {
                continue;
            }
            let orphans = orphan_route_ids(&routes, &containers);
            let due = due_orphans(&mut lock(), &orphans, Instant::now(), ORPHAN_GRACE);
            if due.is_empty() {
                continue;
            }
            match remove_routes(&state, &due).await {
                Ok(pruned) => {
                    if errors.record_success() {
                        tracing::info!("Gateway: clearing orphaned routes works again");
                    }
                    if !pruned.removed.is_empty() {
                        {
                            let mut seen = lock();
                            for r in &pruned.removed {
                                seen.remove(&r.id);
                            }
                        }
                        tracing::info!(
                            "Gateway: removed {} route(s) whose container is gone: {}",
                            pruned.removed.len(),
                            pruned.removed.iter().map(|r| r.domain.as_str()).collect::<Vec<_>>().join(", ")
                        );
                        let _ = app.emit("gateway-routes-pruned", &pruned);
                    }
                }
                Err(e) => {
                    if errors.record_failure(&e) {
                        tracing::warn!("Gateway: clearing orphaned routes failed: {e}");
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod orphan_tests {
    use super::*;
    use crate::docker::models::ContainerItem;

    fn route(id: &str, container: Option<&str>) -> GatewayRoute {
        GatewayRoute {
            id: id.into(),
            domain: format!("{id}.localhost"),
            target: "127.0.0.1:8080".into(),
            path: None,
            strip_prefix: None,
            container_name: container.map(Into::into),
            group_name: None,
            note: None,
            enabled: true,
            auto_detected: false,
        }
    }

    fn container(name: &str, id: &str) -> ContainerItem {
        ContainerItem {
            id: id.into(),
            short_id: id.chars().take(12).collect(),
            name: name.into(),
            ..Default::default()
        }
    }

    #[test]
    fn only_mapped_routes_with_a_missing_container_are_orphans() {
        let routes = vec![
            route("a", Some("web")),
            route("b", Some("gone")),
            route("c", None),
            route("d", Some("  ")),
            route("e", Some("0123456789ab")),
            route("f", Some("/web")),
        ];
        let containers = vec![container("/web", "0123456789abcdef")];
        // Names match with or without Docker's leading slash; ids by full or short form.
        assert_eq!(orphan_route_ids(&routes, &containers), vec!["b".to_string()]);
    }

    #[test]
    fn a_route_goes_only_after_the_grace_period_and_resets_when_back() {
        let mut seen = HashMap::new();
        let t0 = Instant::now();
        let grace = Duration::from_secs(90);
        let ids = vec!["b".to_string()];
        assert!(due_orphans(&mut seen, &ids, t0, grace).is_empty());
        assert!(due_orphans(&mut seen, &ids, t0 + Duration::from_secs(60), grace).is_empty());
        // Back (recreated with the same name): the clock resets.
        assert!(due_orphans(&mut seen, &[], t0 + Duration::from_secs(70), grace).is_empty());
        assert!(due_orphans(&mut seen, &ids, t0 + Duration::from_secs(80), grace).is_empty());
        assert!(due_orphans(&mut seen, &ids, t0 + Duration::from_secs(160), grace).is_empty());
        let due = due_orphans(&mut seen, &ids, t0 + Duration::from_secs(171), grace);
        assert_eq!(due, HashSet::from(["b".to_string()]));
    }

    #[test]
    fn a_repeating_sweep_error_logs_once_and_recovery_logs_once() {
        let mut log = SweepErrorLog::default();
        assert!(log.record_failure("registry down"), "first failure is logged");
        assert!(!log.record_failure("registry down"), "same error is not logged again");
        assert!(log.record_failure("disk full"), "a changed error is logged");
        assert!(log.record_success(), "recovery is logged");
        assert!(!log.record_success(), "steady success is silent");
        assert!(log.record_failure("registry down"), "a new failure streak logs again");
    }
}
