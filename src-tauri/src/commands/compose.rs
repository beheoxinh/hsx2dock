//! Compose projects: discovery (settings file, pinned files, container
//! labels), lifecycle with streamed progress, per-service actions, and the
//! compose/.env editors.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

use futures_util::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::docker::compose::{self, ComposeModel, DownOptions, LineSink, Target, UpOptions};
use crate::state::AppState;

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct ComposeProjectInfo {
    pub name: String,
    /// The compose file, when known (empty for label-only projects whose
    /// file is gone or was never recorded).
    pub path: String,
    /// One row per container.
    pub services: Vec<compose::ComposeService>,
    /// Where the project came from: `settings`, `pinned` or `labels`.
    #[serde(default)]
    pub source: String,
    /// Saved in the app's project list.
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub working_dir: String,
    /// Services as the file declares them (every profile included).
    #[serde(default)]
    pub declared: Vec<compose::ServiceSpec>,
    #[serde(default)]
    pub profiles: Vec<String>,
    /// The project's default `.env`, when it exists.
    #[serde(default)]
    pub env_file: String,
    /// Why the file could not be read or resolved, if it could not.
    #[serde(default)]
    pub config_error: String,
    /// The override file merged on top of `path` (compose's default
    /// `compose.override.yaml`), when there is one.
    #[serde(default)]
    pub override_file: String,
    /// A `compose watch` session started by the app is running.
    #[serde(default)]
    pub watching: bool,
}

/// One streamed output line of a running compose operation.
#[derive(Clone, Serialize)]
struct ProgressLine {
    op_id: String,
    line: String,
}

/// A sink that forwards each line as a `compose-progress` event, or none
/// when the caller did not ask for progress.
pub(crate) fn progress_sink(app: &AppHandle, op_id: Option<String>) -> Option<LineSink> {
    let op_id = op_id.filter(|id| !id.is_empty())?;
    let app = app.clone();
    Some(Box::new(move |line: &str| {
        let _ = app.emit(
            "compose-progress",
            ProgressLine { op_id: op_id.clone(), line: line.to_string() },
        );
    }))
}

pub(crate) fn err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

