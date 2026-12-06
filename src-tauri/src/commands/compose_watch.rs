//! Live side of Compose: the Docker event stream for compose containers
//! (pushes `compose-event` to the UI instead of it polling, and raises desktop
//! alerts for unhealthy / crashed / restart-looping services), and the
//! `docker compose watch` sessions the app starts and stops.

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::compose::{err, file_target, progress_sink};
use crate::state::AppState;

const PROJECT_LABEL: &str = "com.docker.compose.project";
const SERVICE_LABEL: &str = "com.docker.compose.service";

/// One container event of a compose project, as the UI receives it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ComposeEvent {
    pub project: String,
    pub service: String,
    pub container: String,
    /// `start`, `die`, `health_status: unhealthy`, `destroy`, …
    pub action: String,
    pub exit_code: Option<i64>,
    pub time: i64,
}

/// A problem worth a desktop notification.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ComposeAlert {
    pub project: String,
    pub service: String,
    pub container: String,
    /// `unhealthy`, `crashed` or `restart-loop`.
    pub kind: String,
    pub message: String,
    pub time: i64,
}

/// Crashes inside this window count toward a restart loop.
const LOOP_WINDOW: Duration = Duration::from_secs(5 * 60);
const LOOP_CRASHES: usize = 3;
/// The same alert for the same container is not repeated within this.
const ALERT_COOLDOWN: Duration = Duration::from_secs(10 * 60);
/// A `die` this soon after `kill`/`stop` was asked for, not a crash.
const STOP_GRACE: Duration = Duration::from_secs(120);
/// Grace period between SIGTERM and SIGKILL when stopping `compose watch`.
const WATCH_STOP_GRACE: Duration = Duration::from_secs(2);

/// Turns the event stream into alerts. Pure (time is passed in) so the
/// rules are testable without a daemon.
#[derive(Default)]
pub struct AlertRules {
    stopping: HashMap<String, Instant>,
    crashes: HashMap<String, Vec<Instant>>,
    last_alert: HashMap<(String, String), Instant>,
}

impl AlertRules {
    /// Drops per-container state that can no longer change an answer. Without
    /// this, a container that was stopped (but never destroyed) kept its
    /// `stopping` entry for the life of the app, and every crashed container
    /// kept an empty-ish crash list forever.
    fn prune(&mut self, now: Instant) {
        self.stopping.retain(|_, t| now.saturating_duration_since(*t) < STOP_GRACE);
        self.crashes.retain(|_, list| {
            list.retain(|t| now.saturating_duration_since(*t) < LOOP_WINDOW);
            !list.is_empty()
        });
        self.last_alert.retain(|_, t| now.saturating_duration_since(*t) < ALERT_COOLDOWN);
    }

    pub fn observe(&mut self, ev: &ComposeEvent, now: Instant) -> Option<ComposeAlert> {
        self.prune(now);
        let id = ev.container.clone();
        let alert = match ev.action.as_str() {
            "kill" | "stop" => {
                self.stopping.insert(id.clone(), now);
                None
            }
            "destroy" => {
                self.stopping.remove(&id);
                self.crashes.remove(&id);
                self.last_alert.retain(|(cid, _), _| cid != &id);
                None
            }
            "health_status: unhealthy" => Some(("unhealthy", format!("{} is unhealthy", ev.service))),
            "die" => {
                let code = ev.exit_code.unwrap_or(0);
                let asked = self
                    .stopping
                    .get(&id)
                    .is_some_and(|t| now.saturating_duration_since(*t) < STOP_GRACE);
                if code == 0 || asked {
                    None
                } else {
                    let list = self.crashes.entry(id.clone()).or_default();
                    list.retain(|t| now.saturating_duration_since(*t) < LOOP_WINDOW);
                    list.push(now);
                    if list.len() >= LOOP_CRASHES {
                        Some((
                            "restart-loop",
                            format!("{} crashed {} times in 5 minutes (exit {code})", ev.service, list.len()),
                        ))
                    } else {
                        Some(("crashed", format!("{} exited with code {code}", ev.service)))
                    }
                }
            }
            _ => None,
        }?;
        let key = (id, alert.0.to_string());
        if self.last_alert.get(&key).is_some_and(|t| now.saturating_duration_since(*t) < ALERT_COOLDOWN) {
            return None;
        }
        self.last_alert.insert(key, now);
        Some(ComposeAlert {
            project: ev.project.clone(),
            service: ev.service.clone(),
            container: ev.container.clone(),
            kind: alert.0.into(),
            message: alert.1,
            time: ev.time,
        })
    }
}

