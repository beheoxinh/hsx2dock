//! Port-forward manager: background `kubectl port-forward` processes on the
//! host, restarted when they drop (pod restart, API blip), stopped with their
//! cluster or the app. Saved forwards can come back when the cluster starts.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::io::{AsyncBufReadExt, BufReader};

use super::k8s_tools::Tool;
use crate::state::AppState;

/// Host ports handed out automatically: below the ephemeral range pasta does
/// not forward, above the API server range.
const AUTO_PORT_FIRST: u16 = 20000;
const AUTO_PORT_LAST: u16 = 32767;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForwardSpec {
    pub cluster: String,
    pub namespace: String,
    /// `svc` or `pod`.
    pub kind: String,
    pub name: String,
    pub remote_port: u16,
    /// 0 = pick a free one.
    #[serde(default)]
    pub local_port: u16,
    /// Start again whenever the cluster starts.
    #[serde(default)]
    pub auto_start: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardInfo {
    pub id: String,
    #[serde(flatten)]
    pub spec: ForwardSpec,
    /// starting | active | reconnecting | stopped | error
    pub status: String,
    pub message: Option<String>,
    pub restarts: u32,
    pub url: String,
}

struct Entry {
    info: ForwardInfo,
    gen: u64,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    handle: Option<tokio::task::JoinHandle<()>>,
}

static NEXT_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
static SAVED_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
static SAVED_CACHE: std::sync::Mutex<Option<Vec<ForwardSpec>>> = std::sync::Mutex::new(None);

fn restore_generations() -> &'static std::sync::Mutex<HashMap<String, u64>> {
    static RG: std::sync::OnceLock<std::sync::Mutex<HashMap<String, u64>>> =
        std::sync::OnceLock::new();
    RG.get_or_init(Default::default)
}

fn bump_restore_gen(cluster: &str) -> u64 {
    let mut map = restore_generations().lock().unwrap_or_else(|e| e.into_inner());
    let next = map.get(cluster).copied().unwrap_or(0).wrapping_add(1);
    map.insert(cluster.to_string(), next);
    next
}

fn is_restore_gen(cluster: &str, gen: u64) -> bool {
    restore_generations()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(cluster)
        .copied()
        == Some(gen)
}

fn registry() -> &'static std::sync::Mutex<HashMap<String, Entry>> {
    static R: std::sync::OnceLock<std::sync::Mutex<HashMap<String, Entry>>> = std::sync::OnceLock::new();
    R.get_or_init(Default::default)
}

pub(crate) fn forward_id(s: &ForwardSpec) -> String {
    format!("{}/{}/{}/{}:{}", s.cluster, s.namespace, s.kind, s.name, s.remote_port)
}

pub(crate) fn check_spec(s: &ForwardSpec) -> Result<(), String> {
    super::kind::check_cluster_name(&s.cluster)?;
    super::kind::k8s_name_check(&s.namespace)?;
    if s.namespace.len() > 63 || s.namespace.contains('.') {
        return Err(format!("invalid Kubernetes namespace '{}'", s.namespace));
    }
    super::kind::k8s_name_check(&s.name)?;
    if !matches!(s.kind.as_str(), "svc" | "pod" | "deployment") {
        return Err("kind must be svc, pod or deployment".into());
    }
    if s.remote_port == 0 {
        return Err("remote port is required".into());
    }
    if s.local_port != 0 {
        if (super::kind_access::API_PORT_FIRST..=super::kind_access::API_PORT_LAST)
            .contains(&s.local_port)
        {
            return Err(format!(
                "local port {} is reserved for cluster API servers",
                s.local_port
            ));
        }
        if s.local_port == super::kind_registry::REGISTRY_HOST_PORT {
            return Err(format!(
                "local port {} is reserved for the local container registry",
                s.local_port
            ));
        }
        if super::kind_access::port_is_ephemeral(s.local_port) {
            return Err(format!(
                "local port {} is in the ephemeral range; pick one below 32768",
                s.local_port
            ));
        }
    }
    Ok(())
}

fn port_free(p: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", p)).is_ok()
}