/// Fallback `DOCKER_HOST` resolution for app-free `*_core` helpers called
/// from MCP / groups / builder without `&AppState`.
pub(crate) async fn resolve_docker_host_fallback() -> Result<String, String> {
    let cfg = crate::config::AppConfig::load()
        .await
        .map_err(|e| format!("failed to load config: {e}"))?;
    match cfg.active_endpoint.as_deref() {
        None | Some("local") => {
            let paths =
                crate::docker::engine::EnginePaths::with_custom_data_root(Some(&cfg.data_root));
            Ok(format!("unix://{}", paths.socket.display()))
        }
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

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

const MAX_MODEL_CACHE: usize = 64;
const MODEL_ERR_TTL: Duration = Duration::from_secs(15);

type ModelCacheKey = (PathBuf, Option<String>);
type ModelVersion = (Option<SystemTime>, Option<SystemTime>, Option<(PathBuf, Option<SystemTime>)>);

/// `compose config` costs a CLI round trip, so each file's model is kept
/// until the file or its `.env` changes (bounded and invalidated on save).
/// Errors are cached briefly (`MODEL_ERR_TTL`) to avoid stampeding failing
/// `docker compose config` calls, and concurrent lookups for the same key
/// are single-flight deduplicated.
type ModelCache = HashMap<ModelCacheKey, (Instant, ModelVersion, Result<ComposeModel, String>)>;
static MODEL_CACHE: LazyLock<Mutex<ModelCache>> = LazyLock::new(Default::default);
static MODEL_LOCKS: LazyLock<Mutex<HashMap<ModelCacheKey, std::sync::Weak<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(Default::default);

pub(crate) fn canon_path(p: &Path) -> PathBuf {
    p.canonicalize().unwrap_or_else(|_| p.to_path_buf())
}

fn mtime(p: &Path) -> Option<SystemTime> {
    std::fs::metadata(p).and_then(|m| m.modified()).ok()
}

fn model_version(canon: &Path) -> ModelVersion {
    let env = compose::env_path(canon, None).ok();
    let over = compose::override_file_for(canon).map(|o| {
        let t = mtime(&o);
        (o, t)
    });
    (mtime(canon), env.as_deref().and_then(mtime), over)
}

fn model_cache_fresh(at: Instant, v: &Result<ComposeModel, String>) -> bool {
    v.is_ok() || at.elapsed() < MODEL_ERR_TTL
}

fn model_lock(key: &ModelCacheKey) -> Arc<tokio::sync::Mutex<()>> {
    let mut map = MODEL_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, w| w.strong_count() > 0);
    if let Some(existing) = map.get(key).and_then(|w| w.upgrade()) {
        return existing;
    }
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    map.insert(key.clone(), Arc::downgrade(&lock));
    lock
}

/// Drops cached models for `file` (and its base compose file when `file` is
/// an override file). Called after saving compose files or `.env`.
pub(crate) fn invalidate_model_cache(file: &Path) {
    let canon = canon_path(file);
    let base = file
        .parent()
        .and_then(compose::compose_file_in)
        .map(|b| canon_path(&b));
    if let Ok(mut c) = MODEL_CACHE.lock() {
        c.retain(|(p, _), _| {
            p.as_path() != file
                && p.as_path() != canon.as_path()
                && base.as_deref() != Some(p.as_path())
        });
    }
}

pub(crate) async fn cached_model(
    file: &Path,
    docker_host: Option<&str>,
) -> Result<ComposeModel, String> {
    let canon = canon_path(file);
    let cache_key: ModelCacheKey = (canon.clone(), docker_host.map(str::to_string));
    let version = model_version(&canon);
    if let Some((at, ver, v)) = MODEL_CACHE.lock().ok().and_then(|c| c.get(&cache_key).cloned()) {
        if ver == version && model_cache_fresh(at, &v) {
            return v;
        }
    }
    let lock = model_lock(&cache_key);
    let _guard = lock.lock().await;
    let version = model_version(&canon);
    if let Some((at, ver, v)) = MODEL_CACHE.lock().ok().and_then(|c| c.get(&cache_key).cloned()) {
        if ver == version && model_cache_fresh(at, &v) {
            return v;
        }
    }
    let v = compose::config_with_host(&canon, None, docker_host.map(str::to_string))
        .await
        .map_err(err);
    if let Ok(mut c) = MODEL_CACHE.lock() {
        c.retain(|_, (at, _, res)| model_cache_fresh(*at, res));
        if c.len() >= MAX_MODEL_CACHE && !c.contains_key(&cache_key) {
            if let Some(oldest) = c
                .iter()
                .min_by_key(|(_, (at, _, _))| *at)
                .map(|(k, _)| k.clone())
            {
                c.remove(&oldest);
            }
        }
        c.insert(cache_key, (Instant::now(), version, v.clone()));
    }
    v
}

fn dir_name(file: &Path) -> String {
    file.parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("default")
        .to_string()
}

/// Fill in what the compose file says about a project.
async fn describe_file(file: &Path, docker_host: Option<&str>, info: &mut ComposeProjectInfo) {
    info.path = file.display().to_string();
    info.working_dir = file.parent().map(|p| p.display().to_string()).unwrap_or_default();
    if let Ok(env) = compose::env_path(file, None) {
        if env.is_file() {
            info.env_file = env.display().to_string();
        }
    }
    info.override_file = compose::override_file_for(file)
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    info.watching = crate::commands::compose_watch::is_watching(file);
    match cached_model(file, docker_host).await {
        Ok(model) => {
            if info.name.is_empty() {
                info.name = if model.name.is_empty() { dir_name(file) } else { model.name.clone() };
            }
            info.declared = model.services;
            info.profiles = model.profiles;
        }
        Err(e) => {
            if info.name.is_empty() {
                info.name = dir_name(file);
            }
            info.config_error = e;
        }
    }
}

fn is_pinned(pinned: &[String], raw: &str, canon: &Path) -> bool {
    let canon_s = canon.display().to_string();
    pinned.iter().any(|p| {
        p == raw
            || p == &canon_s
            || compose::resolve_compose_file(p)
                .ok()
                .is_some_and(|r| canon_path(&r) == canon)
    })
}

#[tauri::command]
pub async fn list_compose_projects(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<ComposeProjectInfo>, String> {
    list_compose_projects_core(&state).await
}

/// App-free core of [`list_compose_projects`], shared with the MCP server.
pub(crate) async fn list_compose_projects_core(
    state: &AppState,
) -> Result<Vec<ComposeProjectInfo>, String> {
    let (configured, pinned) = {
        let cfg = state.config.read().await;
        (cfg.compose_file.clone(), cfg.compose_projects.clone())
    };
    let docker_host = state.active_docker_host().await.ok();

    // Containers carrying compose labels, grouped by project.
    let client = state.get_client().await.ok();
    let mut by_label: BTreeMap<String, ComposeProjectInfo> = BTreeMap::new();
    if let Some(client) = &client {
        if let Ok(containers) = client.list_containers(true).await {
            for p in projects_from_containers(&containers) {
                by_label.insert(p.name.clone(), p);
            }
        }
    }

    let mut projects: Vec<ComposeProjectInfo> = Vec::new();
    let mut files: Vec<(String, &str)> = Vec::new();
    if !configured.trim().is_empty() {
        files.push((configured.clone(), "settings"));
    }
    files.extend(pinned.iter().map(|p| (p.clone(), "pinned")));

    let mut seen_files: Vec<PathBuf> = Vec::new();
    let mut ready_entries: Vec<(usize, ComposeProjectInfo)> = Vec::new();
    let mut describe_entries: Vec<(usize, PathBuf, ComposeProjectInfo)> = Vec::new();
    for (idx, (raw, source)) in files.into_iter().enumerate() {
        let mut info = ComposeProjectInfo { source: source.into(), ..Default::default() };
        match compose::resolve_compose_file(&raw) {
            Ok(resolved) => {
                let file = canon_path(&resolved);
                if seen_files.contains(&file) {
                    continue;
                }
                seen_files.push(file.clone());
                info.pinned = is_pinned(&pinned, &raw, &file);
                describe_entries.push((idx, file, info));
            }
            Err(e) => {
                // A pinned file that vanished stays listed so it can be
                // unpinned; a stale settings entry is just skipped.
                if source != "pinned" {
                    continue;
                }
                info.path = raw.clone();
                info.name = dir_name(Path::new(&raw));
                info.config_error = err(e);
                info.pinned = pinned.contains(&raw);
                ready_entries.push((idx, info));
            }
        }
    }
    let host_ref = docker_host.as_deref();
    let mut described: Vec<(usize, ComposeProjectInfo)> = stream::iter(describe_entries)
        .map(|(idx, file, mut info)| async move {
            describe_file(&file, host_ref, &mut info).await;
            (idx, info)
        })
        .buffer_unordered(4)
        .collect()
        .await;
    ready_entries.append(&mut described);
    ready_entries.sort_by_key(|(idx, _)| *idx);
    for (_, mut info) in ready_entries {
        if projects.iter().any(|p| p.name == info.name) {
            continue;
        }
        if let Some(labelled) = by_label.remove(&info.name) {
            info.services = labelled.services;
        }
        projects.push(info);
    }

    // Projects started from anywhere else (a terminal, an older session).
    let label_entries: Vec<(usize, ComposeProjectInfo)> = by_label
        .into_values()
        .enumerate()
        .map(|(idx, mut info)| {
            info.source = "labels".into();
            (idx, info)
        })
        .collect();
    let label_with_files: Vec<(usize, ComposeProjectInfo, Option<String>)> = if let Some(client) = &client {
        let mut fetched: Vec<(usize, ComposeProjectInfo, Option<String>)> = stream::iter(label_entries)
            .map(|(idx, info)| async move {
                let raw_file = compose_config_file(client, &info.services).await;
                (idx, info, Some(raw_file))
            })
            .buffer_unordered(4)
            .collect()
            .await;
        fetched.sort_by_key(|(idx, _, _)| *idx);
        fetched
    } else {
        label_entries.into_iter().map(|(idx, info)| (idx, info, None)).collect()
    };

    let mut label_ready: Vec<(usize, ComposeProjectInfo)> = Vec::new();
    let mut label_describe: Vec<(usize, PathBuf, ComposeProjectInfo)> = Vec::new();
    for (idx, mut info, raw_file) in label_with_files {
        if let Some(raw_file) = raw_file {
            if let Ok(resolved) = compose::resolve_compose_file(&raw_file) {
                let canon = canon_path(&resolved);
                if seen_files.contains(&canon) {
                    // Merge container rows into the matching canonical project if
                    // it did not already pick up containers by project name.
                    let canon_s = canon.display().to_string();
                    if let Some(existing) = projects.iter_mut().find(|p| p.path == canon_s) {
                        if existing.services.is_empty() {
                            existing.services = info.services;
                        }
                    }
                    continue;
                }
                seen_files.push(canon.clone());
                info.pinned = is_pinned(&pinned, &raw_file, &canon);
                // `info.name` is already the label's project name and wins.
                label_describe.push((idx, canon, info));
            } else {
                info.path = raw_file;
                label_ready.push((idx, info));
            }
        } else {
            label_ready.push((idx, info));
        }
    }
    let mut label_described: Vec<(usize, ComposeProjectInfo)> = stream::iter(label_describe)
        .map(|(idx, canon, mut info)| async move {
            describe_file(&canon, host_ref, &mut info).await;
            (idx, info)
        })
        .buffer_unordered(4)
        .collect()
        .await;
    label_ready.append(&mut label_described);
    label_ready.sort_by_key(|(idx, _)| *idx);
    projects.extend(label_ready.into_iter().map(|(_, info)| info));
    Ok(projects)
}

/// Groups containers carrying a compose project label into projects, one
/// service row per container, sorted by project then service.
fn projects_from_containers(
    containers: &[crate::docker::models::ContainerItem],
) -> Vec<ComposeProjectInfo> {
    let mut by_project: BTreeMap<String, Vec<compose::ComposeService>> = Default::default();
    for c in containers {
        let Some(project) = c.compose_project.as_ref().filter(|p| !p.is_empty()) else {
            continue;
        };
        let health = ["unhealthy", "healthy", "health: starting"]
            .into_iter()
            .find(|h| c.status.contains(&format!("({h})")))
            .map(|h| h.trim_start_matches("health: ").to_string())
            .unwrap_or_default();
        by_project.entry(project.clone()).or_default().push(compose::ComposeService {
            id: c.id.clone(),
            name: c.name.clone(),
            service: c.compose_service.clone().unwrap_or_default(),
            image: c.image.clone(),
            state: c.state.clone(),
            health,
            ports: c.ports.clone(),
        });
    }
    by_project
        .into_iter()
        .map(|(name, mut services)| {
            services.sort_by(|a, b| a.service.cmp(&b.service).then(a.name.cmp(&b.name)));
            ComposeProjectInfo { name, services, ..Default::default() }
        })
        .collect()
}

/// The compose file a project was started from, read from one of its
/// containers (`com.docker.compose.project.config_files`, first entry).
async fn compose_config_file(
    client: &crate::docker::client::DockerClient,
    services: &[compose::ComposeService],
) -> String {
    let Some(first) = services.first() else {
        return String::new();
    };
    client
        .docker()
        .inspect_container(&first.id, None)
        .await
        .ok()
        .and_then(|d| d.config?.labels?.get("com.docker.compose.project.config_files").cloned())
        .and_then(|files| files.split(',').next().map(str::to_string))
        .unwrap_or_default()
}

/// Add a compose file (or a directory holding one) to the saved projects.
/// Returns the resolved file path.
#[tauri::command]
pub async fn compose_pin_project(
    state: State<'_, Arc<AppState>>,
    file_path: String,
) -> Result<String, String> {
    compose_pin_core(&state, &file_path, true).await
}

#[tauri::command]
pub async fn compose_unpin_project(
    state: State<'_, Arc<AppState>>,
    file_path: String,
) -> Result<String, String> {
    compose_pin_core(&state, &file_path, false).await
}

pub(crate) async fn compose_pin_core(
    state: &AppState,
    file_path: &str,
    pin: bool,
) -> Result<String, String> {
    let trimmed = file_path.trim();
    if pin {
        let f = canon_path(&compose::resolve_compose_file(trimmed).map_err(err)?);
        let host = state.active_docker_host().await?;
        // Refuse files compose itself cannot read, so the list only holds
        // real projects.
        compose::config_with_host(&f, None, Some(host)).await.map_err(err)?;
        let resolved = f.display().to_string();
        let key = resolved.clone();
        state
            .update_config(move |cfg| {
                cfg.compose_projects.retain(|p| {
                    p != &key
                        && p != trimmed
                        && compose::resolve_compose_file(p).ok().map(|r| canon_path(&r)) != Some(f.clone())
                });
                cfg.compose_projects.push(key);
                Ok(())
            })
            .await?;
        Ok(resolved)
    } else {
        crate::commands::compose_watch::stop_watch_for_path(trimmed).await;
        let canon = compose::resolve_compose_file(trimmed)
            .ok()
            .map(|r| canon_path(&r))
            .unwrap_or_else(|| canon_path(Path::new(trimmed)));
        invalidate_model_cache(&canon);
        let resolved = canon.display().to_string();
        let key = resolved.clone();
        let raw = trimmed.to_string();
        state
            .update_config(move |cfg| {
                cfg.compose_projects.retain(|p| {
                    p != &key
                        && p != &raw
                        && compose::resolve_compose_file(p).ok().map(|r| canon_path(&r)) != Some(canon.clone())
                });
                Ok(())
            })
            .await?;
        Ok(resolved)
    }
}

/// Compose files under `dir` (default depth 3, at most 6).
#[tauri::command]
pub async fn compose_scan_dir(dir: String, depth: Option<u32>) -> Result<Vec<String>, String> {
    compose_scan_core(&dir, depth).await
}

pub(crate) async fn compose_scan_core(dir: &str, depth: Option<u32>) -> Result<Vec<String>, String> {
    let trimmed = dir.trim();
    let root = if let Some(rest) = trimmed.strip_prefix("~/") {
        dirs::home_dir().map(|h| h.join(rest)).unwrap_or_else(|| PathBuf::from(trimmed))
    } else if trimmed == "~" {
        dirs::home_dir().unwrap_or_default()
    } else {
        PathBuf::from(trimmed)
    };
    if !root.is_dir() {
        return Err(format!("not a directory: {}", root.display()));
    }
    let depth = depth.unwrap_or(3).min(6) as usize;
    tokio::task::spawn_blocking(move || compose::scan_dir(&root, depth))
        .await
        .map_err(|e| e.to_string())
        .map(|found| found.into_iter().map(|p| p.display().to_string()).collect())
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/// `up` options as the UI and MCP send them.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct UpRequest {
    pub profiles: Vec<String>,
    /// Env file relative to the project directory (default: compose's own).
    pub env_file: Option<String>,
    /// Leave the default override file (`compose.override.yaml`) out.
    pub skip_override: bool,
    #[serde(flatten)]
    pub options: UpOptions,
}

pub(crate) fn file_target(file_path: &str, env_file: Option<&str>, profiles: Vec<String>) -> Result<Target, String> {
    let file = canon_path(&compose::resolve_compose_file(file_path).map_err(err)?);
    let env_file = match env_file.map(str::trim).filter(|e| !e.is_empty()) {
        Some(name) => Some(compose::env_path(&file, Some(name)).map_err(err)?),
        None => None,
    };
    // `-f` switches compose's own override lookup off; add it back so the
    // app runs the project exactly like `docker compose up` in its folder.
    let extra_files = compose::override_file_for(&file).into_iter().collect();
    Ok(Target { file: Some(file), extra_files, env_file, profiles, ..Default::default() })
}

#[tauri::command]
pub async fn compose_up(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    file_path: String,
    options: Option<UpRequest>,
    op_id: Option<String>,
) -> Result<String, String> {
    let host = state.active_docker_host().await?;
    compose_up_with_host(&file_path, options.unwrap_or_default(), Some(host), progress_sink(&app, op_id)).await
}

/// App-free core of [`compose_up`], shared with the MCP server.
pub(crate) async fn compose_up_core(
    file_path: &str,
    req: UpRequest,
    sink: Option<LineSink>,
) -> Result<String, String> {
    let host = resolve_docker_host_fallback().await?;
    compose_up_with_host(file_path, req, Some(host), sink).await
}

async fn compose_up_with_host(
    file_path: &str,
    req: UpRequest,
    docker_host: Option<String>,
    sink: Option<LineSink>,
) -> Result<String, String> {
    let mut target = file_target(file_path, req.env_file.as_deref(), req.profiles)?;
    target.docker_host = docker_host;
    if req.skip_override {
        target.extra_files.clear();
    }
    let verb = compose::up_args(&req.options).map_err(err)?;
    compose::run(target, verb, sink).await.map_err(err)
}

#[tauri::command]
pub async fn compose_down(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    file_path: String,
    options: Option<DownOptions>,
    op_id: Option<String>,
) -> Result<String, String> {
    let host = state.active_docker_host().await?;
    compose_down_with_host(&file_path, options.unwrap_or_default(), Some(host), progress_sink(&app, op_id)).await
}

/// App-free core of [`compose_down`], shared with the MCP server.
pub(crate) async fn compose_down_core(
    file_path: &str,
    opts: DownOptions,
    sink: Option<LineSink>,
) -> Result<String, String> {
    let host = resolve_docker_host_fallback().await?;
    compose_down_with_host(file_path, opts, Some(host), sink).await
}

async fn compose_down_with_host(
    file_path: &str,
    opts: DownOptions,
    docker_host: Option<String>,
    sink: Option<LineSink>,
) -> Result<String, String> {
    crate::commands::compose_watch::stop_watch_for_path(file_path).await;
    // Every profile, so services started under one are removed too.
    let mut target = file_target(file_path, None, vec!["*".into()])?;
    target.docker_host = docker_host;
    compose::run(target, compose::down_args(&opts), sink).await.map_err(err)
}

/// Start/stop/restart/up/recreate/scale one service. `file_path` is needed
/// for up, recreate and scale; the others work by project name.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn compose_service_action(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    project: String,
    file_path: Option<String>,
    service: String,
    action: String,
    replicas: Option<u32>,
    op_id: Option<String>,
) -> Result<String, String> {
    let host = state.active_docker_host().await?;
    compose_service_action_with_host(
        &project,
        file_path.as_deref(),
        &service,
        &action,
        replicas,
        Some(host),
        progress_sink(&app, op_id),
    )
    .await
}

pub(crate) async fn compose_service_action_core(
    project: &str,
    file_path: Option<&str>,
    service: &str,
    action: &str,
    replicas: Option<u32>,
    sink: Option<LineSink>,
) -> Result<String, String> {
    let host = resolve_docker_host_fallback().await?;
    compose_service_action_with_host(project, file_path, service, action, replicas, Some(host), sink).await
}

async fn compose_service_action_with_host(
    project: &str,
    file_path: Option<&str>,
    service: &str,
    action: &str,
    replicas: Option<u32>,
    docker_host: Option<String>,
    sink: Option<LineSink>,
) -> Result<String, String> {
    let verb = compose::service_action_args(action, service, replicas).map_err(err)?;
    let file = file_path.map(str::trim).filter(|f| !f.is_empty());
    let mut target = match file {
        Some(f) => {
            let mut t = file_target(f, None, Vec::new())?;
            // A service behind a profile has to be enabled to be addressed.
            if let Ok(model) = cached_model(t.file.as_deref().unwrap_or(Path::new("")), docker_host.as_deref()).await {
                if let Some(spec) = model.services.iter().find(|s| s.name == service) {
                    t.profiles = spec.profiles.clone();
                }
            }
            if !project.trim().is_empty() {
                t.project = Some(project.trim().to_string());
            }
            t
        }
        None if compose::service_action_needs_file(action) => {
            return Err(format!("'{action}' needs the project's compose file"));
        }
        None => Target::project(project.trim()),
    };
    target.docker_host = docker_host;
    compose::run(target, verb, sink).await.map_err(err)
}

#[tauri::command]
pub async fn compose_logs(
    state: State<'_, Arc<AppState>>,
    file_path: String,
    tail: String,
    services: Option<Vec<String>>,
) -> Result<String, String> {
    let host = state.active_docker_host().await?;
    let tail_n: usize = tail.parse().unwrap_or(100);
    let file = compose::resolve_compose_file(&file_path).map_err(err)?;
    compose::logs_with_host(&file, tail_n.min(5000), &services.unwrap_or_default(), Some(host))
        .await
        .map_err(err)
}

/// App-free core of [`compose_logs`], shared with the MCP server.
pub(crate) async fn compose_logs_core(
    file_path: &str,
    tail: usize,
    services: &[String],
) -> Result<String, String> {
    let host = resolve_docker_host_fallback().await?;
    let file = compose::resolve_compose_file(file_path).map_err(err)?;
    compose::logs_with_host(&file, tail.min(5000), services, Some(host))
        .await
        .map_err(err)
}

/// Lifecycle for a compose project addressed by name only (`compose -p X
/// start|stop|restart`) — this is what the Containers page's project headers
/// use, and it needs no compose file because the containers carry the
/// project's labels.
#[tauri::command]
pub async fn compose_project_action(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    project: String,
    action: String,
    op_id: Option<String>,
) -> Result<String, String> {
    let host = state.active_docker_host().await?;
    compose::project_action_with_host(&project, &action, Some(host), progress_sink(&app, op_id))
        .await
        .map_err(err)
}

/// App-free core of [`compose_project_action`], shared with the MCP server.
pub(crate) async fn compose_project_action_core(
    project: &str,
    action: &str,
) -> Result<String, String> {
    let host = resolve_docker_host_fallback().await?;
    compose::project_action_with_host(project, action, Some(host), None)
        .await
        .map_err(err)
}

/// Open the project's directory in the desktop file manager.
#[tauri::command]
pub async fn compose_open_folder(file_path: String) -> Result<(), String> {
    let file = compose::resolve_compose_file(&file_path).map_err(err)?;
    let dir = file.parent().ok_or("compose file has no parent directory")?;
    std::process::Command::new("xdg-open")
        .arg(dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|mut child| {
            // Reap it so no zombie is left behind.
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        })
        .map_err(|e| format!("cannot open {}: {e}", dir.display()))
}

// ---------------------------------------------------------------------------
// Editors
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn compose_read_file(file_path: String) -> Result<String, String> {
    let file = compose::resolve_compose_file(&file_path).map_err(err)?;
    let file = compose::verify_project_file(&file).map_err(err)?;
    compose::read_text(&file)
        .map_err(err)?
        .ok_or_else(|| format!("compose file not found: {}", file.display()))
}

#[derive(Clone, Serialize)]
pub struct ComposeValidation {
    pub ok: bool,
    pub error: String,
    pub model: Option<ComposeModel>,
}

/// Validate `content` (or, when absent, the file on disk) with
/// `compose config`, as if it were the project's compose file.
#[tauri::command]
pub async fn compose_validate(
    state: State<'_, Arc<AppState>>,
    file_path: String,
    content: Option<String>,
    env_file: Option<String>,
) -> Result<ComposeValidation, String> {
    let host = state.active_docker_host().await?;
    compose_validate_with_host(&file_path, content, env_file.as_deref(), Some(host)).await
}

pub(crate) async fn compose_validate_core(
    file_path: &str,
    content: Option<String>,
    env_file: Option<&str>,
) -> Result<ComposeValidation, String> {
    let host = resolve_docker_host_fallback().await?;
    compose_validate_with_host(file_path, content, env_file, Some(host)).await
}

async fn compose_validate_with_host(
    file_path: &str,
    content: Option<String>,
    env_file: Option<&str>,
    docker_host: Option<String>,
) -> Result<ComposeValidation, String> {
    let file = compose::resolve_compose_file(file_path).map_err(err)?;
    let file = compose::verify_project_file(&file).map_err(err)?;
    let env = match env_file.map(str::trim).filter(|e| !e.is_empty()) {
        Some(name) => Some(compose::env_path(&file, Some(name)).map_err(err)?),
        None => None,
    };
    let text = match content {
        Some(t) => t,
        None => compose::read_text(&file).map_err(err)?.unwrap_or_default(),
    };
    let stack = edit_stack(&file);
    Ok(match compose::validate_in_stack_with_host(&file, text, env, &stack, docker_host).await {
        Ok(model) => ComposeValidation { ok: true, error: String::new(), model: Some(model) },
        Err(e) => ComposeValidation { ok: false, error: err(e), model: None },
    })
}

/// Save the compose file, refusing when it changed on disk since `original`
/// was read, and when the new text does not validate.
#[tauri::command]
pub async fn compose_save_file(
    file_path: String,
    content: String,
    original: String,
) -> Result<(), String> {
    let file = compose::resolve_compose_file(&file_path).map_err(err)?;
    let file = compose::verify_project_file(&file).map_err(err)?;
    let host = resolve_docker_host_fallback().await?;
    let stack = edit_stack(&file);
    let check = compose::validate_in_stack_with_host(&file, content.clone(), None, &stack, Some(host)).await;
    if let Err(e) = check {
        return Err(format!("not saved, the file does not validate: {}", err(e)));
    }
    compose::write_text_checked(&file, &content, Some(&original)).map_err(err)?;
    invalidate_model_cache(&file);
    Ok(())
}

/// The `-f` stack an edited file is validated in: an override file is only
/// meaningful merged onto its base, and a base is checked with its override.
fn edit_stack(file: &Path) -> Vec<PathBuf> {
    let name = file.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    if name.contains(".override.") {
        if let Some(dir) = file.parent() {
            if let Some(base) = compose::compose_file_in(dir) {
                if compose::override_file_for(&base).as_deref() == Some(file) {
                    return vec![base, file.to_path_buf()];
                }
            }
        }
        return Vec::new();
    }
    match compose::override_file_for(file) {
        Some(o) => vec![file.to_path_buf(), o],
        None => Vec::new(),
    }
}

#[derive(Clone, Serialize)]
pub struct EnvFileInfo {
    pub path: String,
    pub exists: bool,
    pub content: String,
}

#[tauri::command]
pub async fn compose_read_env(
    file_path: String,
    env_file: Option<String>,
) -> Result<EnvFileInfo, String> {
    let file = compose::resolve_compose_file(&file_path).map_err(err)?;
    let file = compose::verify_project_file(&file).map_err(err)?;
    let path = compose::env_path(&file, env_file.as_deref()).map_err(err)?;
    let content = compose::read_text(&path).map_err(err)?;
    Ok(EnvFileInfo {
        path: path.display().to_string(),
        exists: content.is_some(),
        content: content.unwrap_or_default(),
    })
}

/// Save an env file of the project. `original` is what was read (`None` when
/// the file did not exist), so concurrent edits are not overwritten.
#[tauri::command]
pub async fn compose_save_env(
    file_path: String,
    env_file: Option<String>,
    content: String,
    original: Option<String>,
) -> Result<(), String> {
    let file = compose::resolve_compose_file(&file_path).map_err(err)?;
    let file = compose::verify_project_file(&file).map_err(err)?;
    let path = compose::env_path(&file, env_file.as_deref()).map_err(err)?;
    compose::write_text_checked(&path, &content, original.as_deref()).map_err(err)?;
    invalidate_model_cache(&file);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::models::ContainerItem;

    fn item(name: &str, project: Option<&str>, service: &str, status: &str) -> ContainerItem {
        ContainerItem {
            id: format!("id-{name}"),
            name: name.into(),
            state: "running".into(),
            status: status.into(),
            compose_project: project.map(str::to_string),
            compose_service: Some(service.into()),
            ..Default::default()
        }
    }

    #[test]
    fn label_projects_group_containers_and_read_health() {
        let list = vec![
            item("b-api", Some("shop"), "api", "Up 2 minutes (healthy)"),
            item("lone", None, "x", "Up"),
            item("b-db", Some("shop"), "db", "Up 1 minute (health: starting)"),
            item("c-web", Some("blog"), "web", "Up 3 minutes (unhealthy)"),
        ];
        let projects = projects_from_containers(&list);
        let names: Vec<_> = projects.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["blog", "shop"]);
        assert_eq!(projects[0].services[0].health, "unhealthy");
        let shop: Vec<_> = projects[1]
            .services
            .iter()
            .map(|s| (s.service.as_str(), s.health.as_str()))
            .collect();
        assert_eq!(shop, [("api", "healthy"), ("db", "starting")]);
    }

    #[test]
    fn up_request_reads_flat_options() {
        let req: UpRequest = serde_json::from_value(serde_json::json!({
            "profiles": ["tools"],
            "env_file": "dev.env",
            "force_recreate": true,
            "services": ["web"]
        }))
        .unwrap();
        assert_eq!(req.profiles, ["tools"]);
        assert_eq!(req.env_file.as_deref(), Some("dev.env"));
        assert!(req.options.force_recreate);
        assert!(!req.options.remove_orphans);
        assert_eq!(req.options.services, ["web"]);
    }

    #[test]
    fn model_cache_expires_errors_and_invalidates_all_hosts() {
        let now = Instant::now();
        let ok_model = Ok(ComposeModel::default());
        let err_model: Result<ComposeModel, String> = Err("boom".into());
        assert!(model_cache_fresh(now, &ok_model));
        assert!(model_cache_fresh(now - MODEL_ERR_TTL - Duration::from_secs(1), &ok_model));
        assert!(model_cache_fresh(now, &err_model));
        assert!(!model_cache_fresh(now - MODEL_ERR_TTL - Duration::from_secs(1), &err_model));

        let p = PathBuf::from("/tmp/hsx2dock-nonexistent-compose-test/compose.yaml");
        let canon = canon_path(&p);
        let ver: ModelVersion = (None, None, None);
        {
            let mut c = MODEL_CACHE.lock().unwrap();
            c.insert((canon.clone(), Some("unix:///a.sock".into())), (now, ver.clone(), ok_model.clone()));
            c.insert((canon.clone(), Some("tcp://127.0.0.1:2375".into())), (now, ver, err_model));
        }
        invalidate_model_cache(&p);
        let c = MODEL_CACHE.lock().unwrap();
        assert!(!c.contains_key(&(canon.clone(), Some("unix:///a.sock".into()))));
        assert!(!c.contains_key(&(canon, Some("tcp://127.0.0.1:2375".into()))));
    }
}