/// Recent alerts, newest last, for the UI's alert list.
static RECENT_ALERTS: LazyLock<Mutex<Vec<ComposeAlert>>> = LazyLock::new(Default::default);
const MAX_RECENT_ALERTS: usize = 100;

#[tauri::command]
pub fn compose_recent_alerts() -> Vec<ComposeAlert> {
    RECENT_ALERTS.lock().map(|a| a.clone()).unwrap_or_default()
}

#[tauri::command]
pub fn compose_clear_alerts(project: Option<String>) {
    if let Ok(mut a) = RECENT_ALERTS.lock() {
        match project {
            Some(p) => a.retain(|x| x.project != p),
            None => a.clear(),
        }
    }
}

fn to_event(m: &bollard::models::EventMessage) -> Option<ComposeEvent> {
    let actor = m.actor.as_ref()?;
    let attrs = actor.attributes.as_ref()?;
    let project = attrs.get(PROJECT_LABEL)?.clone();
    Some(ComposeEvent {
        project,
        service: attrs.get(SERVICE_LABEL).cloned().unwrap_or_default(),
        container: actor.id.clone().unwrap_or_default(),
        action: m.action.clone().unwrap_or_default(),
        exit_code: attrs.get("exitCode").and_then(|c| c.parse().ok()),
        time: m.time.unwrap_or(0),
    })
}

/// Actions the UI refreshes on; exec_* and the like are noise.
fn interesting(action: &str) -> bool {
    matches!(
        action,
        "create" | "start" | "restart" | "stop" | "kill" | "die" | "destroy" | "pause" | "unpause" | "oom"
    ) || action.starts_with("health_status")
}

async fn alerts_enabled(app: &AppHandle, project: &str) -> bool {
    match app.try_state::<Arc<AppState>>() {
        Some(s) => {
            let cfg = s.config.read().await;
            let p = &cfg.notifications.compose_alerts;
            p.enabled && !p.muted_projects.iter().any(|m| m == project)
        }
        None => true,
    }
}

fn notify(app: &AppHandle, a: &ComposeAlert) {
    use tauri_plugin_notification::NotificationExt;
    let title = match a.kind.as_str() {
        "unhealthy" => format!("Compose {}: service unhealthy", a.project),
        "restart-loop" => format!("Compose {}: restart loop", a.project),
        _ => format!("Compose {}: service crashed", a.project),
    };
    if let Err(e) = app.notification().builder().title(title).body(a.message.clone()).show() {
        tracing::warn!("desktop notification failed: {e}");
    }
}

/// Follows the daemon's container events for compose projects for as long
/// as the app runs, reconnecting when the engine restarts or the endpoint
/// changes.
pub fn spawn_compose_event_watch(app: AppHandle) {
    crate::runtime::spawn(async move {
        let mut rules = AlertRules::default();
        let mut last_gen: Option<u64> = None;
        loop {
            let Some(state) = app.try_state::<Arc<AppState>>().map(|s| s.inner().clone()) else {
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            };
            let cur_gen = state.current_client_gen();
            if last_gen.is_some_and(|g| g != cur_gen) {
                rules = AlertRules::default();
                compose_clear_alerts(None);
            }
            last_gen = Some(cur_gen);

            if !state.remote_endpoint_active().await
                && state.daemon_state() != crate::docker::models::DaemonState::Running
            {
                rules.prune(Instant::now());
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                    _ = state.endpoint_changed.notified() => {
                        rules = AlertRules::default();
                        compose_clear_alerts(None);
                    }
                }
                continue;
            }

            let client = tokio::select! {
                res = state.get_client() => match res {
                    Ok(c) => c,
                    Err(_) => {
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                            _ = state.endpoint_changed.notified() => {
                                rules = AlertRules::default();
                                compose_clear_alerts(None);
                            }
                        }
                        continue;
                    }
                },
                _ = state.endpoint_changed.notified() => {
                    rules = AlertRules::default();
                    compose_clear_alerts(None);
                    continue;
                }
            };
            let mut filters = HashMap::new();
            filters.insert("type".to_string(), vec!["container".to_string()]);
            filters.insert("label".to_string(), vec![PROJECT_LABEL.to_string()]);
            let opts = bollard::query_parameters::EventsOptionsBuilder::default().filters(&filters).build();
            let mut stream = client.docker().events(Some(opts));
            let mut switched = false;
            loop {
                tokio::select! {
                    item = stream.next() => {
                        let Some(Ok(msg)) = item else { break };
                        let Some(ev) = to_event(&msg) else { continue };
                        if !interesting(&ev.action) {
                            continue;
                        }
                        let _ = app.emit("compose-event", &ev);
                        if let Some(alert) = rules.observe(&ev, Instant::now()) {
                            if let Ok(mut list) = RECENT_ALERTS.lock() {
                                list.push(alert.clone());
                                let extra = list.len().saturating_sub(MAX_RECENT_ALERTS);
                                list.drain(..extra);
                            }
                            let _ = app.emit("compose-alert", &alert);
                            if alerts_enabled(&app, &alert.project).await {
                                notify(&app, &alert);
                            }
                        }
                    }
                    _ = state.endpoint_changed.notified() => {
                        switched = true;
                        break;
                    }
                }
            }
            if switched || state.current_client_gen() != cur_gen {
                rules = AlertRules::default();
                compose_clear_alerts(None);
                continue;
            }
            // The stream ended: engine stopped or restarted. Try again soon,
            // or reconnect immediately if the active endpoint changes.
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(3)) => {}
                _ = state.endpoint_changed.notified() => {
                    rules = AlertRules::default();
                    compose_clear_alerts(None);
                }
            }
        }
    });
}

