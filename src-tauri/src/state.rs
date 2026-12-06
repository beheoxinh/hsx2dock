use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{mpsc, RwLock};

use crate::config::AppConfig;
use crate::docker::client::DockerClient;
use crate::docker::engine::{EngineManager, EnginePaths};
use crate::docker::kind::KindPaths;
use crate::docker::models::DaemonState;

/// One live interactive exec session. `stdin_tx` feeds the container-side
/// writer (dropping it closes stdin); `task` is the output-relay task.
pub struct ExecSession {
    /// The exec id on the engine, kept so resize calls don't need the container.
    pub exec_id: String,
    pub stdin_tx: mpsc::UnboundedSender<Vec<u8>>,
    pub task: tokio::task::JoinHandle<()>,
}

pub struct AppState {
    pub client: Arc<RwLock<Option<DockerClient>>>,
    pub engine: Arc<EngineManager>,
    pub config: Arc<RwLock<AppConfig>>,
    /// One build at a time; the guard also drives the UI's Cancel affordance.
    pub build_running: Arc<std::sync::atomic::AtomicBool>,
    /// Set by `cancel_image_build`; the build stream polls it and aborts.
    pub build_cancel: Arc<std::sync::atomic::AtomicBool>,
    /// Live interactive exec sessions (backend→frontend events; stdin flows in
    /// through Tauri commands).
    pub exec_sessions: Arc<RwLock<HashMap<String, ExecSession>>>,
    /// Isolated kind (Kubernetes IN Docker) binary + kubeconfig layout.
    pub kind: KindPaths,
    /// Mirror of `AppConfig::close_to_tray`. The window-close handler runs on
    /// the GTK thread and must decide synchronously, so it reads this instead
    /// of awaiting the config lock.
    pub close_to_tray: Arc<std::sync::atomic::AtomicBool>,
    /// The loopback MCP HTTP server, when Settings has it enabled. Holding the
    /// value is what keeps it alive; setting it to `None` stops it.
    pub mcp_server: Arc<RwLock<Option<crate::mcp::http::RunningServer>>>,
    /// Caddy Gateway supervisor for routing HTTP/HTTPS requests to local containers
    pub caddy: Arc<crate::docker::caddy::CaddySupervisor>,
    /// Cached live container stats shared across background monitoring and tray
    pub cached_stats: Arc<RwLock<HashMap<String, crate::docker::models::ContainerStats>>>,
    /// In-flight container/group lifecycle operations (pending spinners).
    pub ops: Arc<crate::ops::OpsRegistry>,
    /// When the cached client last answered a ping. Every command used to
    /// ping before doing its real work; a fresh check is reused for a few
    /// seconds instead, which halves the round trips of a bulk action.
    client_checked: std::sync::Mutex<Option<std::time::Instant>>,
    /// Bumped by `invalidate_client`. A client is only stored (and a cached
    /// one only trusted) when it was built in the current generation, so an
    /// endpoint switch cannot be undone by a connect that was already in
    /// flight against the old endpoint.
    client_gen: std::sync::atomic::AtomicU64,
    cached_gen: std::sync::atomic::AtomicU64,
    /// Serialises background restart-policy reconciliation passes.
    pub restart_policy_lock: Arc<tokio::sync::Mutex<()>>,
    /// A reconciliation pass is already queued; further saves just ride it.
    pub restart_policy_pending: Arc<std::sync::atomic::AtomicBool>,
    /// Restart policy last seen/applied per container id, so a group edit
    /// does not inspect every container on the engine again.
    pub restart_policy_seen: Arc<std::sync::Mutex<HashMap<String, (String, std::time::Instant)>>>,
    /// Notified whenever `invalidate_client()` switches or resets the active endpoint.
    pub endpoint_changed: Arc<tokio::sync::Notify>,
}

/// How long a successful ping vouches for the cached client.
const CLIENT_HEALTH_TTL: std::time::Duration = std::time::Duration::from_secs(3);