/// First free port at or after a stable start derived from the target, so a
/// forward tends to get the same port each time.
pub(crate) fn pick_local_port(spec: &ForwardSpec, used: &[u16], free: impl Fn(u16) -> bool) -> Option<u16> {
    let span = (AUTO_PORT_LAST - AUTO_PORT_FIRST) as u32 + 1;
    let hash = forward_id(spec).bytes().fold(2166136261u32, |h, b| (h ^ b as u32).wrapping_mul(16777619));
    let start = hash % span;
    (0..span)
        .map(|i| AUTO_PORT_FIRST + ((start + i) % span) as u16)
        .find(|p| !used.contains(p) && free(*p))
}

fn set_status_gen(id: &str, gen: u64, status: &str, message: Option<String>, restart: bool) {
    let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(e) = r.get_mut(id) {
        if e.gen != gen {
            return;
        }
        e.info.status = status.into();
        e.info.message = message;
        if restart {
            e.info.restarts += 1;
        }
    }
}

/// Marks a forward as failed. The entry stays listed so the UI can show the
/// error, but `stop` is cleared: a forward whose task has returned must not
/// keep answering Start with this stale entry.
#[cfg_attr(not(test), allow(dead_code))]
fn set_failed(id: &str, message: String) {
    let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(e) = r.get_mut(id) {
        e.info.status = "error".into();
        e.info.message = Some(message);
        e.stop = None;
        e.handle = None;
    }
}

fn set_failed_gen(id: &str, gen: u64, message: String) {
    let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(e) = r.get_mut(id) {
        if e.gen != gen {
            return;
        }
        e.info.status = "error".into();
        e.info.message = Some(message);
        e.stop = None;
        e.handle = None;
    }
}

fn is_permanent_forward_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("error from server (notfound)")
        || lower.contains("error from server (forbidden)")
        || lower.contains("unable to listen on any of the requested ports")
        || lower.contains("address already in use")
        || lower.contains("invalid port")
        || lower.contains("does not have a")
        || (lower.contains("port ") && lower.contains(" not found"))
}

#[tauri::command]
pub async fn start_port_forward(
    state: State<'_, Arc<AppState>>,
    spec: ForwardSpec,
) -> Result<ForwardInfo, String> {
    start_port_forward_core(state.inner().clone(), spec).await
}

pub(crate) async fn start_port_forward_core(state: Arc<AppState>, mut spec: ForwardSpec) -> Result<ForwardInfo, String> {
    check_spec(&spec)?;
    let id = forward_id(&spec);
    let my_gen = NEXT_GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let info = {
        let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(e) = r.get(&id) {
            if e.stop.is_some() {
                return Ok(e.info.clone());
            }
        }
        let used: Vec<u16> = r
            .values()
            .filter(|e| e.stop.is_some())
            .map(|e| e.info.spec.local_port)
            .collect();
        if spec.local_port == 0 {
            spec.local_port = pick_local_port(&spec, &used, port_free).ok_or("no free local port")?;
        } else if used.contains(&spec.local_port) || !port_free(spec.local_port) {
            return Err(format!("local port {} is already in use", spec.local_port));
        }
        let info = ForwardInfo {
            id: id.clone(),
            url: format!("http://127.0.0.1:{}", spec.local_port),
            spec: spec.clone(),
            status: "starting".into(),
            message: None,
            restarts: 0,
        };
        // Reserve the "starting" slot before awaiting kubectl/kubeconfig so
        // concurrent callers cannot duplicate the forward or pick the same port.
        r.insert(
            id.clone(),
            Entry {
                info: info.clone(),
                gen: my_gen,
                stop: Some(tx),
                handle: None,
            },
        );
        info
    };

    // Fail fast (tool download, kubeconfig) before reporting it started, and
    // cache both paths across reconnects.
    let bin = match super::k8s_tools::ensure_tool(Tool::Kubectl).await {
        Ok(b) => b,
        Err(e) => {
            let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
            if r.get(&id).is_some_and(|e| e.gen == my_gen) {
                r.remove(&id);
            }
            return Err(e);
        }
    };
    let kubeconfig = match super::k8s_tools::cluster_kubeconfig_file(&state, &spec.cluster).await {
        Ok(k) => k,
        Err(e) => {
            let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
            if r.get(&id).is_some_and(|e| e.gen == my_gen) {
                r.remove(&id);
            }
            return Err(e);
        }
    };

    {
        let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = r.get_mut(&id) else {
            return Err("port-forward was stopped before starting".into());
        };
        if entry.gen != my_gen || entry.stop.is_none() {
            return Err("port-forward was stopped before starting".into());
        }
        let handle = crate::runtime::runtime().spawn(run_forward(
            state,
            spec.clone(),
            id.clone(),
            my_gen,
            bin,
            kubeconfig,
            rx,
        ));
        entry.handle = Some(handle);
    }

    if spec.auto_start {
        let id_save = id.clone();
        let spec_save = spec.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _guard = SAVED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let mut saved = load_saved_unlocked();
            saved.retain(|s| forward_id(s) != id_save);
            saved.push(spec_save);
            store_saved_unlocked(&saved);
        })
        .await;
    }
    Ok(info)
}