// ---------------------------------------------------------------------------
// `docker compose watch` sessions
// ---------------------------------------------------------------------------

struct WatchSession {
    child: Child,
    op_id: String,
    raw_file: PathBuf,
}

static WATCHES: LazyLock<Mutex<HashMap<PathBuf, WatchSession>>> = LazyLock::new(Default::default);

fn key(file: &Path) -> PathBuf {
    file.canonicalize().unwrap_or_else(|_| {
        if let (Some(parent), Some(name)) = (file.parent(), file.file_name()) {
            if let Ok(canon_parent) = parent.canonicalize() {
                return canon_parent.join(name);
            }
        }
        file.to_path_buf()
    })
}

fn expand_home_path(raw: &str) -> PathBuf {
    let t = raw.trim();
    if let Some(rest) = t.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(t)
}

fn find_watch_key(w: &HashMap<PathBuf, WatchSession>, raw: &Path) -> Option<PathBuf> {
    let k = key(raw);
    if w.contains_key(&k) {
        return Some(k);
    }
    if w.contains_key(raw) {
        return Some(raw.to_path_buf());
    }
    w.iter()
        .find(|(_, s)| s.raw_file == raw)
        .map(|(k, _)| k.clone())
}

#[cfg(unix)]
fn signal_process_group(pid: u32, sig: i32) {
    unsafe {
        libc::kill(-(pid as i32), sig);
    }
}

#[cfg(unix)]
const WATCH_SIGTERM: i32 = libc::SIGTERM;
#[cfg(unix)]
const WATCH_SIGKILL: i32 = libc::SIGKILL;

#[cfg(not(unix))]
const WATCH_SIGTERM: i32 = 15;
#[cfg(not(unix))]
const WATCH_SIGKILL: i32 = 9;

#[cfg(not(unix))]
fn signal_process_group(_pid: u32, _sig: i32) {}

/// A watch session for this compose file is running.
pub fn is_watching(file: &Path) -> bool {
    let mut w = WATCHES.lock().unwrap_or_else(|e| e.into_inner());
    // An exited session is left in place for its reaper thread. Removing it
    // here made the reaper find nothing and return without emitting
    // `compose-watch-ended`, so the UI kept showing a dead watch.
    find_watch_key(&w, file)
        .and_then(|k| w.get_mut(&k))
        .is_some_and(|s| matches!(s.child.try_wait(), Ok(None)))
}

#[derive(Clone, Serialize)]
struct WatchEnded {
    file: String,
    op_id: String,
    code: Option<i32>,
}