impl AppState {
    pub async fn new() -> Self {
        let config = AppConfig::load().await.unwrap_or_default();
        let paths = EnginePaths::with_custom_data_root(Some(&config.data_root));
        let engine = Arc::new(EngineManager::new(paths));
        let is_remote = !matches!(config.active_endpoint.as_deref(), None | Some("local"));
        let client = if is_remote {
            // Connect lazily via `get_client()` so a remote endpoint never
            // hits the local bundled socket at startup.
            None
        } else {
            let socket = engine.socket();
            match DockerClient::connect(Some(&socket)) {
                Ok(c) => Some(c),
                Err(e) => {
                    tracing::warn!("Failed initial connection to Docker: {e}");
                    None
                }
            }
        };

        let close_to_tray = config.close_to_tray;
        let caddy = Arc::new(crate::docker::caddy::CaddySupervisor::new());

        Self {
            client: Arc::new(RwLock::new(client)),
            engine,
            config: Arc::new(RwLock::new(config)),
            build_running: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            build_cancel: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            exec_sessions: Arc::new(RwLock::new(HashMap::new())),
            kind: KindPaths::for_app(),
            close_to_tray: Arc::new(std::sync::atomic::AtomicBool::new(close_to_tray)),
            mcp_server: Arc::new(RwLock::new(None)),
            caddy,
            cached_stats: Arc::new(RwLock::new(HashMap::new())),
            ops: Arc::new(crate::ops::OpsRegistry::default()),
            client_checked: std::sync::Mutex::new(None),
            restart_policy_lock: Arc::new(tokio::sync::Mutex::new(())),
            restart_policy_pending: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            restart_policy_seen: Arc::new(std::sync::Mutex::new(HashMap::new())),
            endpoint_changed: Arc::new(tokio::sync::Notify::new()),
            client_gen: std::sync::atomic::AtomicU64::new(0),
            cached_gen: std::sync::atomic::AtomicU64::new(0),
        }
    }

    pub fn daemon_state(&self) -> DaemonState {
        if !self.engine.is_installed() {
            return DaemonState::Stopped;
        }
        if self.engine.is_running() {
            return DaemonState::Running;
        }
        if self.engine.socket_live() {
            return DaemonState::Running;
        }
        DaemonState::Stopped
    }

    pub async fn get_client(&self) -> Result<DockerClient, String> {
        use std::sync::atomic::Ordering;
        let gen = self.client_gen.load(Ordering::Acquire);
        let cached = self
            .client
            .read()
            .await
            .clone()
            .filter(|_| self.cached_gen.load(Ordering::Acquire) == gen);
        if let Some(c) = cached {
            let fresh = self
                .client_checked
                .lock()
                .ok()
                .and_then(|g| *g)
                .is_some_and(|t| t.elapsed() < CLIENT_HEALTH_TTL);
            if fresh {
                return Ok(c);
            }
            if c.is_healthy().await {
                self.mark_client_checked();
                return Ok(c);
            }
        }
        if let Ok(mut g) = self.client_checked.lock() {
            *g = None;
        }

        let remote = {
            let cfg = self.config.read().await;
            match cfg.active_endpoint.as_deref() {
                None | Some("local") => None,
                Some(id) => {
                    let ep = cfg
                        .endpoints
                        .iter()
                        .find(|e| e.id == id)
                        .cloned()
                        .ok_or_else(|| format!("Active endpoint '{id}' no longer exists"))?;
                    Some(ep)
                }
            }
        };

        // Connect and ping without the write lock: a dead endpoint used to
        // hold it for the whole ping and stall every command behind it.
        let client = match remote {
            Some(ep) => {
                DockerClient::connect_for_endpoint(&ep.kind, &ep.uri, Some(&self.engine.socket()))
                    .map_err(|e| format!("Endpoint '{}' unreachable: {e}", ep.name))?
            }
            None => {
                let socket = self.engine.socket();
                DockerClient::connect(Some(&socket))
                    .map_err(|e| format!("Docker daemon not reachable: {e}"))?
            }
        };
        let client = match client.ping().await {
            Ok(_) => client,
            Err(e) => return Err(format!("Docker daemon not reachable: {e}")),
        };
        let mut write_guard = self.client.write().await;
        if self.client_gen.load(Ordering::Acquire) == gen {
            *write_guard = Some(client.clone());
            self.cached_gen.store(gen, Ordering::Release);
            drop(write_guard);
            self.mark_client_checked();
        }
        Ok(client)
    }

    fn mark_client_checked(&self) {
        if let Ok(mut g) = self.client_checked.lock() {
            *g = Some(std::time::Instant::now());
        }
    }