async fn run_forward(
    state: Arc<AppState>,
    spec: ForwardSpec,
    id: String,
    gen: u64,
    bin: std::path::PathBuf,
    mut kubeconfig: std::path::PathBuf,
    mut stop: tokio::sync::oneshot::Receiver<()>,
) {
    let mut backoff = Duration::from_secs(1);
    loop {
        if !kubeconfig.is_file() {
            match super::k8s_tools::cluster_kubeconfig_file(&state, &spec.cluster).await {
                Ok(k) => kubeconfig = k,
                Err(e) => {
                    set_failed_gen(&id, gen, e);
                    return;
                }
            }
        }
        let mut cmd = tokio::process::Command::new(&bin);
        cmd.env("KUBECONFIG", &kubeconfig);
        cmd.args([
            "port-forward",
            "--address",
            "127.0.0.1",
            "-n",
            &spec.namespace,
            &format!("{}/{}", spec.kind, spec.name),
            &format!("{}:{}", spec.local_port, spec.remote_port),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                set_failed_gen(&id, gen, e.to_string());
                return;
            }
        };
        let started = std::time::Instant::now();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let id_out = id.clone();
        let out_task = stdout.map(|out| {
            crate::runtime::runtime().spawn(async move {
                let mut lines = BufReader::new(out).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    if l.starts_with("Forwarding from") {
                        set_status_gen(&id_out, gen, "active", None, false);
                    }
                }
            })
        });
        let last_err = Arc::new(std::sync::Mutex::new(String::new()));
        let err_task = stderr.map(|err| {
            let sink = last_err.clone();
            crate::runtime::runtime().spawn(async move {
                let mut lines = BufReader::new(err).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    *sink.lock().unwrap_or_else(|e| e.into_inner()) = l;
                }
            })
        });
        tokio::select! {
            _ = &mut stop => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                if let Some(t) = out_task { let _ = t.await; }
                if let Some(t) = err_task { let _ = t.await; }
                set_status_gen(&id, gen, "stopped", None, false);
                return;
            }
            _ = child.wait() => {
                if let Some(t) = out_task { let _ = t.await; }
                if let Some(t) = err_task { let _ = t.await; }
            }
        }
        let msg = last_err.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if is_permanent_forward_error(&msg) {
            set_failed_gen(&id, gen, msg);
            return;
        }
        // A forward that ran a while earned a fast retry.
        if started.elapsed() > Duration::from_secs(30) {
            backoff = Duration::from_secs(1);
        }
        set_status_gen(&id, gen, "reconnecting", (!msg.is_empty()).then_some(msg), true);
        tokio::select! {
            _ = &mut stop => {
                set_status_gen(&id, gen, "stopped", None, false);
                return;
            }
            _ = tokio::time::sleep(backoff) => {}
        }
        backoff = (backoff * 2).min(Duration::from_secs(30));
    }
}

#[tauri::command]
pub fn stop_port_forward(id: String, forget: Option<bool>) -> Result<(), String> {
    stop_port_forward_core(&id, forget.unwrap_or(true))
}

pub(crate) fn stop_port_forward_core(id: &str, forget: bool) -> Result<(), String> {
    let entry = registry().lock().unwrap_or_else(|e| e.into_inner()).remove(id);
    if let Some(Entry { stop: Some(tx), .. }) = entry {
        let _ = tx.send(());
    }
    if forget {
        let _guard = SAVED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut saved = load_saved_unlocked();
        let before = saved.len();
        saved.retain(|s| forward_id(s) != id);
        if saved.len() != before {
            store_saved_unlocked(&saved);
        }
    }
    Ok(())
}

