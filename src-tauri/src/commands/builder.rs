//! Builder: saved build projects, a bounded build queue running BuildKit
//! (`buildx build --progress=rawjson`) with a fallback to the engine's
//! classic `/build` API, and a build history kept on disk.
//!
//! Files under `<data>/hsx2dock/builder/`:
//! - `state.json`   projects + settings
//! - `runs.json`    finished runs, newest first (capped)
//! - `runs/<id>.json` steps and log lines of one finished run
//! - `tmp/<id>/`    per-run DOCKER_CONFIG holding registry logins (removed after)

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncBufReadExt;

use crate::docker::buildx::{self, BuildLogLine, BuildStepState, BuildxRequest, StepTracker};
use crate::docker::models::BuildArg;
use crate::state::AppState;

const MAX_LOG_LINES: usize = 5000;
const MAX_RUNS_TOTAL: usize = 300;
const MAX_RUNS_PER_PROJECT: usize = 30;
const FLUSH_EVERY: Duration = Duration::from_millis(200);
const DEFAULT_PARALLEL: u32 = 2;
const MAX_PARALLEL: u32 = 8;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct BuildProject {
    pub id: String,
    pub name: String,
    pub context_dir: String,
    pub dockerfile: String,
    pub tags: Vec<String>,
    pub build_args: Vec<BuildArg>,
    pub target: String,
    pub platforms: Vec<String>,
    pub no_cache: bool,
    pub pull: bool,
    pub created_at: i64,
    pub updated_at: i64,
    /// `dockerfile` (default) or `bake`.
    pub kind: String,
    pub secrets: Vec<BuildSecret>,
    /// Forward the default SSH agent (`--ssh default`).
    pub ssh: bool,
    /// `""`, `default`, `host` or `none`.
    pub network: String,
    /// `host:ip` entries.
    pub add_hosts: Vec<String>,
    pub labels: Vec<BuildArg>,
    pub shm_size: String,
    /// `name=soft[:hard]` entries.
    pub ulimits: Vec<String>,
    pub cache_from: Vec<String>,
    pub cache_to: Vec<String>,
    /// buildx builder instance; empty uses the current one.
    pub builder: String,
    /// `load` (default), `push`, `oci` or `tar`.
    pub output: String,
    /// Absolute file path for the `oci` and `tar` outputs.
    pub output_dest: String,
    /// Push every tag after a successful `load` build.
    pub push_after: bool,
    /// kind cluster to load the image into after a successful build.
    pub kind_cluster: String,
    /// Compose file and service whose `image:` is set to the first tag.
    pub compose_file: String,
    pub compose_service: String,
    /// Bake files relative to the context (bake projects).
    pub bake_files: Vec<String>,
    /// Bake targets; empty builds the `default` group.
    pub bake_targets: Vec<String>,
    /// Rebuild when files in the context change.
    pub watch: bool,
    /// Quiet period before a watch rebuild, in ms (default 1500).
    pub watch_debounce_ms: u64,
}

/// A build secret: an id plus where its value comes from. The value itself
/// is never stored, only a file path or an environment variable name.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct BuildSecret {
    pub id: String,
    /// `file` or `env`.
    pub source: String,
    /// Absolute file path, or the environment variable name.
    pub value: String,
}

/// Something done after a successful build.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PostAction {
    /// `push`, `kind` or `compose`.
    pub kind: String,
    pub target: String,
    pub ok: bool,
    pub error: Option<String>,
}