    /// Stats for one container: the background monitor's sample when it has
    /// one (already correct and free), otherwise a fresh two-cycle sample.
    pub async fn container_stats(
        &self,
        client: &DockerClient,
        id: &str,
    ) -> anyhow::Result<crate::docker::models::ContainerStats> {
        {
            let cache = self.cached_stats.read().await;
            if let Some(s) = cache.get(id) {
                return Ok(s.clone());
            }
            if id.len() >= 12 {
                if let Some((_, s)) = cache.iter().find(|(k, _)| k.starts_with(id)) {
                    return Ok(s.clone());
                }
            }
        }
        client.container_stats(id).await
    }

    /// Engine lifecycle commands talk to the daemon this app owns, so they
    /// must not act on a remote endpoint by accident. Returns the error to
    /// surface when one is active.
    pub async fn engine_control_guard(&self) -> Result<(), String> {
        let active = { self.config.read().await.active_endpoint.clone() };
        let id = match active.as_deref() {
            None | Some("local") => return Ok(()),
            Some(id) => id.to_string(),
        };
        let name = {
            let cfg = self.config.read().await;
            cfg.endpoints
                .iter()
                .find(|e| e.id == id)
                .map(|e| e.name.clone())
                .unwrap_or_else(|| id.clone())
        };
        Err(format!(
            "Engine controls are unavailable while the remote endpoint '{name}' is active"
        ))
    }

    /// Drops the cached client so the next `get_client` reconnects to whatever
    /// the active endpoint is now.
    pub fn invalidate_client(&self) {
        self.client_gen
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        if let Ok(mut g) = self.client_checked.lock() {
            *g = None;
        }
        if let Ok(mut guard) = self.client.try_write() {
            *guard = None;
        }
        // Sampled stats belong to the endpoint they were read from. When the
        // lock is busy the monitor clears them on its next pass anyway.
        if let Ok(mut stats) = self.cached_stats.try_write() {
            stats.clear();
        }
        self.endpoint_changed.notify_waiters();
    }

    /// Returns the `DOCKER_HOST` URI for the currently active endpoint (either
    /// the remote TCP/SSH endpoint or the local bundled rootless socket).
    pub async fn active_docker_host(&self) -> Result<String, String> {
        let cfg = self.config.read().await;
        match cfg.active_endpoint.as_deref() {
            None | Some("local") => Ok(format!("unix://{}", self.engine.socket().display())),
            Some(id) => {
                let ep = cfg
                    .endpoints
                    .iter()
                    .find(|e| e.id == id)
                    .ok_or_else(|| format!("Active endpoint '{id}' no longer exists"))?;
                crate::docker::models::endpoint_docker_host(&ep.kind, &ep.uri)
                    .ok_or_else(|| format!("Unsupported endpoint '{}' ({})", ep.name, ep.kind))
            }
        }
    }

    /// Current client generation counter; bumped on every `invalidate_client()`.
    pub fn current_client_gen(&self) -> u64 {
        self.client_gen.load(std::sync::atomic::Ordering::Acquire)
    }

    /// Persists the in-memory config to disk.
    ///
    /// The write lock is held across the save. A snapshot taken under a read
    /// lock could be overtaken by a later save, leaving the older copy on disk.
    pub async fn save_config(&self) -> Result<(), String> {
        let config = self.config.write().await;
        let result = config.save().await.map_err(|e| e.to_string());
        self.set_close_to_tray(config.close_to_tray);
        result
    }

    /// Applies `change` to a copy of the config, saves the copy and only then
    /// swaps it in. When the change or the save fails, memory keeps the
    /// previous state and still matches the file.
    pub async fn update_config<T>(
        &self,
        change: impl FnOnce(&mut AppConfig) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut live = self.config.write().await;
        let mut next = live.clone();
        let out = change(&mut next)?;
        next.save().await.map_err(|e| e.to_string())?;
        self.set_close_to_tray(next.close_to_tray);
        *live = next;
        Ok(out)
    }

    /// True when the active endpoint is a saved remote one. Liveness checks
    /// use this: a remote target counts as live when it answers, whatever the
    /// bundled engine is doing.
    pub async fn remote_endpoint_active(&self) -> bool {
        let cfg = self.config.read().await;
        !matches!(cfg.active_endpoint.as_deref(), None | Some("local"))
    }

    /// Mirrors the persisted preference into the flag the window-close handler
    /// reads synchronously. Every writer of `config.close_to_tray` routes
    /// through here so the two never disagree.
    pub fn set_close_to_tray(&self, enabled: bool) {
        self.close_to_tray
            .store(enabled, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn is_close_to_tray(&self) -> bool {
        self.close_to_tray
            .load(std::sync::atomic::Ordering::Relaxed)
    }
}