/// Stops every forward of a cluster (cluster stopped/deleted); saved ones stay saved.
pub(crate) fn stop_cluster_forwards(cluster: &str) {
    bump_restore_gen(cluster);
    let entries: Vec<Entry> = {
        let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
        let ids: Vec<String> = r
            .values()
            .filter(|e| e.info.spec.cluster == cluster)
            .map(|e| e.info.id.clone())
            .collect();
        ids.into_iter().filter_map(|id| r.remove(&id)).collect()
    };
    for e in entries {
        if let Some(tx) = e.stop {
            let _ = tx.send(());
        }
    }
}

/// App exit: stop everything.
pub(crate) fn stop_all_forwards() {
    let entries: Vec<Entry> = {
        let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
        r.drain().map(|(_, e)| e).collect()
    };
    for e in entries {
        if let Some(tx) = e.stop {
            let _ = tx.send(());
        }
    }
}

/// App exit (async): signal every forward to stop and await child termination.
pub async fn stop_all_forwards_async() {
    let entries: Vec<Entry> = {
        let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
        r.drain().map(|(_, e)| e).collect()
    };
    let mut handles = Vec::new();
    for e in entries {
        if let Some(tx) = e.stop {
            let _ = tx.send(());
        }
        if let Some(h) = e.handle {
            handles.push(h);
        }
    }
    let _ = tokio::time::timeout(
        Duration::from_secs(5),
        futures_util::future::join_all(handles),
    )
    .await;
}

/// Cluster deletion: stop every forward of `cluster` awaiting termination and
/// forget its saved auto-start entries.
pub async fn forget_cluster_forwards(cluster: &str) {
    bump_restore_gen(cluster);
    let entries: Vec<Entry> = {
        let mut r = registry().lock().unwrap_or_else(|e| e.into_inner());
        let ids: Vec<String> = r
            .values()
            .filter(|e| e.info.spec.cluster == cluster)
            .map(|e| e.info.id.clone())
            .collect();
        ids.into_iter().filter_map(|id| r.remove(&id)).collect()
    };
    let mut handles = Vec::new();
    for e in entries {
        if let Some(tx) = e.stop {
            let _ = tx.send(());
        }
        if let Some(h) = e.handle {
            handles.push(h);
        }
    }
    let _ = tokio::time::timeout(
        Duration::from_secs(5),
        futures_util::future::join_all(handles),
    )
    .await;

    let cluster_owned = cluster.to_string();
    let _ = tokio::task::spawn_blocking(move || {
        let _guard = SAVED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut saved = load_saved_unlocked();
        let before = saved.len();
        saved.retain(|s| s.cluster != cluster_owned);
        if saved.len() != before {
            store_saved_unlocked(&saved);
        }
    })
    .await;
}

#[tauri::command]
pub fn list_port_forwards(cluster: Option<String>) -> Vec<ForwardInfo> {
    list_port_forwards_core(cluster.as_deref())
}