/// Starts `docker compose watch` for the project (builds/starts it first, then
/// syncs or rebuilds on file changes). Its output streams as
/// `compose-progress` under `op_id`; `compose-watch-ended` fires when it stops.
#[tauri::command]
pub async fn compose_watch_start(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    file_path: String,
    op_id: String,
) -> Result<(), String> {
    let docker_host = state.active_docker_host().await?;
    let mut target = file_target(&file_path, None, Vec::new())?;
    target.docker_host = Some(docker_host.clone());
    let file = target.file.clone().ok_or("no compose file")?;
    if is_watching(&file) {
        return Err("watch is already running for this project".into());
    }
    let mut args = target.global_args().map_err(err)?;
    args.push("watch".into());
    let paths = crate::docker::engine::EnginePaths::new();
    let mut cmd = crate::docker::engine::docker_command_resolved(&paths);
    cmd.env("DOCKER_HOST", &docker_host);
    cmd.args(&args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    let mut child = cmd.spawn().map_err(|e| format!("cannot start compose watch: {e}"))?;
    // `LineSink` is Send but not Sync: the two pipe readers share it behind a lock.
    let sink = Arc::new(Mutex::new(progress_sink(&app, Some(op_id.clone()))));
    for pipe in [
        child.stdout.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>),
        child.stderr.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>),
    ]
    .into_iter()
    .flatten()
    {
        let sink = sink.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                if let Some(s) = sink.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                    s(&line);
                }
            }
        });
    }
    let k = key(&file);
    WATCHES.lock().unwrap_or_else(|e| e.into_inner()).insert(
        k.clone(),
        WatchSession { child, op_id: op_id.clone(), raw_file: file.clone() },
    );
    // Reaper: reports the end however it came (stop, crash, `develop` missing).
    let file_s = file.display().to_string();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(200));
        let mut w = WATCHES.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = w.get_mut(&k) else { return };
        if s.op_id != op_id {
            return;
        }
        match s.child.try_wait() {
            Ok(None) => continue,
            res => {
                let code = res.ok().flatten().and_then(|st| st.code());
                w.remove(&k);
                drop(w);
                let _ = app.emit("compose-watch-ended", WatchEnded { file: file_s.clone(), op_id: op_id.clone(), code });
                return;
            }
        }
    });
    Ok(())
}