impl BuildProject {
    fn is_bake(&self) -> bool {
        self.kind == "bake"
    }
    fn is_remote(&self) -> bool {
        buildx::is_remote_context(&self.context_dir)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl RunStatus {
    fn finished(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BuildRun {
    pub id: String,
    pub project_id: String,
    pub project_name: String,
    pub status: RunStatus,
    /// `buildkit` or `classic`.
    pub engine: String,
    pub tags: Vec<String>,
    pub command: String,
    pub queued_at: i64,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub duration_ms: Option<u64>,
    pub image_id: Option<String>,
    pub image_size: Option<u64>,
    pub error: Option<String>,
    pub total_steps: u32,
    pub cached_steps: u32,
    #[serde(default)]
    pub no_cache: bool,
    #[serde(default)]
    pub pull: bool,
    /// `build` or `bake`.
    #[serde(default)]
    pub kind: String,
    /// `load`, `push`, `oci` or `tar`.
    #[serde(default)]
    pub output: String,
    /// `manual`, `watch` or `mcp`.
    #[serde(default)]
    pub trigger: String,
    #[serde(default)]
    pub post: Vec<PostAction>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BuildRunDetail {
    pub run: BuildRun,
    pub steps: Vec<BuildStepState>,
    pub logs: Vec<BuildLogLine>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BuilderStatus {
    pub buildx_installed: bool,
    pub buildx_version: Option<String>,
    pub max_parallel: u32,
    pub active: Vec<BuildRun>,
    /// Projects whose context is being watched.
    pub watching: Vec<WatchInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WatchInfo {
    pub project_id: String,
    /// Directories under watch.
    pub dirs: usize,
    /// The context had more directories than the watch limit.
    pub partial: bool,
    pub error: Option<String>,
    pub last_change: Option<i64>,
}

#[derive(Clone, Serialize)]
struct ProgressEvent {
    run_id: String,
    steps: Vec<BuildStepState>,
    logs: Vec<BuildLogLine>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct StateFile {
    max_parallel: u32,
    projects: Vec<BuildProject>,
}

/// What a queued run will execute; fixed when the run is queued so a later
/// project edit cannot change a build that is already waiting.
#[derive(Debug, Clone)]
struct Prepared {
    /// Local dir, or the URL of a remote context.
    context: PathBuf,
    dockerfile: String,
    tags: Vec<String>,
    build_args: Vec<(String, String)>,
    target: Option<String>,
    platforms: Vec<String>,
    no_cache: bool,
    pull: bool,
    remote: bool,
    builder: Option<String>,
    secrets: Vec<String>,
    ssh: bool,
    network: Option<String>,
    add_hosts: Vec<String>,
    labels: Vec<(String, String)>,
    shm_size: Option<String>,
    ulimits: Vec<String>,
    cache_from: Vec<String>,
    cache_to: Vec<String>,
    output: buildx::OutputMode,
    /// Bake files and targets (bake projects only).
    bake: Option<(Vec<String>, Vec<String>)>,
    push_after: bool,
    kind_cluster: Option<String>,
    compose: Option<(String, String)>,
}

impl Prepared {
    /// Options only BuildKit understands, for the classic fallback's error.
    fn buildkit_only(&self) -> Option<&'static str> {
        if self.bake.is_some() {
            Some("Bake")
        } else if self.remote {
            Some("A Git/URL context")
        } else if !self.platforms.is_empty() {
            Some("Multi-platform builds")
        } else if !self.secrets.is_empty() {
            Some("Build secrets")
        } else if self.ssh {
            Some("SSH forwarding")
        } else if !self.cache_from.is_empty() || !self.cache_to.is_empty() {
            Some("Cache import/export")
        } else if self.builder.is_some() {
            Some("A named builder")
        } else if self.output != buildx::OutputMode::Load {
            Some("This output type")
        } else if self.network.is_some() || !self.add_hosts.is_empty() || !self.labels.is_empty() || self.shm_size.is_some() || !self.ulimits.is_empty() {
            Some("Network, host, label, shm-size and ulimit options")
        } else {
            None
        }
    }
}

struct Active {
    run: BuildRun,
    prepared: Prepared,
    steps: Vec<BuildStepState>,
    logs: VecDeque<BuildLogLine>,
    cancel: Arc<AtomicBool>,
    cancel_notify: Arc<tokio::sync::Notify>,
    pid: Option<u32>,
}

type FileStat = (Option<std::time::SystemTime>, u64);

fn file_stat(path: &Path) -> Option<FileStat> {
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok(), meta.len()))
}

#[derive(Default)]
struct Inner {
    loaded: bool,
    state_stat: Option<FileStat>,
    runs_stat: Option<FileStat>,
    max_parallel: u32,
    projects: Vec<BuildProject>,
    /// Finished runs, newest first.
    history: Vec<BuildRun>,
    active: HashMap<String, Active>,
    queue: VecDeque<String>,
}

static INNER: LazyLock<Mutex<Inner>> = LazyLock::new(Default::default);

/// Serialises `state.json` snapshot + disk persistence (never held inside `INNER`).
static STATE_SAVE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(Default::default);
/// Serialises `runs.json` snapshot + disk persistence (never held inside `INNER`).
static HISTORY_SAVE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(Default::default);
static JSON_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Where run events go: the window when there is one. The standalone MCP
/// binary has no window, and builds still run there.
#[derive(Clone, Default)]
pub(crate) struct Sink(Option<AppHandle>);

impl Sink {
    pub(crate) fn new(app: Option<&AppHandle>) -> Self {
        Self(app.cloned())
    }

    fn emit<T: Serialize + Clone>(&self, event: &str, payload: T) {
        if let Some(app) = &self.0 {
            let _ = app.emit(event, payload);
        }
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn root() -> PathBuf {
    dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("/tmp"))
        .join(crate::migrate::APP_DIR)
        .join("builder")
}

fn lock() -> std::sync::MutexGuard<'static, Inner> {
    let mut g = INNER.lock().unwrap_or_else(|e| e.into_inner());
    let dir = root();
    if !g.loaded {
        load_into(&mut g, &dir);
    } else {
        // Reload state.json / runs.json when another process (e.g. GUI vs
        // standalone `hsx2dock-mcp`) updated them on disk.
        let cur_state = file_stat(&dir.join("state.json"));
        if cur_state != g.state_stat {
            if let Ok(bytes) = std::fs::read(dir.join("state.json")) {
                if let Ok(state) = serde_json::from_slice::<StateFile>(&bytes) {
                    g.max_parallel = if state.max_parallel == 0 {
                        DEFAULT_PARALLEL
                    } else {
                        state.max_parallel.min(MAX_PARALLEL)
                    };
                    g.projects = state.projects;
                }
            }
            g.state_stat = cur_state;
        }
        if g.active.is_empty() {
            let cur_runs = file_stat(&dir.join("runs.json"));
            if cur_runs != g.runs_stat {
                if let Ok(bytes) = std::fs::read(dir.join("runs.json")) {
                    if let Ok(history) = serde_json::from_slice::<Vec<BuildRun>>(&bytes) {
                        g.history = history;
                    }
                }
                g.runs_stat = cur_runs;
            }
        }
    }
    g
}

fn load_into(g: &mut Inner, dir: &Path) {
    g.loaded = true;
    let state_path = dir.join("state.json");
    let runs_path = dir.join("runs.json");
    g.state_stat = file_stat(&state_path);
    g.runs_stat = file_stat(&runs_path);
    let state: StateFile = std::fs::read(state_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    g.max_parallel = if state.max_parallel == 0 { DEFAULT_PARALLEL } else { state.max_parallel.min(MAX_PARALLEL) };
    g.projects = state.projects;
    g.history = std::fs::read(runs_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
}

/// Writes `value` next to `path` atomically (`fsync` + rename). The failure
/// is logged here and returned, so a caller that must not report success for
/// an unsaved change (saving a project) can pass it on.
fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let result = (|| {
        use std::io::Write as _;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let seq = JSON_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
        let tmp = path.with_file_name(format!(".{name}.{}.{seq}.tmp", std::process::id()));
        let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
        let write_res = (|| -> std::io::Result<()> {
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(&bytes)?;
            f.sync_all()?;
            drop(f);
            std::fs::rename(&tmp, path)
        })();
        if let Err(e) = write_res {
            let _ = std::fs::remove_file(&tmp);
            return Err(e.to_string());
        }
        Ok(())
    })();
    if let Err(e) = &result {
        tracing::warn!("builder: could not write {}: {e}", path.display());
    }
    result.map_err(|e| format!("could not save {}: {e}", path.display()))
}

fn snapshot_state(g: &Inner) -> StateFile {
    StateFile { max_parallel: g.max_parallel, projects: g.projects.clone() }
}

fn save_state_snapshot(file: &StateFile) -> Result<(), String> {
    let path = root().join("state.json");
    write_json(&path, file)?;
    if let Ok(mut g) = INNER.lock() {
        g.state_stat = file_stat(&path);
    }
    Ok(())
}

fn save_history(history: Vec<BuildRun>) {
    let path = root().join("runs.json");
    // Failure is logged by `write_json`; history is not worth failing a run for.
    if write_json(&path, &history).is_ok() {
        if let Ok(mut g) = INNER.lock() {
            g.runs_stat = file_stat(&path);
        }
    }
}

fn detail_path(run_id: &str) -> PathBuf {
    root().join("runs").join(format!("{run_id}.json"))
}

fn safe_id(id: &str) -> Result<(), String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Invalid id".to_string());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// buildx probe
// ---------------------------------------------------------------------------

/// When the probe ran, and the version it found.
type Probe = Option<(Instant, Option<String>)>;
static BUILDX_PROBE: LazyLock<Mutex<Probe>> = LazyLock::new(Default::default);

/// Installed buildx version, cached for a minute (the probe spawns a process).
fn buildx_version(state: &AppState) -> Option<String> {
    if let Some((at, v)) = BUILDX_PROBE.lock().ok().and_then(|g| g.clone()) {
        if at.elapsed() < Duration::from_secs(60) {
            return v;
        }
    }
    let v = crate::docker::engine::buildx_plugin_version(&crate::docker::engine::buildx_plugin(&state.engine.paths()));
    if let Ok(mut g) = BUILDX_PROBE.lock() {
        *g = Some((Instant::now(), v.clone()));
    }
    v
}

/// Called after buildx was installed or updated.
pub fn forget_buildx_probe() {
    if let Ok(mut g) = BUILDX_PROBE.lock() {
        *g = None;
    }
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

fn validate_project(p: &BuildProject) -> Result<(), String> {
    if p.name.trim().is_empty() {
        return Err("Project name is required".to_string());
    }
    if !matches!(p.kind.as_str(), "" | "dockerfile" | "bake") {
        return Err(format!("Unknown project kind '{}'", p.kind));
    }
    if !p.is_bake() && p.tags.iter().all(|t| t.trim().is_empty()) {
        return Err("At least one tag is required".to_string());
    }
    if p.is_remote() {
        if p.is_bake() {
            return Err("Bake projects need a local directory".to_string());
        }
        if p.watch {
            return Err("Watch mode needs a local directory".to_string());
        }
        if p.dockerfile.contains("..") || p.dockerfile.starts_with('/') {
            return Err("The Dockerfile path must be relative to the repository".to_string());
        }
    } else if p.is_bake() {
        let dir = Path::new(p.context_dir.trim());
        if !dir.is_absolute() || !dir.is_dir() {
            return Err(format!("Bake directory '{}' does not exist", p.context_dir));
        }
        let canon_dir = dir
            .canonicalize()
            .map_err(|e| format!("Bake directory '{}': {e}", p.context_dir))?;
        for f in &p.bake_files {
            let ft = f.trim();
            let fp = Path::new(ft);
            if ft.is_empty()
                || fp.is_absolute()
                || fp
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir | std::path::Component::Prefix(_)))
            {
                return Err(format!("Bake file '{f}' must be a path inside the directory"));
            }
            let candidate = dir.join(fp);
            if candidate.exists() || candidate.is_symlink() {
                let canon_file = candidate
                    .canonicalize()
                    .map_err(|e| format!("Bake file '{f}': {e}"))?;
                if !canon_file.starts_with(&canon_dir) {
                    return Err(format!("Bake file '{f}' escapes the bake directory"));
                }
            }
        }
        for t in &p.bake_targets {
            buildx::validate_bake_target(t)?;
        }
    } else {
        // Same context/Dockerfile rules as the classic build form.
        crate::docker::models::BuildOptions {
            context_dir: p.context_dir.clone(),
            dockerfile: p.dockerfile.clone(),
            tag: "x".into(),
            ..Default::default()
        }
        .validate()?;
    }
    if !p.is_bake() {
        let mut arg_keys = HashSet::new();
        for (i, a) in p.build_args.iter().enumerate() {
            let k = a.key.trim();
            if k.is_empty() {
                return Err(format!("Build arg #{} needs a name", i + 1));
            }
            if !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                return Err(format!("Build arg name '{k}' may only use letters, digits and '_'"));
            }
            if !arg_keys.insert(k.to_string()) {
                return Err(format!("Duplicate build arg name '{k}'"));
            }
        }
    }
    for pl in &p.platforms {
        buildx::validate_platform(pl)?;
    }
    if !p.is_bake() {
        let mut secret_ids = HashSet::new();
        for s in &p.secrets {
            if s.id.is_empty() || !s.id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')) {
                return Err(format!("Secret id '{}' may only use letters, digits, '_', '-' and '.'", s.id));
            }
            if !secret_ids.insert(s.id.clone()) {
                return Err(format!("Duplicate secret id '{}'", s.id));
            }
            match s.source.as_str() {
                "file" if Path::new(&s.value).is_absolute() => {}
                "file" => return Err(format!("Secret '{}' needs an absolute file path", s.id)),
                "env" if !s.value.is_empty()
                    && s.value.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                    && s.value.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') => {}
                "env" => return Err(format!("Secret '{}' needs an environment variable name", s.id)),
                other => return Err(format!("Secret '{}' has an unknown source '{other}'", s.id)),
            }
        }
        if !matches!(p.network.as_str(), "" | "default" | "host" | "none") {
            return Err(format!("Network must be default, host or none (got '{}')", p.network));
        }
        for h in &p.add_hosts {
            let ok = h.split_once(':').is_some_and(|(host, ip)| {
                !host.is_empty() && !ip.is_empty() && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
                    && (ip.parse::<std::net::IpAddr>().is_ok() || ip == "host-gateway")
            });
            if !ok {
                return Err(format!("Extra host '{h}' must look like name:1.2.3.4 or name:host-gateway"));
            }
        }
        let mut label_keys = HashSet::new();
        for l in &p.labels {
            let k = l.key.trim();
            if k.is_empty() || k.chars().any(char::is_whitespace) || k.contains('=') {
                return Err(format!("Label '{}' needs a name without spaces or '='", l.key));
            }
            if !label_keys.insert(k.to_string()) {
                return Err(format!("Duplicate label key '{k}'"));
            }
        }
        let shm = p.shm_size.trim();
        if !shm.is_empty() {
            let digits = shm.trim_end_matches(|c: char| "bkmgBKMG".contains(c));
            if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) || shm.len() - digits.len() > 1 {
                return Err(format!("shm-size '{shm}' must look like 64m or 1g"));
            }
        }
        for u in &p.ulimits {
            let valid_num = |n: &str| n == "-1" || n.parse::<u64>().is_ok();
            let ok = u.split_once('=').is_some_and(|(name, lim)| {
                let mut parts = lim.split(':');
                let first = parts.next();
                let second = parts.next();
                !name.is_empty()
                    && name.chars().all(|c| c.is_ascii_lowercase())
                    && parts.next().is_none()
                    && first.is_some_and(valid_num)
                    && second.is_none_or(valid_num)
            });
            if !ok {
                return Err(format!("ulimit '{u}' must look like nofile=1024:2048"));
            }
        }
        for c in p.cache_from.iter().chain(&p.cache_to) {
            if c.trim().is_empty() || c.contains(char::is_whitespace) {
                return Err(format!("Cache spec '{c}' must not contain spaces"));
            }
        }
    }
    if !p.builder.is_empty() && !p.builder.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')) {
        return Err(format!("Invalid builder name '{}'", p.builder));
    }
    match p.output.as_str() {
        "" | "load" | "push" => {}
        "oci" | "tar" => {
            if p.is_bake() {
                return Err("Bake projects can load or push only".to_string());
            }
            let dest = Path::new(p.output_dest.trim());
            if !dest.is_absolute() || dest.file_name().is_none() {
                return Err("The output file must be an absolute path".to_string());
            }
        }
        other => return Err(format!("Unknown output '{other}'")),
    }
    let has_tags = p.tags.iter().any(|t| !t.trim().is_empty());
    let loads = matches!(p.output.as_str(), "" | "load");
    if p.push_after && (!loads || !has_tags) {
        return Err("'Push after build' needs the load output and at least one tag".to_string());
    }
    if !p.kind_cluster.is_empty() {
        if !p.kind_cluster.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_')) {
            return Err(format!("Invalid kind cluster name '{}'", p.kind_cluster));
        }
        if !loads || !has_tags {
            return Err("Loading into kind needs the load output and a tag".to_string());
        }
    }
    if p.compose_file.trim().is_empty() != p.compose_service.trim().is_empty() {
        return Err("Pick both a compose file and a service, or neither".to_string());
    }
    if !p.compose_file.trim().is_empty() && !has_tags {
        return Err("Updating a compose service needs a tag".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn builder_list_projects() -> Result<Vec<BuildProject>, String> {
    tokio::task::spawn_blocking(|| {
        let mut list = lock().projects.clone();
        list.sort_by_key(|p| p.name.to_lowercase());
        list
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn builder_save_project(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    project: BuildProject,
) -> Result<BuildProject, String> {
    let saved = tokio::task::spawn_blocking(move || save_project_core(project))
        .await
        .map_err(|e| e.to_string())??;
    sync_watches(Some(&app), state.inner());
    let _ = app.emit("builder-projects-changed", ());
    Ok(saved)
}

pub(crate) fn save_project_core(mut project: BuildProject) -> Result<BuildProject, String> {
    project.name = project.name.trim().to_string();
    project.context_dir = project.context_dir.trim().to_string();
    project.dockerfile = match project.dockerfile.trim() {
        "" => "Dockerfile".to_string(),
        d => d.to_string(),
    };
    project.tags = project.tags.iter().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
    project.build_args.retain(|a| !a.key.trim().is_empty());
    project.target = project.target.trim().to_string();
    if project.kind.is_empty() {
        project.kind = "dockerfile".into();
    }
    if project.output.is_empty() {
        project.output = "load".into();
    }
    project.secrets.retain(|s| !s.id.trim().is_empty());
    for sec in project.secrets.iter_mut() {
        sec.id = sec.id.trim().to_string();
        sec.value = sec.value.trim().to_string();
        if sec.source.is_empty() {
            sec.source = "file".into();
        }
    }
    let clean = |v: &mut Vec<String>| {
        *v = v.iter().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect();
    };
    clean(&mut project.add_hosts);
    clean(&mut project.ulimits);
    clean(&mut project.cache_from);
    clean(&mut project.cache_to);
    clean(&mut project.bake_files);
    clean(&mut project.bake_targets);
    clean(&mut project.platforms);
    for l in project.labels.iter_mut() {
        l.key = l.key.trim().to_string();
    }
    project.labels.retain(|l| !l.key.is_empty());
    project.network = project.network.trim().to_string();
    project.shm_size = project.shm_size.trim().to_string();
    project.builder = project.builder.trim().to_string();
    project.output_dest = project.output_dest.trim().to_string();
    project.kind_cluster = project.kind_cluster.trim().to_string();
    project.compose_file = project.compose_file.trim().to_string();
    project.compose_service = project.compose_service.trim().to_string();
    if project.watch_debounce_ms == 0 {
        project.watch_debounce_ms = 1500;
    }
    project.watch_debounce_ms = project.watch_debounce_ms.clamp(300, 60_000);
    validate_project(&project)?;
    // Templates must expand to valid tags (git values are irrelevant here).
    let probe = buildx::TagValues {
        git_sha: Some("0000000".into()),
        git_branch: Some("main".into()),
        project: project.name.clone(),
        now: chrono::Local::now(),
    };
    for t in &project.tags {
        buildx::expand_tag(t, &probe)?;
    }
    let _save_guard = STATE_SAVE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (snapshot, prev_projects) = {
        let mut g = lock();
        if g
            .projects
            .iter()
            .any(|p| p.id != project.id && p.name.eq_ignore_ascii_case(&project.name))
        {
            return Err(format!("A project named '{}' already exists", project.name));
        }
        let prev = g.projects.clone();
        let now = now_ms();
        project.updated_at = now;
        if project.id.is_empty() {
            project.id = uuid::Uuid::new_v4().to_string();
            project.created_at = now;
            g.projects.push(project.clone());
        } else {
            safe_id(&project.id)?;
            let Some(slot) = g.projects.iter_mut().find(|p| p.id == project.id) else {
                return Err("Project not found".to_string());
            };
            project.created_at = slot.created_at;
            *slot = project.clone();
        }
        (snapshot_state(&g), prev)
    };
    if let Err(e) = save_state_snapshot(&snapshot) {
        lock().projects = prev_projects;
        return Err(e);
    }
    Ok(project)
}

#[tauri::command]
pub async fn builder_delete_project(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<(), String> {
    delete_project_core(id).await?;
    sync_watches(Some(&app), state.inner());
    let _ = app.emit("builder-projects-changed", ());
    Ok(())
}

/// App-free core of [`builder_delete_project`], shared with the MCP server.
pub(crate) async fn delete_project_core(id: String) -> Result<(), String> {
    REBUILD_PENDING.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    tokio::task::spawn_blocking(move || {
        {
            let _save_guard = STATE_SAVE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let (snapshot, idx, removed_proj) = {
                let mut g = lock();
                if g.active.values().any(|a| a.run.project_id == id) {
                    return Err("Cancel this project's running builds first".to_string());
                }
                let Some(idx) = g.projects.iter().position(|p| p.id == id) else {
                    return Err("Project not found".to_string());
                };
                let removed_proj = g.projects.remove(idx);
                (snapshot_state(&g), idx, removed_proj)
            };
            if let Err(e) = save_state_snapshot(&snapshot) {
                let mut g = lock();
                let pos = idx.min(g.projects.len());
                g.projects.insert(pos, removed_proj);
                return Err(e);
            }
        }
        let gone = {
            let _hist_guard = HISTORY_SAVE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let (gone, history) = {
                let mut g = lock();
                let (gone, kept): (Vec<BuildRun>, Vec<BuildRun>) =
                    std::mem::take(&mut g.history).into_iter().partition(|r| r.project_id == id);
                g.history = kept;
                let history = g.history.clone();
                (gone, history)
            };
            save_history(history);
            gone
        };
        for r in gone {
            let _ = std::fs::remove_file(detail_path(&r.id));
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn builder_dockerfile_stages(
    context_dir: String,
    dockerfile: String,
) -> Result<Vec<buildx::DockerfileStage>, String> {
    let opts = crate::docker::models::BuildOptions {
        context_dir,
        dockerfile,
        tag: "x".into(),
        ..Default::default()
    };
    let (context, rel) = opts.validate()?;
    let text = tokio::fs::read_to_string(context.join(rel)).await.map_err(|e| e.to_string())?;
    Ok(buildx::parse_stages(&text))
}

/// `git` facts of a context directory, each probe bounded by a timeout.
async fn git_values(context: &Path) -> (Option<String>, Option<String>) {
    let run = |args: &'static [&'static str]| {
        let dir = context.to_path_buf();
        async move {
            let mut cmd = std::process::Command::new("git");
            cmd.arg("-C").arg(&dir).args(args);
            let out = tokio::task::spawn_blocking(move || {
                crate::procutil::output_with_timeout(cmd, Duration::from_secs(5), "git")
            })
            .await
            .ok()?
            .ok()?;
            if !out.status.success() {
                return None;
            }
            let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
            (!v.is_empty() && v != "HEAD").then_some(v)
        }
    };
    let sha = run(&["rev-parse", "--short", "HEAD"]).await;
    let branch = if sha.is_some() { run(&["rev-parse", "--abbrev-ref", "HEAD"]).await } else { None };
    (sha, branch)
}

async fn expand_all(context: &Path, name: &str, tags: &[String]) -> Result<Vec<String>, String> {
    let needs_git = tags.iter().any(|t| t.contains("{git-"));
    let (git_sha, git_branch) = if needs_git { git_values(context).await } else { (None, None) };
    let v = buildx::TagValues { git_sha, git_branch, project: name.to_string(), now: chrono::Local::now() };
    let mut out: Vec<String> = Vec::new();
    for t in tags.iter().filter(|t| !t.trim().is_empty()) {
        let e = buildx::expand_tag(t, &v)?;
        if !out.contains(&e) {
            out.push(e);
        }
    }
    if out.is_empty() {
        return Err("At least one tag is required".to_string());
    }
    Ok(out)
}

#[tauri::command]
pub async fn builder_expand_tags(context_dir: String, name: String, tags: Vec<String>) -> Result<Vec<String>, String> {
    expand_all(Path::new(context_dir.trim()), &name, &tags).await
}

// ---------------------------------------------------------------------------
// Status and settings
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn builder_status(state: State<'_, Arc<AppState>>) -> Result<BuilderStatus, String> {
    status_core(state.inner().clone()).await
}

pub(crate) async fn status_core(state: Arc<AppState>) -> Result<BuilderStatus, String> {
    tokio::task::spawn_blocking(move || {
        let version = buildx_version(&state);
        let g = lock();
        let mut active: Vec<BuildRun> = g.active.values().map(|a| a.run.clone()).collect();
        active.sort_by_key(|r| r.queued_at);
        BuilderStatus {
            buildx_installed: version.is_some(),
            buildx_version: version,
            max_parallel: g.max_parallel,
            active,
            watching: watch_infos(),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn builder_set_max_parallel(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    value: u32,
) -> Result<u32, String> {
    let v = value.clamp(1, MAX_PARALLEL);
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let _save_guard = STATE_SAVE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (snapshot, prev) = {
            let mut g = lock();
            let prev = g.max_parallel;
            g.max_parallel = v;
            (snapshot_state(&g), prev)
        };
        if let Err(e) = save_state_snapshot(&snapshot) {
            lock().max_parallel = prev;
            return Err(e);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;
    pump(&Sink::new(Some(&app)), state.inner());
    Ok(v)
}

// ---------------------------------------------------------------------------
// Runs: queue
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn builder_start(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    project_id: String,
    no_cache: Option<bool>,
    pull: Option<bool>,
) -> Result<BuildRun, String> {
    start_core(Some(&app), state.inner(), &project_id, no_cache, pull, "manual").await
}

/// Turn a saved project into a fixed run plan (expanded tags, checked
/// secrets, resolved output).
async fn prepare(
    project: &BuildProject,
    no_cache: Option<bool>,
    pull: Option<bool>,
    remote_endpoint: bool,
) -> Result<Prepared, String> {
    validate_project(project)?;
    let remote = project.is_remote();
    let (context, dockerfile) = if remote || project.is_bake() {
        (PathBuf::from(project.context_dir.trim()), project.dockerfile.clone())
    } else {
        crate::docker::models::BuildOptions {
            context_dir: project.context_dir.clone(),
            dockerfile: project.dockerfile.clone(),
            tag: "x".into(),
            ..Default::default()
        }
        .validate()?
    };
    let tags = if project.is_bake() && project.tags.iter().all(|t| t.trim().is_empty()) {
        Vec::new()
    } else {
        // Remote contexts have no local git checkout to read.
        let git_dir = if remote { Path::new("/nonexistent") } else { context.as_path() };
        expand_all(git_dir, &project.name, &project.tags).await?
    };
    let mut secrets = Vec::new();
    if !project.is_bake() {
        for sec in &project.secrets {
            match sec.source.as_str() {
                "env" if std::env::var_os(&sec.value).is_none() => {
                    return Err(format!(
                        "Secret '{}': environment variable {} is not set for the app",
                        sec.id, sec.value
                    ));
                }
                "file" if remote_endpoint => {
                    return Err(format!(
                        "Secret '{}': local file secrets are not supported when using a remote Docker endpoint",
                        sec.id
                    ));
                }
                "file" if !Path::new(&sec.value).is_file() => {
                    return Err(format!("Secret '{}': file {} does not exist", sec.id, sec.value));
                }
                _ => {}
            }
            secrets.push(buildx::secret_spec(&sec.id, &sec.source, &sec.value));
        }
    }
    let output = match project.output.as_str() {
        "push" => buildx::OutputMode::Push,
        "oci" | "tar" => {
            let dest = PathBuf::from(&project.output_dest);
            if !dest.parent().is_some_and(|d| d.is_dir()) {
                return Err(format!("Output folder for {} does not exist", dest.display()));
            }
            if project.output == "oci" {
                buildx::OutputMode::Oci(project.output_dest.clone())
            } else {
                buildx::OutputMode::DockerTar(project.output_dest.clone())
            }
        }
        _ => buildx::OutputMode::Load,
    };
    let loads = output == buildx::OutputMode::Load;
    if project.push_after && !loads {
        return Err("'Push after build' needs the load output".to_string());
    }
    if project.push_after && tags.is_empty() {
        return Err("'Push after build' needs at least one tag".to_string());
    }
    let some = |s: &str| Some(s.to_string()).filter(|s| !s.is_empty());
    let first_tag_needed = !project.kind_cluster.is_empty() || !project.compose_file.is_empty();
    if first_tag_needed && tags.is_empty() {
        return Err("Loading into kind or updating compose needs a tag".to_string());
    }
    if !project.kind_cluster.is_empty() && !loads {
        return Err("Loading into kind needs the load output".to_string());
    }
    if remote_endpoint && !project.kind_cluster.is_empty() {
        return Err("Loading into a local kind cluster is not supported when using a remote Docker endpoint".to_string());
    }
    Ok(Prepared {
        context,
        dockerfile,
        tags,
        build_args: if project.is_bake() {
            Vec::new()
        } else {
            project
                .build_args
                .iter()
                .filter(|a| !a.key.trim().is_empty())
                .map(|a| (a.key.trim().to_string(), a.value.clone()))
                .collect()
        },
        target: some(&project.target),
        platforms: project.platforms.clone(),
        no_cache: no_cache.unwrap_or(project.no_cache),
        pull: pull.unwrap_or(project.pull),
        remote,
        builder: some(&project.builder),
        secrets,
        ssh: !project.is_bake() && project.ssh,
        network: if project.is_bake() { None } else { some(&project.network).filter(|n| n != "default") },
        add_hosts: if project.is_bake() { Vec::new() } else { project.add_hosts.clone() },
        labels: if project.is_bake() {
            Vec::new()
        } else {
            project.labels.iter().map(|l| (l.key.trim().to_string(), l.value.clone())).collect()
        },
        shm_size: if project.is_bake() { None } else { some(&project.shm_size) },
        ulimits: if project.is_bake() { Vec::new() } else { project.ulimits.clone() },
        cache_from: if project.is_bake() { Vec::new() } else { project.cache_from.clone() },
        cache_to: if project.is_bake() { Vec::new() } else { project.cache_to.clone() },
        output,
        bake: project.is_bake().then(|| (project.bake_files.clone(), project.bake_targets.clone())),
        push_after: project.push_after,
        kind_cluster: some(&project.kind_cluster),
        compose: (!project.compose_file.is_empty()).then(|| (project.compose_file.clone(), project.compose_service.clone())),
    })
}

/// App-free core of [`builder_start`]; the MCP server and watch mode call it too.
pub(crate) async fn start_core(
    app: Option<&AppHandle>,
    state: &Arc<AppState>,
    project_id: &str,
    no_cache: Option<bool>,
    pull: Option<bool>,
    trigger: &str,
) -> Result<BuildRun, String> {
    let project = lock()
        .projects
        .iter()
        .find(|p| p.id == project_id)
        .cloned()
        .ok_or_else(|| "Project not found".to_string())?;
    start_project_core(app, state, project, no_cache, pull, trigger).await
}

/// Runs a build from any validated [`BuildProject`] (saved or ad-hoc).
pub(crate) async fn start_project_core(
    app: Option<&AppHandle>,
    state: &Arc<AppState>,
    project: BuildProject,
    no_cache: Option<bool>,
    pull: Option<bool>,
    trigger: &str,
) -> Result<BuildRun, String> {
    let remote_endpoint = state.remote_endpoint_active().await;
    let prepared = prepare(&project, no_cache, pull, remote_endpoint).await?;
    let preview = match &prepared.bake {
        Some(_) => buildx::bake_preview(&bake_request_for(&prepared, String::new())),
        None => buildx::command_preview(&request_for(&prepared, String::new(), String::new())),
    };
    let run = BuildRun {
        id: uuid::Uuid::new_v4().to_string(),
        project_id: project.id.clone(),
        project_name: project.name.clone(),
        status: RunStatus::Queued,
        engine: "buildkit".into(),
        tags: prepared.tags.clone(),
        command: preview,
        queued_at: now_ms(),
        started_at: None,
        finished_at: None,
        duration_ms: None,
        image_id: None,
        image_size: None,
        error: None,
        total_steps: 0,
        cached_steps: 0,
        no_cache: prepared.no_cache,
        pull: prepared.pull,
        kind: if prepared.bake.is_some() { "bake" } else { "build" }.into(),
        output: if project.output.is_empty() { "load".into() } else { project.output.clone() },
        trigger: trigger.to_string(),
        post: Vec::new(),
    };
    {
        let mut g = lock();
        // Checked under the same lock that inserts the run: two clicks, or a
        // watch trigger racing a manual start, must not both get through.
        // Two runs of one project would write the same output file and push
        // the same tag at the same time.
        if g.active.values().any(|a| a.run.project_id == project.id) {
            return Err(format!(
                "'{}' is already building; wait for it to finish or cancel it first",
                project.name
            ));
        }
        g.active.insert(
            run.id.clone(),
            Active {
                run: run.clone(),
                prepared,
                steps: Vec::new(),
                logs: VecDeque::new(),
                cancel: Arc::new(AtomicBool::new(false)),
                cancel_notify: Arc::new(tokio::sync::Notify::new()),
                pid: None,
            },
        );
        g.queue.push_back(run.id.clone());
    }
    let sink = Sink::new(app);
    sink.emit("builder-run", &run);
    pump(&sink, state);
    let current = lock().active.get(&run.id).map(|a| a.run.clone()).unwrap_or(run);
    Ok(current)
}

fn request_for(p: &Prepared, iidfile: String, metadata_file: String) -> BuildxRequest {
    BuildxRequest {
        context: p.context.display().to_string(),
        dockerfile: p.dockerfile.clone(),
        tags: p.tags.clone(),
        build_args: p.build_args.clone(),
        target: p.target.clone(),
        platforms: p.platforms.clone(),
        no_cache: p.no_cache,
        pull: p.pull,
        iidfile,
        builder: p.builder.clone(),
        secrets: p.secrets.clone(),
        ssh: p.ssh,
        network: p.network.clone(),
        add_hosts: p.add_hosts.clone(),
        labels: p.labels.clone(),
        shm_size: p.shm_size.clone(),
        ulimits: p.ulimits.clone(),
        cache_from: p.cache_from.clone(),
        cache_to: p.cache_to.clone(),
        output: p.output.clone(),
        metadata_file,
        remote: p.remote,
    }
}

fn bake_request_for(p: &Prepared, metadata_file: String) -> buildx::BakeRequest {
    let (files, targets) = p.bake.clone().unwrap_or_default();
    let mut set = Vec::new();
    if !p.platforms.is_empty() {
        set.push(format!("*.platform={}", p.platforms.join(",")));
    }
    buildx::BakeRequest {
        files,
        targets,
        builder: p.builder.clone(),
        no_cache: p.no_cache,
        pull: p.pull,
        output: p.output.clone(),
        metadata_file,
        set,
    }
}

/// Start queued runs while there is room.
fn pump(sink: &Sink, state: &Arc<AppState>) {
    let mut started = Vec::new();
    {
        let mut g = lock();
        let running = g.active.values().filter(|a| a.run.status == RunStatus::Running).count() as u32;
        let mut room = g.max_parallel.saturating_sub(running);
        while room > 0 {
            let Some(id) = g.queue.pop_front() else { break };
            let Some(a) = g.active.get_mut(&id) else { continue };
            if a.cancel.load(Ordering::Relaxed) {
                continue;
            }
            a.run.status = RunStatus::Running;
            a.run.started_at = Some(now_ms());
            started.push((a.run.clone(), a.prepared.clone(), a.cancel.clone(), a.cancel_notify.clone()));
            room -= 1;
        }
    }
    for (run, prepared, cancel, cancel_notify) in started {
        sink.emit("builder-run", &run);
        let sink = sink.clone();
        let state = state.clone();
        crate::runtime::spawn(async move {
            execute(sink, state, run, prepared, cancel, cancel_notify).await;
        });
    }
}

#[tauri::command]
pub async fn builder_cancel(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    run_id: String,
) -> Result<(), String> {
    cancel_core(Some(&app), state.inner(), &run_id).await
}

pub(crate) async fn cancel_core(app: Option<&AppHandle>, state: &Arc<AppState>, run_id: &str) -> Result<(), String> {
    let run_id = run_id.to_string();
    let queued = {
        let mut g = lock();
        let Some(a) = g.active.get(&run_id) else {
            return Err("That build is not running".to_string());
        };
        a.cancel.store(true, Ordering::Relaxed);
        a.cancel_notify.notify_waiters();
        if a.run.status == RunStatus::Queued {
            g.queue.retain(|id| id != &run_id);
            g.active.remove(&run_id).map(|a| a.run)
        } else {
            None
        }
    };
    // A queued run never started: record it as cancelled right away.
    if let Some(mut run) = queued {
        run.status = RunStatus::Cancelled;
        run.finished_at = Some(now_ms());
        finish(&Sink::new(app), state, run, Vec::new(), Vec::new()).await;
    }
    Ok(())
}

/// Stop every build; used when the app quits. Children are killed directly
/// because the runtime may not get to run the build tasks again.
pub fn cancel_all() {
    let g = INNER.lock().unwrap_or_else(|e| e.into_inner());
    for a in g.active.values() {
        a.cancel.store(true, Ordering::Relaxed);
        a.cancel_notify.notify_waiters();
        if let Some(pid) = a.pid {
            // SAFETY: signalling a child process we spawned; a stale pid is
            // impossible while its Active entry exists (removed after reaping).
            unsafe {
                libc::kill(pid as i32, libc::SIGKILL);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Runs: execution
// ---------------------------------------------------------------------------

/// Merge a batch of changes into the live record and tell the window.
fn publish(sink: &Sink, run_id: &str, steps: Vec<BuildStepState>, logs: Vec<BuildLogLine>) {
    if steps.is_empty() && logs.is_empty() {
        return;
    }
    {
        let mut g = lock();
        if let Some(a) = g.active.get_mut(run_id) {
            for s in &steps {
                match a.steps.iter_mut().find(|x| x.id == s.id) {
                    Some(slot) => *slot = s.clone(),
                    None => a.steps.push(s.clone()),
                }
            }
            a.logs.extend(logs.iter().cloned());
            while a.logs.len() > MAX_LOG_LINES {
                a.logs.pop_front();
            }
        }
    }
    sink.emit("builder-progress", ProgressEvent { run_id: run_id.to_string(), steps, logs });
}

async fn execute(
    sink: Sink,
    state: Arc<AppState>,
    mut run: BuildRun,
    prepared: Prepared,
    cancel: Arc<AtomicBool>,
    cancel_notify: Arc<tokio::sync::Notify>,
) {
    let use_buildkit = {
        let st = state.clone();
        tokio::task::spawn_blocking(move || buildx_version(&st)).await.ok().flatten().is_some()
    };
    let result = if use_buildkit {
        run.engine = "buildkit".into();
        set_engine(&run.id, "buildkit");
        match run_buildkit(&sink, &state, &run.id, &prepared, &cancel, &cancel_notify).await {
            Err(BuildFailure::Spawn(e)) if prepared.buildkit_only().is_none() => {
                tracing::warn!("builder: buildx could not start ({e}); using the classic builder");
                run.engine = "classic".into();
                set_engine(&run.id, "classic");
                run_classic(&sink, &state, &run.id, &prepared, &cancel).await
            }
            other => other,
        }
    } else {
        run.engine = "classic".into();
        set_engine(&run.id, "classic");
        if let Some(what) = prepared.buildkit_only() {
            Err(BuildFailure::Build(format!("{what} need BuildKit — install buildx in Settings")))
        } else {
            run_classic(&sink, &state, &run.id, &prepared, &cancel).await
        }
    };

    let steps = lock().active.get(&run.id).map(|a| a.steps.clone()).unwrap_or_default();
    let real: Vec<&BuildStepState> = steps.iter().filter(|s| !s.internal).collect();
    run.total_steps = real.len() as u32;
    run.cached_steps = real.iter().filter(|s| s.status == buildx::StepStatus::Cached).count() as u32;
    if cancel.load(Ordering::Relaxed) {
        run.status = RunStatus::Cancelled;
    } else {
        match result {
            Ok(image_id) => {
                run.status = RunStatus::Succeeded;
                if let Some(id) = image_id.filter(|i| !i.is_empty()) {
                    if prepared.output == buildx::OutputMode::Load {
                        if let Ok(client) = state.get_client().await {
                            run.image_size = client.image_size(&id).await;
                        }
                    }
                    run.image_id = Some(id);
                }
                run.post = post_actions(&sink, &state, &run, &prepared, &cancel).await;
            }
            Err(BuildFailure::Spawn(e)) | Err(BuildFailure::Build(e)) => {
                run.status = RunStatus::Failed;
                run.error = Some(e);
            }
        }
    }
    run.finished_at = Some(now_ms());
    run.duration_ms = run.started_at.map(|s| (run.finished_at.unwrap_or(s) - s).max(0) as u64);
    let logs = lock().active.get(&run.id).map(|a| a.logs.iter().cloned().collect::<Vec<_>>()).unwrap_or_default();
    finish(&sink, &state, run, steps, logs).await;
}

fn set_engine(run_id: &str, engine: &str) {
    if let Some(a) = lock().active.get_mut(run_id) {
        a.run.engine = engine.to_string();
    }
}

fn set_pid(run_id: &str, pid: Option<u32>) {
    if let Some(a) = lock().active.get_mut(run_id) {
        a.pid = pid;
    }
}

enum BuildFailure {
    /// The builder could not be started at all (fallback is allowed).
    Spawn(String),
    /// The build ran and failed.
    Build(String),
}

/// A per-run DOCKER_CONFIG holding only the app's registry logins, plus a
/// link to the shared buildx state so builder instances persist.
async fn prepare_config_dir(state: &AppState, run_id: &str) -> Result<PathBuf, String> {
    let dir = root().join("tmp").join(run_id);
    let auths: serde_json::Map<String, serde_json::Value> = {
        use base64::Engine;
        let cfg = state.config.read().await;
        cfg.registries
            .iter()
            .map(|r| {
                let c = r.credentials();
                let mut entry = serde_json::Map::new();
                let user = c.username.unwrap_or_default();
                let pass = c.password.unwrap_or_default();
                if !user.is_empty() || !pass.is_empty() {
                    entry.insert(
                        "auth".into(),
                        base64::engine::general_purpose::STANDARD.encode(format!("{user}:{pass}")).into(),
                    );
                }
                if let Some(t) = c.identitytoken.filter(|t| !t.is_empty()) {
                    entry.insert("identitytoken".into(), t.into());
                }
                (crate::commands::images::build_auth_key(&r.host), serde_json::Value::Object(entry))
            })
            .collect()
    };
    let shared = state.engine.paths().current_dir.join("docker-config").join("buildx");
    let d = dir.clone();
    tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&d)?;
        let body = serde_json::json!({ "auths": auths });
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(d.join("config.json"))?;
        std::io::Write::write_all(&mut f, body.to_string().as_bytes())?;
        std::fs::create_dir_all(&shared)?;
        let link = d.join("buildx");
        if !link.exists() {
            std::os::unix::fs::symlink(&shared, &link)?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("prepare build config: {e}"))?;
    Ok(dir)
}

async fn run_buildkit(
    sink: &Sink,
    state: &AppState,
    run_id: &str,
    prepared: &Prepared,
    cancel: &Arc<AtomicBool>,
    cancel_notify: &Arc<tokio::sync::Notify>,
) -> Result<Option<String>, BuildFailure> {
    let host = state.active_docker_host().await.map_err(BuildFailure::Build)?;
    let paths = state.engine.paths();
    let bin = crate::docker::engine::buildx_plugin(&paths);
    let cfg_dir = prepare_config_dir(state, run_id).await.map_err(BuildFailure::Spawn)?;
    let iidfile = cfg_dir.join("iid");
    let metafile = cfg_dir.join("metadata.json");

    let mut cmd = tokio::process::Command::new(&bin);
    match &prepared.bake {
        Some(_) => {
            cmd.args(buildx::bake_argv(&bake_request_for(prepared, metafile.display().to_string())))
                .current_dir(&prepared.context);
        }
        None => {
            // `--iidfile` only means the image ID when the image is loaded.
            let iid = if prepared.output == buildx::OutputMode::Load { iidfile.display().to_string() } else { String::new() };
            cmd.args(buildx::build_argv(&request_for(prepared, iid, metafile.display().to_string())));
        }
    }
    cmd.env("DOCKER_HOST", host)
        .env("DOCKER_CONFIG", &cfg_dir)
        .env("BUILDX_NO_DEFAULT_ATTESTATIONS", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            cleanup_dir(&cfg_dir).await;
            return Err(BuildFailure::Spawn(format!("{}: {e}", bin.display())));
        }
    };
    let pid = child.id();
    set_pid(run_id, pid);
    let stderr = child.stderr.take().expect("stderr piped");
    let mut lines = tokio::io::BufReader::new(stderr).lines();
    let mut tracker = StepTracker::default();
    let mut tick = tokio::time::interval(FLUSH_EVERY);
    let mut tail: VecDeque<String> = VecDeque::new();
    let mut cancel_started = cancel.load(Ordering::Relaxed);
    let mut killed = false;
    let mut kill_deadline: Option<tokio::time::Instant> = if cancel_started {
        if let Some(p) = pid {
            // SAFETY: `p` belongs to the live child we just spawned.
            unsafe { libc::kill(p as i32, libc::SIGINT); }
        }
        Some(tokio::time::Instant::now() + Duration::from_secs(3))
    } else {
        None
    };
    let mut child_status: Option<std::io::Result<std::process::ExitStatus>> = None;
    let mut stderr_eof = false;
    loop {
        tokio::select! {
            line = lines.next_line(), if !stderr_eof => match line {
                Ok(Some(l)) => {
                    if !l.starts_with('{') {
                        tail.push_back(l.clone());
                        if tail.len() > 20 { tail.pop_front(); }
                    }
                    tracker.feed_line(&l);
                }
                _ => {
                    stderr_eof = true;
                    if child_status.is_some() {
                        break;
                    }
                }
            },
            st = child.wait(), if child_status.is_none() => {
                child_status = Some(st);
                if !stderr_eof {
                    let drain_until = tokio::time::Instant::now() + Duration::from_millis(100);
                    while let Ok(Ok(Some(l))) = tokio::time::timeout_at(drain_until, lines.next_line()).await {
                        if !l.starts_with('{') {
                            tail.push_back(l.clone());
                            if tail.len() > 20 { tail.pop_front(); }
                        }
                        tracker.feed_line(&l);
                    }
                }
                break;
            },
            _ = cancel_notify.notified(), if !cancel_started => {
                cancel_started = true;
                if let Some(p) = pid {
                    // SAFETY: `p` belongs to the live child we spawned and have not waited on yet.
                    unsafe { libc::kill(p as i32, libc::SIGINT); }
                }
                kill_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(3));
            },
            _ = async {
                if let Some(d) = kill_deadline {
                    tokio::time::sleep_until(d).await;
                }
            }, if kill_deadline.is_some() && !killed => {
                killed = true;
                if let Some(p) = pid {
                    // SAFETY: `p` belongs to the live child we spawned and have not waited on yet.
                    unsafe { libc::kill(p as i32, libc::SIGKILL); }
                }
            },
            _ = tick.tick() => {
                let (s, l) = tracker.take_changes();
                publish(sink, run_id, s, l);
            }
        }
    }
    let status = match child_status {
        Some(st) => st,
        None => child.wait().await,
    };
    set_pid(run_id, None);
    tracker.flush_partial();
    let (s, l) = tracker.take_changes();
    publish(sink, run_id, s, l);
    let iid = match tokio::fs::read_to_string(&iidfile).await {
        Ok(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        _ => tokio::fs::read_to_string(&metafile)
            .await
            .ok()
            .and_then(|m| buildx::image_id_from_metadata(&m)),
    };
    cleanup_dir(&cfg_dir).await;

    if cancel.load(Ordering::Relaxed) {
        return Ok(None);
    }
    match status {
        Ok(st) if st.success() => Ok(iid),
        Ok(st) => {
            let summary = tail
                .iter()
                .rev()
                .find(|l| l.starts_with("ERROR:"))
                .map(|l| l.trim_start_matches("ERROR:").trim().to_string())
                .or_else(|| tracker.first_error())
                .unwrap_or_else(|| format!("buildx exited with {st}"));
            Err(BuildFailure::Build(summary))
        }
        Err(e) => Err(BuildFailure::Build(format!("waiting for buildx: {e}"))),
    }
}

async fn cleanup_dir(dir: &Path) {
    let d = dir.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || {
        // Drop the symlink first so the shared buildx state is never followed.
        let _ = std::fs::remove_file(d.join("buildx"));
        let _ = std::fs::remove_dir_all(&d);
    })
    .await;
}

async fn run_classic(
    sink: &Sink,
    state: &AppState,
    run_id: &str,
    prepared: &Prepared,
    cancel: &Arc<AtomicBool>,
) -> Result<Option<String>, BuildFailure> {
    let client = state.get_client().await.map_err(BuildFailure::Build)?;
    let opts = crate::docker::models::BuildOptions {
        context_dir: prepared.context.display().to_string(),
        dockerfile: prepared.dockerfile.clone(),
        tag: prepared.tags.first().cloned().unwrap_or_default(),
        target: prepared.target.clone(),
        no_cache: prepared.no_cache,
        pull: prepared.pull,
        build_args: prepared
            .build_args
            .iter()
            .map(|(k, v)| BuildArg { key: k.clone(), value: v.clone() })
            .collect(),
    };
    let registry_auth = {
        let cfg = state.config.read().await;
        let map: HashMap<String, bollard::auth::DockerCredentials> = cfg
            .registries
            .iter()
            .map(|r| (crate::commands::images::build_auth_key(&r.host), r.credentials()))
            .collect();
        (!map.is_empty()).then_some(map)
    };
    let tracker = Arc::new(Mutex::new(buildx::ClassicTracker::default()));
    let last_flush = Arc::new(Mutex::new(Instant::now()));
    let result = {
        let tracker = tracker.clone();
        let last_flush = last_flush.clone();
        let sink = sink.clone();
        let run_id = run_id.to_string();
        client
            .build_image(&opts, cancel, registry_auth, move |step| {
                let text = step.log.unwrap_or(step.status);
                let mut t = tracker.lock().unwrap_or_else(|e| e.into_inner());
                t.feed(&text, now_ms());
                let mut lf = last_flush.lock().unwrap_or_else(|e| e.into_inner());
                if lf.elapsed() >= FLUSH_EVERY {
                    *lf = Instant::now();
                    let (s, l) = t.tracker().take_changes();
                    drop(t);
                    publish(&sink, &run_id, s, l);
                }
            })
            .await
    };
    {
        let mut t = tracker.lock().unwrap_or_else(|e| e.into_inner());
        let err = result.as_ref().err().map(|e| e.to_string());
        t.finish(now_ms(), err.as_deref());
        let (s, l) = t.tracker().take_changes();
        drop(t);
        publish(sink, run_id, s, l);
    }
    let image_id = result.map_err(|e| BuildFailure::Build(e.to_string()))?;
    // The classic API takes one tag; apply the others afterwards.
    if let Some(id) = image_id.as_deref() {
        for extra in prepared.tags.iter().skip(1) {
            let slash = extra.rfind('/').map(|i| i + 1).unwrap_or(0);
            let (repo, tag) = match extra[slash..].rfind(':') {
                Some(i) => (&extra[..slash + i], &extra[slash + i + 1..]),
                None => (extra.as_str(), "latest"),
            };
            if let Err(e) = client.tag_image(id, repo, tag).await {
                return Err(BuildFailure::Build(format!("tagging {extra}: {e}")));
            }
        }
    }
    Ok(image_id)
}

fn post_log(sink: &Sink, run_id: &str, text: String) {
    publish(sink, run_id, Vec::new(), vec![BuildLogLine { step: None, text }]);
}

/// Push, load into kind and point a compose service at the new image, as
/// the project asks. Each step is recorded; a failure does not undo the build.
async fn post_actions(
    sink: &Sink,
    state: &Arc<AppState>,
    run: &BuildRun,
    p: &Prepared,
    cancel: &Arc<AtomicBool>,
) -> Vec<PostAction> {
    let mut out = Vec::new();
    let app = sink.0.as_ref();
    let record = |kind: &str, target: &str, r: Result<(), String>, out: &mut Vec<PostAction>| {
        let line = match &r {
            Ok(()) => format!("[post] {kind} {target}: done"),
            Err(e) => format!("[post] {kind} {target}: {e}"),
        };
        post_log(sink, &run.id, line);
        out.push(PostAction { kind: kind.into(), target: target.into(), ok: r.is_ok(), error: r.err() });
    };
    if p.push_after {
        for tag in &p.tags {
            if cancel.load(Ordering::Relaxed) {
                return out;
            }
            post_log(sink, &run.id, format!("[post] pushing {tag}…"));
            let r = crate::commands::images::push_image_core(state, app, tag.clone()).await;
            record("push", tag, r, &mut out);
        }
    }
    let first = p.tags.first().cloned().unwrap_or_default();
    if let Some(cluster) = &p.kind_cluster {
        if cancel.load(Ordering::Relaxed) {
            return out;
        }
        if state.remote_endpoint_active().await {
            record(
                "kind",
                cluster,
                Err("Loading into a local kind cluster is not supported when using a remote Docker endpoint".into()),
                &mut out,
            );
        } else {
            post_log(sink, &run.id, format!("[post] loading {first} into kind cluster {cluster}…"));
            let r = crate::commands::kind::load_image_to_cluster_core(state, app, cluster.clone(), first.clone()).await;
            record("kind", cluster, r, &mut out);
        }
    }
    if let Some((file, service)) = &p.compose {
        let r = compose_attach_core(file, service, &first).await;
        record("compose", &format!("{file} › {service}"), r, &mut out);
    }
    out
}

/// Set `services.<service>.image` of a compose file, validating like the
/// compose editor's save.
pub(crate) async fn compose_attach_core(file_path: &str, service: &str, image: &str) -> Result<(), String> {
    let file = crate::docker::compose::resolve_compose_file(file_path).map_err(|e| format!("{e:#}"))?;
    let original = crate::docker::compose::read_text(&file)
        .map_err(|e| format!("{e:#}"))?
        .ok_or_else(|| format!("{} is empty", file.display()))?;
    let updated = buildx::set_service_image(&original, service, image)?;
    if updated == original {
        return Ok(());
    }
    crate::commands::compose::compose_save_file(file.display().to_string(), updated, original).await
}

#[tauri::command]
pub async fn builder_compose_attach(file_path: String, service: String, image: String) -> Result<(), String> {
    buildx::validate_image_ref(image.trim())?;
    compose_attach_core(&file_path, service.trim(), image.trim()).await
}

/// Record a finished run: history, detail file, events, notification, and
/// start whatever is queued next.
async fn finish(sink: &Sink, state: &Arc<AppState>, run: BuildRun, steps: Vec<BuildStepState>, logs: Vec<BuildLogLine>) {
    debug_assert!(run.status.finished());
    let dropped = {
        let mut g = lock();
        g.active.remove(&run.id);
        g.history.insert(0, run.clone());
        prune_history(&mut g.history)
    };
    let detail = BuildRunDetail { run: run.clone(), steps, logs };
    let _ = tokio::task::spawn_blocking(move || {
        let _ = write_json(&detail_path(&detail.run.id), &detail);
        {
            let _hist_guard = HISTORY_SAVE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let history = lock().history.clone();
            save_history(history);
        }
        for id in dropped {
            let _ = std::fs::remove_file(detail_path(&id));
        }
    })
    .await;
    sink.emit("builder-run", &run);
    if let Some(app) = &sink.0 {
        notify(app, state, &run).await;
    }
    pump(sink, state);
    let again = REBUILD_PENDING.lock().unwrap_or_else(|e| e.into_inner()).remove(&run.project_id);
    if again && run.status != RunStatus::Cancelled {
        let (sink, state, id) = (sink.clone(), state.clone(), run.project_id.clone());
        // Spawned: awaiting `start_core` here would make `finish` recursive.
        crate::runtime::spawn(async move {
            if let Err(e) = start_core(sink.0.as_ref(), &state, &id, None, None, "watch").await {
                tracing::warn!("builder watch rebuild failed to start: {e}");
            }
        });
    }
}

/// Keep at most [`MAX_RUNS_PER_PROJECT`] per project and
/// [`MAX_RUNS_TOTAL`] overall; returns the ids that were dropped.
fn prune_history(history: &mut Vec<BuildRun>) -> Vec<String> {
    let mut per: HashMap<String, usize> = HashMap::new();
    let mut dropped = Vec::new();
    let mut kept = Vec::with_capacity(history.len());
    for r in history.drain(..) {
        let n = per.entry(r.project_id.clone()).or_default();
        *n += 1;
        if *n > MAX_RUNS_PER_PROJECT || kept.len() >= MAX_RUNS_TOTAL {
            dropped.push(r.id);
        } else {
            kept.push(r);
        }
    }
    *history = kept;
    dropped
}

async fn notify(app: &AppHandle, state: &AppState, run: &BuildRun) {
    if run.status == RunStatus::Cancelled || !state.config.read().await.notifications.build_done {
        return;
    }
    use tauri_plugin_notification::NotificationExt;
    let (title, body) = match run.status {
        RunStatus::Succeeded => (
            format!("Build succeeded: {}", run.project_name),
            format!(
                "{} in {}s",
                run.tags.first().cloned().unwrap_or_default(),
                run.duration_ms.unwrap_or(0) / 1000
            ),
        ),
        _ => (
            format!("Build failed: {}", run.project_name),
            run.error.clone().unwrap_or_else(|| "See the build log".into()).chars().take(200).collect(),
        ),
    };
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        tracing::warn!("desktop notification failed: {e}");
    }
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

/// Resolve a project by id or (case-insensitive) name, for MCP callers.
pub(crate) fn find_project(key: &str) -> Option<BuildProject> {
    let g = lock();
    g.projects
        .iter()
        .find(|p| p.id == key)
        .or_else(|| g.projects.iter().find(|p| p.name.eq_ignore_ascii_case(key)))
        .cloned()
}

/// The run's current record, live or finished.
pub(crate) fn run_record(run_id: &str) -> Option<BuildRun> {
    let g = lock();
    g.active
        .get(run_id)
        .map(|a| a.run.clone())
        .or_else(|| g.history.iter().find(|r| r.id == run_id).cloned())
}

/// Wait until a run has finished, polling its record (MCP `wait`).
pub(crate) async fn wait_for(run_id: &str, limit: Duration) -> Option<BuildRun> {
    let deadline = Instant::now() + limit;
    loop {
        let r = run_record(run_id);
        if r.as_ref().is_none_or(|r| r.status.finished()) || Instant::now() >= deadline {
            return r;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

#[tauri::command]
pub async fn builder_list_runs(project_id: Option<String>, limit: Option<usize>) -> Result<Vec<BuildRun>, String> {
    let g = lock();
    let mut out: Vec<BuildRun> = g
        .active
        .values()
        .map(|a| a.run.clone())
        .filter(|r| project_id.as_deref().is_none_or(|p| r.project_id == p))
        .collect();
    out.sort_by_key(|r| std::cmp::Reverse(r.queued_at));
    out.extend(
        g.history
            .iter()
            .filter(|r| project_id.as_deref().is_none_or(|p| r.project_id == p))
            .cloned(),
    );
    out.truncate(limit.unwrap_or(100).clamp(1, MAX_RUNS_TOTAL));
    Ok(out)
}

#[tauri::command]
pub async fn builder_run_detail(run_id: String) -> Result<BuildRunDetail, String> {
    safe_id(&run_id)?;
    {
        let g = lock();
        if let Some(a) = g.active.get(&run_id) {
            return Ok(BuildRunDetail {
                run: a.run.clone(),
                steps: a.steps.clone(),
                logs: a.logs.iter().cloned().collect(),
            });
        }
    }
    let bytes = tokio::fs::read(detail_path(&run_id))
        .await
        .map_err(|_| "This build's log is no longer available".to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| format!("Unreadable build record: {e}"))
}

#[tauri::command]
pub async fn builder_delete_run(run_id: String) -> Result<(), String> {
    safe_id(&run_id)?;
    tokio::task::spawn_blocking(move || {
        let _hist_guard = HISTORY_SAVE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let history = {
            let mut g = lock();
            if g.active.contains_key(&run_id) {
                return Err("Cancel the build before deleting it".to_string());
            }
            g.history.retain(|r| r.id != run_id);
            g.history.clone()
        };
        save_history(history);
        let _ = std::fs::remove_file(detail_path(&run_id));
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn builder_clear_history(project_id: Option<String>) -> Result<usize, String> {
    tokio::task::spawn_blocking(move || {
        let _hist_guard = HISTORY_SAVE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (gone, history) = {
            let mut g = lock();
            let (gone, kept): (Vec<BuildRun>, Vec<BuildRun>) = std::mem::take(&mut g.history)
                .into_iter()
                .partition(|r| project_id.as_deref().is_none_or(|p| r.project_id == p));
            g.history = kept;
            let history = g.history.clone();
            (gone, history)
        };
        save_history(history);
        for r in &gone {
            let _ = std::fs::remove_file(detail_path(&r.id));
        }
        gone.len()
    })
    .await
    .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Context files: Dockerfile / .dockerignore editor, lint, size
// ---------------------------------------------------------------------------

const MAX_EDIT_BYTES: u64 = 1024 * 1024;

/// `rel` inside `context`, refusing absolute paths, `..` and symlinks that
/// lead outside.
fn resolve_in_context(context_dir: &str, rel: &str) -> Result<PathBuf, String> {
    let ctx = Path::new(context_dir.trim());
    if !ctx.is_absolute() || !ctx.is_dir() {
        return Err(format!("'{context_dir}' is not a directory"));
    }
    let rel = rel.trim().trim_start_matches("./");
    let rp = Path::new(rel);
    if rel.is_empty()
        || rp.is_absolute()
        || rp.components().any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err(format!("'{rel}' must be a path inside the context"));
    }
    let full = ctx.join(rp);
    let canon_ctx = ctx.canonicalize().map_err(|e| e.to_string())?;
    let parent = full.parent().ok_or("bad path")?;
    let canon_parent = parent
        .canonicalize()
        .map_err(|_| format!("Folder {} does not exist", parent.display()))?;
    if !canon_parent.starts_with(&canon_ctx) {
        return Err("The path leaves the context".to_string());
    }
    if full.is_symlink() {
        let target = full.canonicalize().map_err(|e| e.to_string())?;
        if !target.starts_with(&canon_ctx) {
            return Err("The file links outside the context".to_string());
        }
    }
    Ok(full)
}

#[derive(Debug, Clone, Serialize)]
pub struct ContextFile {
    pub path: String,
    pub exists: bool,
    pub content: String,
}

#[tauri::command]
pub async fn builder_read_file(context_dir: String, path: String) -> Result<ContextFile, String> {
    let full = resolve_in_context(&context_dir, &path)?;
    match tokio::fs::metadata(&full).await {
        Err(_) => Ok(ContextFile { path, exists: false, content: String::new() }),
        Ok(m) if m.len() > MAX_EDIT_BYTES => Err(format!("{path} is larger than 1 MiB")),
        Ok(m) if !m.is_file() => Err(format!("{path} is not a file")),
        Ok(_) => {
            let bytes = tokio::fs::read(&full).await.map_err(|e| e.to_string())?;
            let content = String::from_utf8(bytes).map_err(|_| format!("{path} is not UTF-8 text"))?;
            Ok(ContextFile { path, exists: true, content })
        }
    }
}

static WRITE_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Write a text file in the context. With `original`, refuse when the file
/// changed on disk since it was read (or appeared, when `original` is "").
#[tauri::command]
pub async fn builder_write_file(
    context_dir: String,
    path: String,
    content: String,
    original: Option<String>,
) -> Result<(), String> {
    if content.len() as u64 > MAX_EDIT_BYTES {
        return Err("The file is larger than 1 MiB".to_string());
    }
    let full = resolve_in_context(&context_dir, &path)?;
    if let Some(orig) = original {
        let now = tokio::fs::read_to_string(&full).await.unwrap_or_default();
        if now != orig {
            return Err(format!("{path} changed on disk since it was opened — reload it first"));
        }
    }
    let seq = WRITE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let base = full.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = full.with_file_name(format!(".{base}.{}.{seq}.hsx2dock-tmp", std::process::id()));
    if let Err(e) = tokio::fs::write(&tmp, content.as_bytes()).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e.to_string());
    }
    if let Ok(m) = tokio::fs::metadata(&full).await {
        let _ = tokio::fs::set_permissions(&tmp, m.permissions()).await;
    }
    if let Err(e) = tokio::fs::rename(&tmp, &full).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e.to_string());
    }
    Ok(())
}

#[tauri::command]
pub fn builder_lint_dockerfile(content: String) -> Vec<crate::docker::dockerlint::LintIssue> {
    crate::docker::dockerlint::lint(&content)
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct SizedPath {
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ContextSize {
    /// Bytes that would be sent to the builder.
    pub total_bytes: u64,
    pub file_count: u64,
    /// Files and folders left out by `.dockerignore` (a skipped folder counts once).
    pub ignored_count: u64,
    pub has_dockerignore: bool,
    /// Largest included files, biggest first.
    pub largest: Vec<SizedPath>,
    /// Included bytes per top-level entry, biggest first.
    pub top_level: Vec<SizedPath>,
    /// The walk stopped at its file limit.
    pub truncated: bool,
}

const SIZE_WALK_LIMIT: u64 = 200_000;
const TOP_LARGEST_FILES: usize = 20;

pub(crate) fn context_size(dir: &Path, dockerfile: &str) -> Result<ContextSize, String> {
    use crate::docker::client::DockerIgnore;
    if !dir.is_dir() {
        return Err(format!("{} is not a directory", dir.display()));
    }
    let text = std::fs::read_to_string(dir.join(".dockerignore")).ok();
    let ignore = text.as_deref().map(DockerIgnore::parse).unwrap_or_default();
    let keep = [dockerfile.trim_start_matches("./").to_string(), ".dockerignore".to_string()];
    let mut out = ContextSize { has_dockerignore: text.is_some(), ..Default::default() };
    let mut largest: BinaryHeap<Reverse<(u64, String)>> = BinaryHeap::with_capacity(TOP_LARGEST_FILES + 1);
    let mut top: HashMap<String, u64> = HashMap::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&d) else { continue };
        for e in entries.flatten() {
            if out.file_count + out.ignored_count >= SIZE_WALK_LIMIT {
                out.truncated = true;
                break;
            }
            let path = e.path();
            let rel = path.strip_prefix(dir).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let excluded = ignore.excludes(&rel) && !keep.contains(&rel);
            if ft.is_dir() {
                let prefix = format!("{rel}/");
                if excluded && !keep.iter().any(|k| k.starts_with(&prefix)) && !ignore.may_reinclude_under(&rel) {
                    out.ignored_count += 1;
                    continue;
                }
                stack.push(path);
            } else if ft.is_file() {
                if excluded {
                    out.ignored_count += 1;
                    continue;
                }
                let size = e.metadata().map(|m| m.len()).unwrap_or(0);
                out.total_bytes += size;
                out.file_count += 1;
                let head = rel.split('/').next().unwrap_or(&rel).to_string();
                *top.entry(head).or_default() += size;
                if largest.len() < TOP_LARGEST_FILES {
                    largest.push(Reverse((size, rel)));
                } else if largest.peek().is_some_and(|top| size > (top.0).0) {
                    largest.pop();
                    largest.push(Reverse((size, rel)));
                }
            }
        }
    }
    let mut largest_vec: Vec<SizedPath> = largest
        .into_iter()
        .map(|Reverse((size, path))| SizedPath { path, size })
        .collect();
    largest_vec.sort_by(|a, b| b.size.cmp(&a.size).then(a.path.cmp(&b.path)));
    out.largest = largest_vec;
    let mut top: Vec<SizedPath> = top.into_iter().map(|(path, size)| SizedPath { path, size }).collect();
    top.sort_by(|a, b| b.size.cmp(&a.size).then(a.path.cmp(&b.path)));
    top.truncate(15);
    out.top_level = top;
    Ok(out)
}

/// What a build of this context would upload. Runs only when asked.
#[tauri::command]
pub async fn builder_context_size(context_dir: String, dockerfile: String) -> Result<ContextSize, String> {
    if buildx::is_remote_context(&context_dir) {
        return Err("Remote contexts are fetched by BuildKit; there is nothing local to measure".to_string());
    }
    let dir = PathBuf::from(context_dir.trim());
    let df = if dockerfile.trim().is_empty() { "Dockerfile".to_string() } else { dockerfile };
    tokio::task::spawn_blocking(move || context_size(&dir, &df)).await.map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Watch mode
// ---------------------------------------------------------------------------

/// Directories watched per project at most (inotify watches are a shared,
/// limited resource).
const WATCH_DIR_LIMIT: usize = 4000;

struct WatchHandle {
    /// Context + Dockerfile + debounce: a change restarts the watcher.
    fingerprint: String,
    /// Dropped to stop the task (which owns the watcher).
    _stop: tokio::sync::oneshot::Sender<()>,
    info: Arc<Mutex<WatchInfo>>,
}

static WATCHES: LazyLock<Mutex<HashMap<String, WatchHandle>>> = LazyLock::new(Default::default);
/// Projects that changed while a build of theirs was running.
static REBUILD_PENDING: LazyLock<Mutex<std::collections::HashSet<String>>> = LazyLock::new(Default::default);

fn watch_infos() -> Vec<WatchInfo> {
    let g = WATCHES.lock().unwrap_or_else(|e| e.into_inner());
    let mut v: Vec<WatchInfo> = g.values().map(|h| h.info.lock().unwrap_or_else(|e| e.into_inner()).clone()).collect();
    v.sort_by(|a, b| a.project_id.cmp(&b.project_id));
    v
}

/// Directories of a subtree to watch, skipping ignored ones and `.git`, while
/// always preserving parent directories of `dockerfile_rel`.
fn collect_watch_dirs(
    root: &Path,
    ctx: &Path,
    dockerfile_rel: &str,
    ignore: &crate::docker::client::DockerIgnore,
    limit: usize,
) -> (Vec<PathBuf>, bool) {
    if limit == 0 {
        return (Vec::new(), true);
    }
    let mut out = vec![root.to_path_buf()];
    let mut stack = vec![root.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&d) else { continue };
        for e in entries.flatten() {
            if !e.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            let p = e.path();
            let rel = p.strip_prefix(ctx).unwrap_or(&p).to_string_lossy().replace('\\', "/");
            let is_df_parent = !dockerfile_rel.is_empty() && dockerfile_rel.starts_with(&format!("{rel}/"));
            if rel == ".git"
                || rel.starts_with(".git/")
                || (!is_df_parent && ignore.excludes(&rel) && !ignore.may_reinclude_under(&rel))
            {
                continue;
            }
            if out.len() >= limit {
                return (out, true);
            }
            out.push(p.clone());
            stack.push(p);
        }
    }
    (out, false)
}

/// Directories of a context to watch, skipping ignored ones and `.git`, while
/// keeping parent directories of the project's Dockerfile.
fn watch_dirs(ctx: &Path, dockerfile: &str, ignore: &crate::docker::client::DockerIgnore) -> (Vec<PathBuf>, bool) {
    let df_rel = dockerfile.trim().trim_start_matches("./").replace('\\', "/");
    collect_watch_dirs(ctx, ctx, &df_rel, ignore, WATCH_DIR_LIMIT)
}

/// Start, restart or stop context watchers to match the saved projects.
pub(crate) fn sync_watches(app: Option<&AppHandle>, state: &Arc<AppState>) {
    let wanted: Vec<BuildProject> = lock()
        .projects
        .iter()
        .filter(|p| p.watch && !p.is_remote() && !p.context_dir.is_empty())
        .cloned()
        .collect();
    let mut g = WATCHES.lock().unwrap_or_else(|e| e.into_inner());
    g.retain(|id, _| wanted.iter().any(|p| &p.id == id));
    for p in wanted {
        let fp = format!("{}\n{}\n{}\n{}", p.context_dir, p.dockerfile, p.watch_debounce_ms, p.output_dest);
        if g.get(&p.id).is_some_and(|h| h.fingerprint == fp) {
            continue;
        }
        let info = Arc::new(Mutex::new(WatchInfo {
            project_id: p.id.clone(),
            dirs: 0,
            partial: false,
            error: None,
            last_change: None,
        }));
        let (tx, rx) = tokio::sync::oneshot::channel();
        let sink = Sink::new(app);
        let state = state.clone();
        let task_info = info.clone();
        let project = p.clone();
        crate::runtime::spawn(async move { watch_task(sink, state, project, task_info, rx).await });
        g.insert(p.id.clone(), WatchHandle { fingerprint: fp, _stop: tx, info });
    }
}

async fn watch_task(
    sink: Sink,
    state: Arc<AppState>,
    project: BuildProject,
    info: Arc<Mutex<WatchInfo>>,
    mut stop: tokio::sync::oneshot::Receiver<()>,
) {
    use notify::{EventKind, RecursiveMode, Watcher};
    let ctx = PathBuf::from(&project.context_dir);
    let df_rel = project.dockerfile.trim().trim_start_matches("./").replace('\\', "/");
    let set_err = |e: String| {
        tracing::warn!("builder watch {}: {e}", project.name);
        info.lock().unwrap_or_else(|e| e.into_inner()).error = Some(e);
    };
    let ignore_text = tokio::fs::read_to_string(ctx.join(".dockerignore")).await.ok();
    let mut ignore = Arc::new(ignore_text.as_deref().map(crate::docker::client::DockerIgnore::parse).unwrap_or_default());
    let (ev_tx, mut ev_rx) = tokio::sync::mpsc::unbounded_channel::<notify::Event>();
    let mut watcher = match notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(ev) = res {
            let _ = ev_tx.send(ev);
        }
    }) {
        Ok(w) => w,
        Err(e) => return set_err(format!("could not start a watcher: {e}")),
    };
    let (dirs, mut partial) = {
        let (c, d, i) = (ctx.clone(), df_rel.clone(), ignore.clone());
        tokio::task::spawn_blocking(move || watch_dirs(&c, &d, &i)).await.unwrap_or_default()
    };
    let mut watched: HashSet<PathBuf> = HashSet::new();
    for d in dirs {
        if watcher.watch(&d, RecursiveMode::NonRecursive).is_ok() {
            watched.insert(d);
        }
    }
    if watched.is_empty() {
        return set_err(format!("cannot watch {}", ctx.display()));
    }
    {
        let mut i = info.lock().unwrap_or_else(|e| e.into_inner());
        i.dirs = watched.len();
        i.partial = partial;
    }
    let debounce = Duration::from_millis(project.watch_debounce_ms.clamp(300, 60_000));
    let output_dest = PathBuf::from(&project.output_dest);
    let keep = [df_rel.clone(), ".dockerignore".to_string()];
    let mut due: Option<tokio::time::Instant> = None;
    loop {
        let sleep_until = due.unwrap_or_else(|| tokio::time::Instant::now() + Duration::from_secs(3600));
        tokio::select! {
            _ = &mut stop => break,
            ev = ev_rx.recv() => {
                let Some(ev) = ev else { break };
                if matches!(ev.kind, EventKind::Access(_) | EventKind::Modify(notify::event::ModifyKind::Metadata(_))) {
                    continue;
                }
                let dockerignore_touched = ev.paths.iter().any(|path| {
                    path.strip_prefix(&ctx)
                        .ok()
                        .is_some_and(|r| r.to_string_lossy().replace('\\', "/") == ".dockerignore")
                });
                if dockerignore_touched {
                    let next_text = tokio::fs::read_to_string(ctx.join(".dockerignore")).await.ok();
                    ignore = Arc::new(next_text.as_deref().map(crate::docker::client::DockerIgnore::parse).unwrap_or_default());
                    let (desired_vec, next_partial) = {
                        let (c, d, i) = (ctx.clone(), df_rel.clone(), ignore.clone());
                        tokio::task::spawn_blocking(move || watch_dirs(&c, &d, &i)).await.unwrap_or_default()
                    };
                    partial = next_partial;
                    let desired: HashSet<PathBuf> = desired_vec.into_iter().collect();
                    let stale: Vec<PathBuf> = watched.iter().filter(|w| !desired.contains(*w)).cloned().collect();
                    for d in stale {
                        let _ = watcher.unwatch(&d);
                        watched.remove(&d);
                    }
                    for d in desired {
                        if watched.len() >= WATCH_DIR_LIMIT {
                            break;
                        }
                        if !watched.contains(&d) && watcher.watch(&d, RecursiveMode::NonRecursive).is_ok() {
                            watched.insert(d);
                        }
                    }
                    let mut i = info.lock().unwrap_or_else(|e| e.into_inner());
                    i.dirs = watched.len();
                    i.partial = partial;
                }

                let mut relevant = false;
                for path in &ev.paths {
                    if *path == output_dest {
                        continue;
                    }
                    if matches!(ev.kind, EventKind::Remove(_)) || (watched.contains(path) && !path.is_dir()) {
                        let gone: Vec<PathBuf> = watched
                            .iter()
                            .filter(|w| *w == path || (w.starts_with(path) && !w.is_dir()))
                            .cloned()
                            .collect();
                        for g in gone {
                            let _ = watcher.unwatch(&g);
                            watched.remove(&g);
                        }
                        info.lock().unwrap_or_else(|e| e.into_inner()).dirs = watched.len();
                    }
                    let rel = path.strip_prefix(&ctx).unwrap_or(path).to_string_lossy().replace('\\', "/");
                    if rel == ".git" || rel.starts_with(".git/") || rel.ends_with(".hsx2dock-tmp") {
                        continue;
                    }
                    if ignore.excludes(&rel) && !keep.contains(&rel) {
                        continue;
                    }
                    relevant = true;
                    if matches!(
                        ev.kind,
                        EventKind::Create(_) | EventKind::Modify(notify::event::ModifyKind::Name(_))
                    ) && path.is_dir()
                        && watched.len() < WATCH_DIR_LIMIT
                    {
                        let (sub_dirs, hit_limit) = {
                            let (p, c, d, i) = (path.clone(), ctx.clone(), df_rel.clone(), ignore.clone());
                            let rem = WATCH_DIR_LIMIT.saturating_sub(watched.len());
                            tokio::task::spawn_blocking(move || collect_watch_dirs(&p, &c, &d, &i, rem))
                                .await
                                .unwrap_or_default()
                        };
                        if hit_limit {
                            partial = true;
                        }
                        for sd in sub_dirs {
                            if watched.len() >= WATCH_DIR_LIMIT {
                                partial = true;
                                break;
                            }
                            if !watched.contains(&sd) && watcher.watch(&sd, RecursiveMode::NonRecursive).is_ok() {
                                watched.insert(sd);
                            }
                        }
                        let mut i = info.lock().unwrap_or_else(|e| e.into_inner());
                        i.dirs = watched.len();
                        i.partial = partial;
                    }
                }
                if relevant {
                    due = Some(tokio::time::Instant::now() + debounce);
                }
            }
            _ = tokio::time::sleep_until(sleep_until), if due.is_some() => {
                due = None;
                info.lock().unwrap_or_else(|e| e.into_inner()).last_change = Some(now_ms());
                watch_trigger(&sink, &state, &project.id).await;
            }
        }
    }
}

/// Rebuild after a change, or remember to once the current build ends.
async fn watch_trigger(sink: &Sink, state: &Arc<AppState>, project_id: &str) {
    let busy = lock().active.values().any(|a| a.run.project_id == project_id);
    if busy {
        REBUILD_PENDING.lock().unwrap_or_else(|e| e.into_inner()).insert(project_id.to_string());
        return;
    }
    if let Err(e) = start_core(sink.0.as_ref(), state, project_id, None, None, "watch").await {
        tracing::warn!("builder watch rebuild failed to start: {e}");
    }
}

/// Stop every watcher (app exit).
pub fn stop_watches() {
    WATCHES.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

/// Remove per-run config dirs (which hold registry logins), `.tmp` files,
/// orphan `runs/` entries, and orphan/stale `scans/` entries left behind by
/// crashes. Called once at startup.
pub fn sweep_tmp() {
    let known_run_ids: HashSet<String> = {
        let g = lock();
        g.history
            .iter()
            .map(|r| r.id.clone())
            .chain(g.active.keys().cloned())
            .collect()
    };
    sweep_tmp_in(&root(), &known_run_ids);
}

fn sweep_tmp_in(base: &Path, known_run_ids: &HashSet<String>) {
    const SCAN_MAX_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

    // 1. Per-run DOCKER_CONFIG dirs under `tmp/`.
    let tmp_dir = base.join("tmp");
    if let Ok(entries) = std::fs::read_dir(&tmp_dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                let _ = std::fs::remove_file(p.join("buildx"));
                let _ = std::fs::remove_dir_all(&p);
            } else {
                let _ = std::fs::remove_file(&p);
            }
        }
    }

    // 2. Leftover atomic write `.tmp` files in `builder/`.
    if let Ok(entries) = std::fs::read_dir(base) {
        for e in entries.flatten() {
            let name = e.file_name();
            if name.to_string_lossy().ends_with(".tmp") && e.file_type().is_ok_and(|t| t.is_file()) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }

    // 3. Orphan build run directories / `.tmp` / unreferenced `<id>.json` under `runs/`.
    let runs_dir = base.join("runs");
    if let Ok(entries) = std::fs::read_dir(&runs_dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(&p);
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            if name.ends_with(".tmp") {
                let _ = std::fs::remove_file(&p);
                continue;
            }
            if let Some(stem) = name.strip_suffix(".json") {
                if !known_run_ids.contains(stem) {
                    let _ = std::fs::remove_file(&p);
                }
            } else {
                let _ = std::fs::remove_file(&p);
            }
        }
    }

    // 4. Orphan scan directories / `.tmp` / expired scan reports under `scans/`.
    let scans_dir = base.join("scans");
    if let Ok(entries) = std::fs::read_dir(&scans_dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(&p);
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            if name.ends_with(".tmp") || !name.ends_with(".json") {
                let _ = std::fs::remove_file(&p);
                continue;
            }
            let stale = e
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|m| m.elapsed().ok())
                .is_some_and(|age| age > SCAN_MAX_AGE);
            if stale {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(id: &str, project: &str) -> BuildRun {
        BuildRun {
            id: id.into(),
            project_id: project.into(),
            project_name: project.into(),
            status: RunStatus::Succeeded,
            engine: "buildkit".into(),
            tags: vec![],
            command: String::new(),
            queued_at: 0,
            started_at: None,
            finished_at: None,
            duration_ms: None,
            image_id: None,
            image_size: None,
            error: None,
            total_steps: 0,
            cached_steps: 0,
            no_cache: false,
            pull: false,
            kind: "build".into(),
            output: "load".into(),
            trigger: "manual".into(),
            post: Vec::new(),
        }
    }

    #[test]
    fn history_is_capped_per_project_and_overall() {
        let mut h: Vec<BuildRun> = (0..40).map(|i| run(&format!("a{i}"), "a")).collect();
        h.extend((0..5).map(|i| run(&format!("b{i}"), "b")));
        let dropped = prune_history(&mut h);
        assert_eq!(h.iter().filter(|r| r.project_id == "a").count(), MAX_RUNS_PER_PROJECT);
        assert_eq!(h.iter().filter(|r| r.project_id == "b").count(), 5);
        assert_eq!(dropped.len(), 40 - MAX_RUNS_PER_PROJECT);
        // Newest (front) entries survive.
        assert_eq!(h[0].id, "a0");
    }

    #[test]
    fn ids_cannot_escape_the_runs_dir() {
        assert!(safe_id("../etc").is_err());
        assert!(safe_id("").is_err());
        assert!(safe_id("6f1c-ab").is_ok());
    }

    #[test]
    fn state_files_round_trip() {
        let dir = std::env::temp_dir().join(format!("hsx2dock-builder-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = StateFile {
            max_parallel: 3,
            projects: vec![BuildProject { id: "p1".into(), name: "App".into(), ..Default::default() }],
        };
        write_json(&dir.join("state.json"), &file).unwrap();
        write_json(&dir.join("runs.json"), &vec![run("r1", "p1")]).unwrap();
        let mut g = Inner::default();
        load_into(&mut g, &dir);
        assert_eq!(g.max_parallel, 3);
        assert_eq!(g.projects[0].name, "App");
        assert_eq!(g.history[0].id, "r1");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_state_uses_defaults() {
        let mut g = Inner::default();
        load_into(&mut g, Path::new("/nonexistent/hsx2dock-builder"));
        assert_eq!(g.max_parallel, DEFAULT_PARALLEL);
        assert!(g.projects.is_empty());
    }

    #[test]
    fn context_size_returns_top_largest_descending() {
        let dir = std::env::temp_dir().join(format!("hsx2dock-ctx-size-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        for i in 0..30usize {
            let data = vec![b'a'; (i + 1) * 10];
            std::fs::write(dir.join(format!("sub/f{i:02}.bin")), data).unwrap();
        }
        let res = context_size(&dir, "Dockerfile").unwrap();
        assert_eq!(res.file_count, 30);
        assert_eq!(res.largest.len(), TOP_LARGEST_FILES);
        assert_eq!(res.largest[0].size, 300);
        assert_eq!(res.largest[TOP_LARGEST_FILES - 1].size, 110);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sweep_tmp_cleans_orphans_and_preserves_known_runs() {
        let dir = std::env::temp_dir().join(format!("hsx2dock-sweep-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("tmp/run-1")).unwrap();
        std::fs::create_dir_all(dir.join("runs/orphan-dir")).unwrap();
        std::fs::create_dir_all(dir.join("scans/orphan-scan-dir")).unwrap();
        std::fs::write(dir.join(".state.json.1.0.tmp"), b"{}").unwrap();
        std::fs::write(dir.join("runs/known.json"), b"{}").unwrap();
        std::fs::write(dir.join("runs/orphan.json"), b"{}").unwrap();
        std::fs::write(dir.join("runs/.known.json.1.0.tmp"), b"{}").unwrap();
        std::fs::write(dir.join("scans/keep.json"), b"{}").unwrap();
        std::fs::write(dir.join("scans/partial.tmp"), b"{}").unwrap();

        let known = HashSet::from(["known".to_string()]);
        sweep_tmp_in(&dir, &known);

        assert!(!dir.join("tmp/run-1").exists());
        assert!(!dir.join(".state.json.1.0.tmp").exists());
        assert!(!dir.join("runs/orphan-dir").exists());
        assert!(!dir.join("runs/orphan.json").exists());
        assert!(!dir.join("runs/.known.json.1.0.tmp").exists());
        assert!(dir.join("runs/known.json").exists());
        assert!(!dir.join("scans/orphan-scan-dir").exists());
        assert!(!dir.join("scans/partial.tmp").exists());
        assert!(dir.join("scans/keep.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