pub(crate) fn list_port_forwards_core(cluster: Option<&str>) -> Vec<ForwardInfo> {
    let saved = {
        let _guard = SAVED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_saved_unlocked()
    };
    let r = registry().lock().unwrap_or_else(|e| e.into_inner());
    let mut out: Vec<ForwardInfo> = r
        .values()
        .map(|e| e.info.clone())
        .filter(|i| cluster.is_none_or(|c| i.spec.cluster == c))
        .collect();
    // Saved-but-not-running ones show as stopped so the UI can start them.
    for s in saved {
        let id = forward_id(&s);
        if cluster.is_some_and(|c| s.cluster != c) || r.contains_key(&id) {
            continue;
        }
        out.push(ForwardInfo {
            id,
            url: format!("http://127.0.0.1:{}", s.local_port),
            spec: s,
            status: "stopped".into(),
            message: None,
            restarts: 0,
        });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

fn saved_path() -> Option<std::path::PathBuf> {
    crate::config::AppConfig::config_dir().map(|d| d.join("port-forwards.json"))
}

fn load_saved_unlocked() -> Vec<ForwardSpec> {
    {
        let cache = SAVED_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref list) = *cache {
            return list.clone();
        }
    }
    let list: Vec<ForwardSpec> = saved_path()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    *SAVED_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some(list.clone());
    list
}

fn store_saved_unlocked(list: &[ForwardSpec]) {
    *SAVED_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some(list.to_vec());
    let Some(path) = saved_path() else { return };
    if let Some(d) = path.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let Ok(body) = serde_json::to_vec_pretty(list) else {
        return;
    };
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_extension(format!("json.{}.{seq}.tmp", std::process::id()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    if let Ok(mut f) = opts.open(&tmp) {
        use std::io::Write;
        if f.write_all(&body).and_then(|_| f.sync_all()).is_ok() {
            drop(f);
            if std::fs::rename(&tmp, &path).is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
            return;
        }
    }
    let _ = std::fs::remove_file(&tmp);
}

async fn cluster_running(state: &AppState, cluster: &str) -> bool {
    let Ok(client) = super::kind::local_client(state).await else {
        return false;
    };
    match client
        .docker()
        .inspect_container(&super::kind::control_plane_node(cluster), None)
        .await
    {
        Ok(info) => info.state.and_then(|s| s.running).unwrap_or(false),
        Err(_) => false,
    }
}

/// Cluster just started: bring back its saved auto-start forwards once the
/// API answers.
pub(crate) fn restore_cluster_forwards(state: Arc<AppState>, cluster: String) {
    let my_gen = bump_restore_gen(&cluster);
    let saved: Vec<ForwardSpec> = {
        let _guard = SAVED_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        load_saved_unlocked()
            .into_iter()
            .filter(|s| s.cluster == cluster && s.auto_start)
            .collect()
    };
    if saved.is_empty() {
        return;
    }
    crate::runtime::spawn(async move {
        let mut ready = false;
        for _ in 0..60 {
            if !is_restore_gen(&cluster, my_gen) || !cluster_running(&state, &cluster).await {
                return;
            }
            if super::kind::kubectl_raw(&state, &cluster, &["get", "--raw", "/readyz"]).await.is_ok() {
                ready = true;
                break;
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        if !ready || !is_restore_gen(&cluster, my_gen) {
            if !ready {
                tracing::warn!("timed out waiting for {cluster} /readyz; skipping port-forward restore");
            }
            return;
        }
        for s in saved {
            if !is_restore_gen(&cluster, my_gen) || !cluster_running(&state, &cluster).await {
                return;
            }
            if let Err(e) = start_port_forward_core(state.clone(), s).await {
                tracing::warn!("could not restore port-forward on {cluster}: {e}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> ForwardSpec {
        ForwardSpec {
            cluster: "dev".into(),
            namespace: "default".into(),
            kind: "svc".into(),
            name: "web".into(),
            remote_port: 80,
            local_port: 0,
            auto_start: false,
        }
    }

    #[test]
    fn specs_are_validated() {
        assert!(check_spec(&spec()).is_ok());
        assert!(check_spec(&ForwardSpec { kind: "job".into(), ..spec() }).is_err());
        assert!(check_spec(&ForwardSpec { name: "Web;rm".into(), ..spec() }).is_err());
        assert!(check_spec(&ForwardSpec { local_port: 40000, ..spec() }).is_err());
        assert!(check_spec(&ForwardSpec { remote_port: 0, ..spec() }).is_err());
    }

    #[test]
    fn local_ports_are_stable_and_skip_used_ones() {
        let a = pick_local_port(&spec(), &[], |_| true).unwrap();
        assert!((AUTO_PORT_FIRST..=AUTO_PORT_LAST).contains(&a));
        assert_eq!(pick_local_port(&spec(), &[], |_| true), Some(a));
        let b = pick_local_port(&spec(), &[a], |_| true).unwrap();
        assert_ne!(a, b);
        assert!(pick_local_port(&spec(), &[], |_| false).is_none());
    }

    #[test]
    fn failed_forward_is_listed_as_error_and_can_start_again() {
        let s = spec();
        let id = forward_id(&s);
        let (tx, _rx) = tokio::sync::oneshot::channel();
        registry().lock().unwrap().insert(
            id.clone(),
            Entry {
                info: ForwardInfo {
                    id: id.clone(),
                    url: String::new(),
                    spec: s,
                    status: "active".into(),
                    message: None,
                    restarts: 0,
                },
                gen: 0,
                stop: Some(tx),
                handle: None,
            },
        );
        set_failed(&id, "kubectl missing".into());
        {
            let r = registry().lock().unwrap();
            let e = r.get(&id).expect("failed entry stays listed");
            assert_eq!(e.info.status, "error");
            assert_eq!(e.info.message.as_deref(), Some("kubectl missing"));
            // No live task behind it: Start must not see it as running.
            assert!(e.stop.is_none());
        }
        registry().lock().unwrap().remove(&id);
    }
}