/// Stops any active watch session matching `file_path`, even if the file
/// was deleted or moved since `compose_watch_start` ran.
pub(crate) async fn stop_watch_for_path(file_path: &str) {
    let raw = expand_home_path(file_path);
    let resolved = crate::docker::compose::resolve_compose_file(file_path).ok();
    let target = {
        let mut w = WATCHES.lock().unwrap_or_else(|e| e.into_inner());
        let found_key = resolved
            .as_deref()
            .and_then(|r| find_watch_key(&w, r))
            .or_else(|| find_watch_key(&w, &raw));
        if let Some(k) = found_key {
            if let Some(s) = w.get_mut(&k) {
                let pid = s.child.id();
                let op_id = s.op_id.clone();
                if matches!(s.child.try_wait(), Ok(None)) {
                    signal_process_group(pid, WATCH_SIGTERM);
                    #[cfg(not(unix))]
                    let _ = s.child.kill();
                    Some((k, pid, op_id))
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        }
    };
    let Some((k, pid, op_id)) = target else {
        return;
    };
    let deadline = Instant::now() + WATCH_STOP_GRACE;
    loop {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let still_running = {
            let mut w = WATCHES.lock().unwrap_or_else(|e| e.into_inner());
            match w.get_mut(&k) {
                Some(s) if s.op_id == op_id => matches!(s.child.try_wait(), Ok(None)),
                _ => false,
            }
        };
        if !still_running {
            return;
        }
        if Instant::now() >= deadline {
            let mut w = WATCHES.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(s) = w.get_mut(&k) {
                if s.op_id == op_id && matches!(s.child.try_wait(), Ok(None)) {
                    signal_process_group(pid, WATCH_SIGKILL);
                    let _ = s.child.kill();
                }
            }
            return;
        }
    }
}

/// Stops the project's watch session (the project itself keeps running).
#[tauri::command]
pub async fn compose_watch_stop(file_path: String) -> Result<(), String> {
    stop_watch_for_path(&file_path).await;
    Ok(())
}

/// Ends every watch session (app shutdown).
pub fn stop_all_watches() {
    let mut sessions: Vec<WatchSession> = {
        let mut w = WATCHES.lock().unwrap_or_else(|e| e.into_inner());
        w.drain().map(|(_, s)| s).collect()
    };
    if sessions.is_empty() {
        return;
    }
    for s in &sessions {
        signal_process_group(s.child.id(), WATCH_SIGTERM);
    }
    let deadline = Instant::now() + WATCH_STOP_GRACE;
    while Instant::now() < deadline {
        sessions.retain_mut(|s| matches!(s.child.try_wait(), Ok(None)));
        if sessions.is_empty() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    for mut s in sessions {
        signal_process_group(s.child.id(), WATCH_SIGKILL);
        let _ = s.child.kill();
        let _ = s.child.wait();
    }
}

/// Async version of [`stop_all_watches`] with SIGTERM grace before SIGKILL.
pub async fn stop_all_watches_async() {
    let mut sessions: Vec<WatchSession> = {
        let mut w = WATCHES.lock().unwrap_or_else(|e| e.into_inner());
        w.drain().map(|(_, s)| s).collect()
    };
    if sessions.is_empty() {
        return;
    }
    for s in &sessions {
        signal_process_group(s.child.id(), WATCH_SIGTERM);
    }
    let deadline = Instant::now() + WATCH_STOP_GRACE;
    while Instant::now() < deadline {
        sessions.retain_mut(|s| matches!(s.child.try_wait(), Ok(None)));
        if sessions.is_empty() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let _ = tokio::task::spawn_blocking(move || {
        for mut s in sessions {
            signal_process_group(s.child.id(), WATCH_SIGKILL);
            let _ = s.child.kill();
            let _ = s.child.wait();
        }
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(action: &str, code: Option<i64>) -> ComposeEvent {
        ComposeEvent {
            project: "shop".into(),
            service: "api".into(),
            container: "c1".into(),
            action: action.into(),
            exit_code: code,
            time: 0,
        }
    }

    #[test]
    fn a_requested_stop_is_not_a_crash() {
        let mut r = AlertRules::default();
        let t = Instant::now();
        assert!(r.observe(&ev("kill", None), t).is_none());
        assert!(r.observe(&ev("die", Some(137)), t + Duration::from_secs(2)).is_none());
        // Well after the stop, a non-zero exit is a crash again.
        let a = r.observe(&ev("die", Some(1)), t + STOP_GRACE + Duration::from_secs(1)).unwrap();
        assert_eq!(a.kind, "crashed");
    }

    #[test]
    fn clean_exit_is_quiet_and_unhealthy_alerts() {
        let mut r = AlertRules::default();
        let t = Instant::now();
        assert!(r.observe(&ev("die", Some(0)), t).is_none());
        assert_eq!(r.observe(&ev("health_status: unhealthy", None), t).unwrap().kind, "unhealthy");
        // Cooldown: the same alert does not repeat at once.
        assert!(r.observe(&ev("health_status: unhealthy", None), t + Duration::from_secs(5)).is_none());
        assert!(r.observe(&ev("health_status: unhealthy", None), t + ALERT_COOLDOWN + Duration::from_secs(1)).is_some());
    }

    #[test]
    fn three_crashes_make_a_restart_loop() {
        let mut r = AlertRules::default();
        let t = Instant::now();
        assert_eq!(r.observe(&ev("die", Some(2)), t).unwrap().kind, "crashed");
        // Second crash: "crashed" again but inside the cooldown, so quiet.
        assert!(r.observe(&ev("die", Some(2)), t + Duration::from_secs(10)).is_none());
        let a = r.observe(&ev("die", Some(2)), t + Duration::from_secs(20)).unwrap();
        assert_eq!(a.kind, "restart-loop");
        assert!(a.message.contains("3 times"));
    }

    #[test]
    fn state_for_gone_containers_is_pruned() {
        let mut r = AlertRules::default();
        let t = Instant::now();
        // A stop with no destroy, and one crash, for two different containers.
        r.observe(&ev("kill", None), t);
        let mut other = ev("die", Some(1));
        other.container = "c2".into();
        r.observe(&other, t);
        assert_eq!(r.stopping.len(), 1);
        assert_eq!(r.crashes.len(), 1);
        // A much later event from an unrelated container prunes both.
        let mut later = ev("start", None);
        later.container = "c3".into();
        let late = t + LOOP_WINDOW + Duration::from_secs(1);
        r.observe(&later, late);
        assert!(r.stopping.is_empty());
        assert!(r.crashes.is_empty());
        // Cooldown entries are pruned once ALERT_COOLDOWN passes, and immediately on destroy.
        let after_cooldown = t + ALERT_COOLDOWN + Duration::from_secs(1);
        r.observe(&later, after_cooldown);
        assert!(r.last_alert.is_empty());
        r.observe(&ev("health_status: unhealthy", None), after_cooldown);
        assert_eq!(r.last_alert.len(), 1);
        r.observe(&ev("destroy", None), after_cooldown);
        assert!(r.last_alert.is_empty());
    }

    #[test]
    fn noise_actions_are_ignored() {
        assert!(interesting("die"));
        assert!(interesting("health_status: healthy"));
        assert!(!interesting("exec_start: sh"));
        assert!(!interesting("attach"));
    }
}
