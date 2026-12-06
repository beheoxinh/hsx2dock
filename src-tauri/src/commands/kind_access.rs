//! Reaching kind clusters from outside the app: the API server port the host
//! can connect to, the user's own kubeconfig, a host terminal, manifest
//! diff/apply, and logs of every pod behind a label selector.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;
use yaml_rust2::{Yaml, YamlEmitter, YamlLoader};

use super::kind::{
    apply_yaml_core, control_plane_node, docker_host_for, k8s_name_check, kind_command,
    kubectl_json_arc, kubectl_raw, local_client,
};
use crate::docker::kind::KindPaths;
use crate::state::AppState;

// ==================== API server port ====================
//
// The engine runs behind rootlesskit + pasta, and pasta forwards ports bound
// inside the engine's network namespace to the host — except the ephemeral
// range (`net.ipv4.ip_local_port_range`, 32768–60999). kind picks a random
// ephemeral API port by default, so the host could never reach the cluster.
// New clusters get a fixed port below that range instead.

/// Ports handed to new clusters' API servers.
pub(crate) const API_PORT_FIRST: u16 = 16443;
pub(crate) const API_PORT_LAST: u16 = 16999;

/// How long an in-flight API port reservation stays active while `kind create`
/// or a clone brings up its container.
const API_PORT_RESERVATION_TTL: Duration = Duration::from_secs(180);

/// Serialises "pick a port, write the config" and tracks in-flight port
/// reservations so concurrent creates/clones never pick the same API port.
static PORT_PICK: std::sync::OnceLock<std::sync::Mutex<HashMap<u16, Instant>>> =
    std::sync::OnceLock::new();

fn port_pick_lock() -> &'static std::sync::Mutex<HashMap<u16, Instant>> {
    PORT_PICK.get_or_init(Default::default)
}

/// The lowest port in the API range that no cluster config claims and that
/// `free` reports as unused on the host.
pub(crate) fn pick_api_server_port(taken: &HashSet<u16>, free: impl Fn(u16) -> bool) -> Option<u16> {
    (API_PORT_FIRST..=API_PORT_LAST).find(|p| !taken.contains(p) && free(*p))
}

/// `apiServerPort:` values of every generated cluster config next to the app
/// kubeconfig (stopped clusters hold no socket but still own their port).
fn claimed_api_ports(paths: &KindPaths) -> HashSet<u16> {
    let Some(dir) = paths.kubeconfig.parent() else {
        return HashSet::new();
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return HashSet::new();
    };
    entries
        .flatten()
        .filter(|e| {
            let n = e.file_name();
            let n = n.to_string_lossy();
            n.starts_with("cluster-config-") && n.ends_with(".yaml")
        })
        .filter_map(|e| std::fs::read_to_string(e.path()).ok())
        .filter_map(|s| config_api_port(&s))
        .collect()
}

/// The `apiServerPort` of a generated kind config.
pub(crate) fn config_api_port(config: &str) -> Option<u16> {
    config.lines().find_map(|l| {
        l.trim()
            .strip_prefix("apiServerPort:")
            .and_then(|v| v.trim().trim_matches('"').parse().ok())
    })
}

fn bind_v6_free(tcp: bool, port: u16) -> bool {
    let addr = (std::net::Ipv6Addr::LOCALHOST, port);
    let res = if tcp {
        std::net::TcpListener::bind(addr).map(|_| ())
    } else {
        std::net::UdpSocket::bind(addr).map(|_| ())
    };
    match res {
        Ok(()) => true,
        // Ignore address-unavailable errors on IPv4-only hosts, but reject
        // ports explicitly bound on ::1 / ::.
        Err(e) => e.kind() != std::io::ErrorKind::AddrInUse,
    }
}

fn port_listening_fast(port: u16) -> bool {
    let v4 = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    if std::net::TcpStream::connect_timeout(&v4, Duration::from_millis(20)).is_ok() {
        return true;
    }
    let v6 = std::net::SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&v6, Duration::from_millis(20)).is_ok()
}

fn host_port_free(port: u16) -> bool {
    if port_listening_fast(port) {
        return false;
    }
    std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).is_ok()
        && bind_v6_free(true, port)
        && std::net::UdpSocket::bind((std::net::Ipv4Addr::LOCALHOST, port)).is_ok()
        && bind_v6_free(false, port)
}

/// `networking:` block for a new cluster's config, or empty when every port in
/// the range is taken (kind then falls back to a random port).
#[cfg(test)]
pub(crate) fn networking_yaml(port: Option<u16>) -> String {
    match port {
        Some(p) => format!("networking:\n  apiServerAddress: \"127.0.0.1\"\n  apiServerPort: {p}\n"),
        None => String::new(),
    }
}

/// kubeadm's 1-minute default for API calls is too short for a node's first
/// boot on a fresh containerd dir (it imports every bundled image before the
/// static pods start): `kind create` failed with "could not bootstrap the
/// admin user" while etcd was still starting. The `timeouts` block only
/// exists in kubeadm v1beta4 (Kubernetes 1.31+), so older node images get
/// no patch.
pub(crate) fn kubeadm_timeouts_patch(image: Option<&str>) -> &'static str {
    const PATCH: &str = "kubeadmConfigPatches:\n  - |\n    kind: InitConfiguration\n    \
                         timeouts:\n      controlPlaneComponentHealthCheck: 8m0s\n      \
                         kubernetesAPICall: 5m0s\n";
    let minor = image
        .and_then(|i| i.rsplit_once(":v1."))
        .and_then(|(_, rest)| rest.split(|c: char| !c.is_ascii_digit()).next())
        .and_then(|m| m.parse::<u32>().ok());
    match (image, minor) {
        (None, _) => PATCH,
        (Some(_), Some(m)) if m >= 31 => PATCH,
        _ => "",
    }
}

/// Picks a free API port and writes the config while holding the pick lock,
/// so the next create sees this one's claim. For any config: `render` gets the
/// picked port (None when the range is exhausted) and returns the file text.
pub(crate) fn write_config_with(
    paths: &KindPaths,
    config_path: &Path,
    bound: &HashSet<u16>,
    render: impl FnOnce(Option<u16>) -> Result<String, String>,
) -> Result<Option<u16>, String> {
    let mut reserved = port_pick_lock().lock().unwrap_or_else(|e| e.into_inner());
    reserved.retain(|_, ts| ts.elapsed() < API_PORT_RESERVATION_TTL);
    let mut taken = claimed_api_ports(paths);
    taken.extend(bound);
    taken.extend(reserved.keys().copied());
    let port = pick_api_server_port(&taken, host_port_free);
    if port.is_none() {
        tracing::warn!(
            "no free API server port in {API_PORT_FIRST}-{API_PORT_LAST}; kind picks one \
             (it may not be reachable from the host)"
        );
    }
    let config_yaml = render(port)?;
    std::fs::write(config_path, config_yaml)
        .map_err(|e| format!("failed to write kind cluster config: {e}"))?;
    if let Some(p) = port {
        reserved.insert(p, Instant::now());
    }
    Ok(port)
}

/// A free API server port for a cluster created outside kind (clone), with
/// the same exclusions a new kind cluster gets.
pub(crate) fn pick_free_api_port(paths: &KindPaths, bound: &HashSet<u16>) -> Option<u16> {
    let mut reserved = port_pick_lock().lock().unwrap_or_else(|e| e.into_inner());
    reserved.retain(|_, ts| ts.elapsed() < API_PORT_RESERVATION_TTL);
    let mut taken = claimed_api_ports(paths);
    taken.extend(bound);
    taken.extend(reserved.keys().copied());
    let port = pick_api_server_port(&taken, host_port_free);
    if let Some(p) = port {
        reserved.insert(p, Instant::now());
    }
    port
}

/// Whether a host port can be bound on the loopback right now.
pub(crate) fn host_port_is_free(port: u16) -> bool {
    host_port_free(port)
}

/// Every host port published by any container on the local engine (running or
/// stopped): a new cluster must not reuse them, or it fails to start later.
pub(crate) async fn kind_published_ports(state: &AppState) -> HashSet<u16> {
    let mut out = HashSet::new();
    let Ok(client) = local_client(state).await else {
        return out;
    };
    let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
        .all(true)
        .build();
    let Ok(list) = client.docker().list_containers(Some(opts)).await else {
        return out;
    };
    let mut to_inspect = Vec::new();
    for c in list {
        let is_running = c.state == Some(bollard::models::ContainerSummaryStateEnum::RUNNING);
        if is_running {
            if let Some(ports) = c.ports {
                for p in ports {
                    if let Some(pub_port) = p.public_port.filter(|&v| v > 0) {
                        out.insert(pub_port);
                    }
                }
            }
        } else if let Some(id) = c.id {
            to_inspect.push(id);
        }
    }
    let inspected = futures_util::future::join_all(to_inspect.into_iter().map(|id| {
        let docker = client.docker();
        async move { docker.inspect_container(&id, None).await.ok() }
    }))
    .await;
    for info in inspected.into_iter().flatten() {
        let host_bindings = info.host_config.and_then(|h| h.port_bindings).unwrap_or_default();
        for b in host_bindings.into_values().flatten().flatten() {
            if let Some(p) = b.host_port.and_then(|p| p.parse::<u16>().ok()) {
                out.insert(p);
            }
        }
        let net_ports = info.network_settings.and_then(|n| n.ports).unwrap_or_default();
        for b in net_ports.into_values().flatten().flatten() {
            if let Some(p) = b.host_port.and_then(|p| p.parse::<u16>().ok()) {
                out.insert(p);
            }
        }
    }
    out
}

/// Whether pasta skips forwarding `port` (the host can't reach it).
pub(crate) fn port_is_ephemeral(port: u16) -> bool {
    static RANGE: std::sync::OnceLock<(u16, u16)> = std::sync::OnceLock::new();
    let &(lo, hi) = RANGE.get_or_init(|| {
        std::fs::read_to_string("/proc/sys/net/ipv4/ip_local_port_range")
            .ok()
            .and_then(|s| {
                let mut it = s.split_whitespace().filter_map(|v| v.parse::<u16>().ok());
                Some((it.next()?, it.next()?))
            })
            .unwrap_or((32768, 60999))
    });
    (lo..=hi).contains(&port)
}

/// API ports published by every existing control-plane node, running or not.
/// A stopped cluster holds no socket, and one created outside the app has no
/// config file here, but either would clash with a new cluster on its port.
#[allow(dead_code)]
pub(crate) async fn bound_api_ports(state: &AppState) -> HashSet<u16> {
    let Ok(client) = local_client(state).await else {
        return HashSet::new();
    };
    let mut filters = std::collections::HashMap::new();
    filters.insert(
        "label".to_string(),
        vec!["io.x-k8s.kind.role=control-plane".to_string()],
    );
    let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
        .all(true)
        .filters(&filters)
        .build();
    let Ok(list) = client.docker().list_containers(Some(opts)).await else {
        return HashSet::new();
    };
    let mut ports = HashSet::new();
    for id in list.into_iter().filter_map(|c| c.id) {
        if let Ok(info) = client.docker().inspect_container(&id, None).await {
            ports.extend(
                info.host_config
                    .and_then(|h| h.port_bindings)
                    .and_then(|m| m.get("6443/tcp").cloned().flatten())
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|b| b.host_port.as_deref().and_then(|p| p.parse::<u16>().ok())),
            );
        }
    }
    ports
}

/// Host port the control-plane node publishes the API server (6443) on.
async fn api_server_host_port(state: &AppState, cluster: &str) -> Result<Option<u16>, String> {
    let client = local_client(state).await?;
    let info = client
        .docker()
        .inspect_container(&control_plane_node(cluster), None)
        .await
        .map_err(|e| format!("cluster '{cluster}' not found: {e}"))?;
    let from_host_config = info
        .host_config
        .as_ref()
        .and_then(|h| h.port_bindings.as_ref())
        .and_then(|m| m.get("6443/tcp").cloned().flatten());
    let from_network = info
        .network_settings
        .as_ref()
        .and_then(|n| n.ports.as_ref())
        .and_then(|m| m.get("6443/tcp").cloned().flatten());
    Ok(from_host_config
        .or(from_network)
        .unwrap_or_default()
        .iter()
        .find_map(|b| b.host_port.as_deref().and_then(|p| p.parse().ok())))
}

async fn api_reachable(port: u16) -> bool {
    matches!(
        tokio::time::timeout(
            std::time::Duration::from_millis(1500),
            tokio::net::TcpStream::connect(("127.0.0.1", port)),
        )
        .await,
        Ok(Ok(_))
    )
}

// ==================== Host kubeconfig ====================

/// The kubeconfig kubectl on the host reads first: the first `$KUBECONFIG`
/// entry, else `~/.kube/config`.
pub(crate) fn host_kubeconfig_path() -> Option<PathBuf> {
    if let Some(first) = std::env::var_os("KUBECONFIG")
        .map(|v| v.to_string_lossy().into_owned())
        .and_then(|v| v.split(':').find(|s| !s.is_empty()).map(PathBuf::from))
    {
        return Some(first);
    }
    dirs::home_dir().map(|h| h.join(".kube").join("config"))
}

/// One edit of the user's kubeconfig at a time (export and remove both
/// rewrite the whole file).
static HOST_KUBECONFIG: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Context names in a kubeconfig document.
pub(crate) fn kubeconfig_contexts(text: &str) -> Vec<String> {
    let Ok(docs) = YamlLoader::load_from_str(text) else {
        return Vec::new();
    };
    let Some(doc) = docs.first() else {
        return Vec::new();
    };
    doc["contexts"]
        .as_vec()
        .map(|v| {
            v.iter()
                .filter_map(|c| c["name"].as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Drops the cluster, user and context named `name` (kind names all three
/// `kind-<cluster>`). When `current-context` pointed there it goes back to
/// `previous` if that context still exists, else it is cleared.
/// Returns the new document and whether anything was removed.
pub(crate) fn remove_kubeconfig_entries(
    text: &str,
    name: &str,
    previous: Option<&str>,
) -> Result<(String, bool), String> {
    let mut docs =
        YamlLoader::load_from_str(text).map_err(|e| format!("kubeconfig is not valid YAML: {e}"))?;
    let Some(Yaml::Hash(root)) = docs.first_mut() else {
        return Ok((text.to_string(), false));
    };
    let mut removed = false;
    for section in ["clusters", "contexts", "users"] {
        if let Some(Yaml::Array(items)) = root.get_mut(&Yaml::String(section.into())) {
            let before = items.len();
            items.retain(|i| i["name"].as_str() != Some(name));
            removed |= items.len() != before;
        }
    }
    let current = Yaml::String("current-context".into());
    if root.get(&current).and_then(Yaml::as_str) == Some(name) {
        let still_there = |ctx: &str| {
            root.get(&Yaml::String("contexts".into()))
                .and_then(Yaml::as_vec)
                .is_some_and(|v| v.iter().any(|c| c["name"].as_str() == Some(ctx)))
        };
        let next = previous.filter(|p| *p != name && still_there(p)).unwrap_or("");
        root.insert(current, Yaml::String(next.to_string()));
        removed = true;
    }
    if !removed {
        return Ok((text.to_string(), false));
    }
    let mut out = String::new();
    YamlEmitter::new(&mut out)
        .dump(&docs[0])
        .map_err(|e| format!("could not write kubeconfig: {e}"))?;
    // The emitter starts with a document marker kubectl doesn't need.
    let out = out.strip_prefix("---\n").unwrap_or(&out).to_string();
    Ok((out + "\n", true))
}

/// Where the context that was current before an export is remembered, per
/// exported context, so removing the cluster can switch back to it.
fn previous_contexts_path(paths: &KindPaths) -> Option<PathBuf> {
    paths
        .kubeconfig
        .parent()
        .map(|d| d.join("host-kubeconfig-previous.json"))
}

fn load_previous_contexts(paths: &KindPaths) -> serde_json::Map<String, serde_json::Value> {
    previous_contexts_path(paths)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn save_previous_contexts(paths: &KindPaths, map: &serde_json::Map<String, serde_json::Value>) {
    if let Some(p) = previous_contexts_path(paths) {
        let _ = write_private(&p, &serde_json::Value::Object(map.clone()).to_string());
    }
}

/// `current-context` of a kubeconfig document ("" when unset).
pub(crate) fn kubeconfig_current(text: &str) -> String {
    YamlLoader::load_from_str(text)
        .ok()
        .and_then(|d| d.first().and_then(|d| d["current-context"].as_str().map(str::to_string)))
        .unwrap_or_default()
}

fn resolve_symlink_target(path: &Path) -> PathBuf {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return canon;
    }
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            if let Ok(target) = std::fs::read_link(path) {
                return if target.is_absolute() {
                    target
                } else if let Some(parent) = path.parent() {
                    parent.join(target)
                } else {
                    target
                };
            }
        }
    }
    path.to_path_buf()
}

fn unique_tmp_path(target: &Path, label: &str) -> PathBuf {
    static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let base = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    target.with_file_name(format!(".{base}.hsx2dock.{label}.{}.{seq}.tmp", std::process::id()))
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .map_err(|e| format!("create {}: {e}", dir.display()))?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("chmod {}: {e}", dir.display()))?;
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    }
    Ok(())
}

/// Copies the kubeconfig aside before the app rewrites it, privately and synced.
fn backup_kubeconfig(path: &Path) -> Result<Option<PathBuf>, String> {
    let mut src = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("could not back up {}: {e}", path.display())),
    };
    let backup = path.with_file_name(format!(
        "{}.hsx2dock.bak",
        path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default()
    ));
    let tmp = unique_tmp_path(&backup, "bak");
    {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        let mut dst = opts
            .open(&tmp)
            .map_err(|e| format!("could not back up {}: {e}", path.display()))?;
        if let Err(e) = std::io::copy(&mut src, &mut dst).and_then(|_| dst.sync_all()) {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("could not back up {}: {e}", path.display()));
        }
    }
    std::fs::rename(&tmp, &backup).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("could not back up {}: {e}", path.display())
    })?;
    Ok(Some(backup))
}

fn restore_kubeconfig_backup(path: &Path, backup: Option<&Path>) {
    match backup {
        Some(bak) => {
            if let Ok(bytes) = std::fs::read(bak) {
                if let Err(e) = write_private_bytes(path, &bytes) {
                    tracing::warn!("could not restore kubeconfig backup {}: {e}", bak.display());
                }
            }
        }
        None => {
            let target = resolve_symlink_target(path);
            let _ = std::fs::remove_file(&target);
        }
    }
}

/// Writes through a unique `create_new` temp file + rename so a crash never
/// leaves half a config, preserves symlinks, and keeps it `0o600`.
fn write_private(path: &Path, text: &str) -> Result<(), String> {
    write_private_bytes(path, text.as_bytes())
}

fn write_private_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    // A symlinked ~/.kube/config (dotfiles repos do this) must keep pointing
    // where it did: rename over the link would replace it with a plain file.
    let target = resolve_symlink_target(path);
    if let Some(dir) = target.parent() {
        if !dir.exists() {
            std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        }
    }
    let tmp = unique_tmp_path(&target, "cfg");
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        // Private from the first byte: the client key is in the text, and a
        // write followed by a chmod leaves a window at the umask's mode.
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        let mut f = opts.open(&tmp).map_err(|e| format!("write {}: {e}", tmp.display()))?;
        if let Err(e) = f.write_all(bytes).and_then(|_| f.sync_all()) {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("write {}: {e}", tmp.display()));
        }
    }
    std::fs::rename(&tmp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("replace {}: {e}", target.display())
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterAccess {
    /// Context (and cluster/user) name kind uses: `kind-<cluster>`.
    pub context: String,
    /// Host port of the API server, when the node is known.
    pub api_port: Option<u16>,
    /// A TCP connect from the host to the API port succeeded.
    pub api_reachable: bool,
    /// The port is in the range the engine's network never forwards — the
    /// cluster must be recreated to be reachable from the host.
    pub ephemeral_port: bool,
    /// The user's kubeconfig (`$KUBECONFIG` or `~/.kube/config`).
    pub host_kubeconfig: String,
    pub in_host_kubeconfig: bool,
    /// Whether that kubeconfig's current context is this cluster.
    pub host_current: bool,
    /// kubectl found on the host `PATH`.
    pub host_kubectl: bool,
}

#[tauri::command]
pub async fn get_cluster_access(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<ClusterAccess, String> {
    get_cluster_access_core(&state, &cluster).await
}

pub(crate) async fn get_cluster_access_core(
    state: &AppState,
    cluster: &str,
) -> Result<ClusterAccess, String> {
    let cluster = cluster.trim();
    super::kind::check_cluster_name(cluster)?;
    let context = format!("kind-{cluster}");
    let api_port = api_server_host_port(state, cluster).await?;
    let host = host_kubeconfig_path();
    let host_clone = host.clone();
    let context_clone = context.clone();
    let (reachable, fs_res) = tokio::join!(
        async {
            match api_port {
                Some(p) => api_reachable(p).await,
                None => false,
            }
        },
        tokio::task::spawn_blocking(move || {
            let text = host_clone
                .as_ref()
                .and_then(|p| std::fs::read_to_string(p).ok())
                .unwrap_or_default();
            let in_host = kubeconfig_contexts(&text).iter().any(|c| c == &context_clone);
            let current = kubeconfig_current(&text) == context_clone;
            let eph = api_port.is_some_and(port_is_ephemeral);
            let kubectl = which("kubectl").is_some();
            (eph, in_host, current, kubectl)
        }),
    );
    let (ephemeral_port, in_host_kubeconfig, host_current, host_kubectl) =
        fs_res.map_err(|e| format!("read cluster access state: {e}"))?;
    Ok(ClusterAccess {
        api_port,
        api_reachable: reachable,
        ephemeral_port,
        host_kubeconfig: host.map(|p| p.display().to_string()).unwrap_or_default(),
        in_host_kubeconfig,
        host_current,
        host_kubectl,
        context,
    })
}

fn unreachable_reason(cluster: &str, access: &ClusterAccess) -> String {
    match access.api_port {
        Some(p) if access.ephemeral_port => format!(
            "cluster '{cluster}' publishes its API server on port {p}, inside the range the \
             engine's network never forwards to the host; recreate the cluster to get a \
             reachable port"
        ),
        Some(p) => format!("the API server of '{cluster}' is not answering on 127.0.0.1:{p} — is the cluster running?"),
        None => format!("cluster '{cluster}' has no published API server port"),
    }
}

/// Merges the cluster's context into the user's kubeconfig (and makes it the
/// current context — that is what `kind export kubeconfig` does). The file
/// is backed up to `<file>.hsx2dock.bak` first.
#[tauri::command]
pub async fn export_kubeconfig_to_host(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<String, String> {
    export_kubeconfig_to_host_core(&state, &cluster).await
}

pub(crate) async fn export_kubeconfig_to_host_core(
    state: &AppState,
    cluster: &str,
) -> Result<String, String> {
    let cluster = cluster.trim();
    let access = get_cluster_access_core(state, cluster).await?;
    if !access.api_reachable {
        return Err(unreachable_reason(cluster, &access));
    }
    let path = host_kubeconfig_path().ok_or("no home directory for ~/.kube/config")?;
    let _edit = HOST_KUBECONFIG.lock().await;
    let path_for_prep = path.clone();
    let (before, backup) = tokio::task::spawn_blocking(move || -> Result<(String, Option<PathBuf>), String> {
        if let Some(dir) = path_for_prep.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
        }
        let before = kubeconfig_current(&std::fs::read_to_string(&path_for_prep).unwrap_or_default());
        let backup = backup_kubeconfig(&path_for_prep)?;
        Ok((before, backup))
    })
    .await
    .map_err(|e| format!("prepare kubeconfig backup: {e}"))??;

    if let Err(err) = kind_export(state, cluster, &path).await {
        let path_rb = path.clone();
        let bak_rb = backup.clone();
        let _ = tokio::task::spawn_blocking(move || {
            restore_kubeconfig_backup(&path_rb, bak_rb.as_deref());
        })
        .await;
        return Err(err);
    }

    // kind makes the cluster the current context; remember what it replaced.
    if !before.is_empty() && before != access.context {
        let paths = state.kind.clone();
        let ctx = access.context.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let mut prev = load_previous_contexts(&paths);
            prev.insert(ctx, serde_json::Value::String(before));
            save_previous_contexts(&paths, &prev);
        })
        .await;
    }
    Ok(match backup {
        Some(b) => format!("Context {} added to {} (backup: {})", access.context, path.display(), b.display()),
        None => format!("Context {} written to {}", access.context, path.display()),
    })
}

/// `kind export kubeconfig --name <cluster> --kubeconfig <path>`.
async fn kind_export(state: &AppState, cluster: &str, path: &Path) -> Result<(), String> {
    let paths = &state.kind;
    if !paths.is_installed() {
        return Err("kind is not installed yet".into());
    }
    let mut cmd = kind_command(paths, &docker_host_for(state));
    cmd.args(["export", "kubeconfig", "--name", cluster, "--kubeconfig"]);
    cmd.arg(path);
    let out = tokio::time::timeout(std::time::Duration::from_secs(60), cmd.output())
        .await
        .map_err(|_| "kind export kubeconfig timed out".to_string())?
        .map_err(|e| format!("run kind export kubeconfig: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "kind export kubeconfig failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

/// Removes the cluster's context, cluster and user from the user's kubeconfig
/// (backed up first). Other entries are kept; comments are not.
#[tauri::command]
pub async fn remove_kubeconfig_from_host(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<String, String> {
    remove_kubeconfig_from_host_core(&state, &cluster).await
}

pub(crate) async fn remove_kubeconfig_from_host_core(
    state: &AppState,
    cluster: &str,
) -> Result<String, String> {
    let cluster = cluster.trim();
    super::kind::check_cluster_name(cluster)?;
    let context = format!("kind-{cluster}");
    let path = host_kubeconfig_path().ok_or("no home directory for ~/.kube/config")?;
    let _edit = HOST_KUBECONFIG.lock().await;
    let paths = state.kind.clone();
    tokio::task::spawn_blocking(move || {
        let text = match std::fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(format!("{} does not exist", path.display()))
            }
            Err(e) => return Err(format!("read {}: {e}", path.display())),
        };
        let mut prev = load_previous_contexts(&paths);
        let previous = prev.get(&context).and_then(|v| v.as_str()).map(str::to_string);
        let (next, removed) = remove_kubeconfig_entries(&text, &context, previous.as_deref())?;
        if !removed {
            return Ok(format!("{context} is not in {}", path.display()));
        }
        let backup = backup_kubeconfig(&path)?;
        if let Err(err) = write_private(&path, &next) {
            restore_kubeconfig_backup(&path, backup.as_deref());
            return Err(err);
        }
        if prev.remove(&context).is_some() {
            save_previous_contexts(&paths, &prev);
        }
        let now = kubeconfig_current(&next);
        Ok(format!(
            "Removed {context} from {}{}{}",
            path.display(),
            if now.is_empty() { String::new() } else { format!("; current context is {now} again") },
            backup.map(|b| format!(" (backup: {})", b.display())).unwrap_or_default()
        ))
    })
    .await
    .map_err(|e| format!("remove kubeconfig: {e}"))?
}

// ==================== Host terminal ====================

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| (m.permissions().mode() & 0o111) != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn which(bin: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|p| {
        std::env::split_paths(&p)
            .map(|d| d.join(bin))
            .find(|f| is_executable_file(f))
    })
}

fn systemd_run_available() -> bool {
    static AVAILABLE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *AVAILABLE.get_or_init(|| {
        if which("systemd-run").is_none() {
            return false;
        }
        std::process::Command::new("systemd-run")
            .args(["--user", "--quiet", "--scope", "--", "true"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    })
}

/// Terminal emulators tried in order, with the flag that runs a command.
const TERMINALS: &[(&str, &[&str])] = &[
    ("ptyxis", &["--new-window", "--"]),
    ("kgx", &["--"]),
    ("gnome-terminal", &["--"]),
    ("konsole", &["-e"]),
    ("xfce4-terminal", &["-x"]),
    ("tilix", &["-e"]),
    ("alacritty", &["-e"]),
    ("kitty", &[]),
    ("wezterm", &["start", "--"]),
    ("foot", &[]),
    ("xterm", &["-e"]),
];

/// Per-cluster kubeconfig the host terminal points at, so it neither depends
/// on nor changes the user's `~/.kube/config`.
fn terminal_kubeconfig_path(paths: &KindPaths, cluster: &str) -> Option<PathBuf> {
    paths
        .kubeconfig
        .parent()
        .map(|d| d.join("kubeconfigs").join(format!("{cluster}.yaml")))
}

/// Shell that greets, then hands over to the user's login shell with
/// `KUBECONFIG` pointing at the cluster.
pub(crate) fn terminal_script(kubeconfig: &str, context: &str) -> String {
    let q = |s: &str| format!("'{}'", s.replace('\'', r"'\''"));
    format!(
        "export KUBECONFIG={kc}; \
         printf '\\033[1mkubectl → %s\\033[0m  (KUBECONFIG=%s)\\n' {ctx} {kc}; \
         command -v kubectl >/dev/null 2>&1 || echo 'kubectl is not installed on this machine.'; \
         exec \"${{SHELL:-/bin/sh}}\" -l",
        kc = q(kubeconfig),
        ctx = q(context),
    )
}

/// Opens a terminal window on the host with `KUBECONFIG` set to this cluster.
#[tauri::command]
pub async fn open_cluster_terminal(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<String, String> {
    let cluster = cluster.trim().to_string();
    let access = get_cluster_access_core(&state, &cluster).await?;
    if !access.api_reachable {
        return Err(unreachable_reason(&cluster, &access));
    }
    let kc = terminal_kubeconfig_path(&state.kind, &cluster)
        .ok_or("kind data directory is unavailable")?;
    let kc_dir = kc.parent().ok_or("kind data directory is unavailable")?.to_path_buf();
    let tmp_kc = unique_tmp_path(&kc, "term");
    let kc_dir_prep = kc_dir.clone();
    tokio::task::spawn_blocking(move || ensure_private_dir(&kc_dir_prep))
        .await
        .map_err(|e| format!("prepare terminal kubeconfig dir: {e}"))??;

    // Rewritten every time: a recreated cluster has new certificates.
    if let Err(e) = kind_export(&state, &cluster, &tmp_kc).await {
        let _ = tokio::task::spawn_blocking(move || std::fs::remove_file(&tmp_kc)).await;
        return Err(e);
    }
    let kc_for_fs = kc.clone();
    let tmp_kc_for_fs = tmp_kc.clone();
    let script = terminal_script(&kc.display().to_string(), &access.context);
    let (term, flags, launcher, use_systemd) = tokio::task::spawn_blocking(move || -> Result<_, String> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp_kc_for_fs, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp_kc_for_fs, &kc_for_fs).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_kc_for_fs);
            format!("write {}: {e}", kc_for_fs.display())
        })?;
        let (term, flags) = TERMINALS
            .iter()
            .find(|(t, _)| which(t).is_some())
            .ok_or("no terminal emulator found (tried ptyxis, gnome-terminal, konsole, xterm, …)")?;

        // Write a 0o700 launcher script so emulators like tilix (`-e <cmd>`)
        // receive a single executable path without fragile inline quoting.
        let launcher_base = kc_dir.join(format!("{cluster}-launch.sh"));
        let launcher = unique_tmp_path(&launcher_base, "sh");
        let q = |s: &str| format!("'{}'", s.replace('\'', r"'\''"));
        let body = format!(
            "#!/bin/sh\nrm -f -- {} >/dev/null 2>&1; {script}\n",
            q(&launcher.display().to_string())
        );
        {
            use std::io::Write;
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o700);
            let mut f = opts
                .open(&launcher)
                .map_err(|e| format!("create terminal launcher {}: {e}", launcher.display()))?;
            if let Err(e) = f.write_all(body.as_bytes()).and_then(|_| f.sync_all()) {
                let _ = std::fs::remove_file(&launcher);
                return Err(format!("write terminal launcher {}: {e}", launcher.display()));
            }
        }
        let use_systemd = systemd_run_available();
        Ok((*term, *flags, launcher, use_systemd))
    })
    .await
    .map_err(|e| format!("prepare terminal launcher: {e}"))??;

    let mut argv: Vec<String> = vec![term.to_string()];
    argv.extend(flags.iter().map(|s| s.to_string()));
    argv.push(launcher.display().to_string());

    // Outside the app's own unit when systemd is available: stopping the app
    // must not close the user's terminal.
    let mut cmd = if use_systemd {
        let mut c = std::process::Command::new("systemd-run");
        c.args(["--user", "--collect", "--quiet", "--scope", "--"]);
        c.args(&argv);
        c
    } else {
        let mut c = std::process::Command::new(&argv[0]);
        c.args(&argv[1..]);
        c
    };
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = std::fs::remove_file(&launcher);
            return Err(format!("could not start {term}: {e}"));
        }
    };
    // Reap it in the background; a scope wrapper exits when the terminal does.
    // The launcher script unlinks itself right before `exec` so single-instance
    // terminals (gnome-terminal, tilix, ptyxis) that exit after handing off to
    // a daemon can still read it.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(format!("Opened {term} with context {}", access.context))
}

// ==================== Manifests: diff and apply ====================

/// One argv string is capped at 128 KiB by the kernel and the manifest rides
/// base64 (4/3 larger) inside one, so the raw YAML must stay below this.
pub(crate) const MANIFEST_MAX_BYTES: usize = 90 * 1024;

fn check_manifest(yaml: &str) -> Result<(), String> {
    if yaml.trim().is_empty() {
        return Err("Manifest yaml is required".into());
    }
    if yaml.len() > MANIFEST_MAX_BYTES {
        return Err(format!(
            "manifest is {} KiB; the limit is {} KiB — split it into several applies",
            yaml.len() / 1024,
            MANIFEST_MAX_BYTES / 1024
        ));
    }
    Ok(())
}

/// `kubectl diff` exits 1 when there are differences, so the script maps 0
/// and 1 to success, reports `rc` via a marker line, and keeps real failures
/// (>1) as errors.
pub(crate) fn diff_script(encoded: &str) -> String {
    format!(
        "printf '%s' '{encoded}' | base64 -d | kubectl --kubeconfig=/etc/kubernetes/admin.conf \
         --request-timeout=50s diff -f -; rc=$?; [ \"$rc\" -le 1 ] || exit \"$rc\"; \
         printf '\\n__HSX2DOCK_DIFF_RC__=%s\\n' \"$rc\""
    )
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestDiff {
    /// Unified diff of live vs. the server-side dry-run of the manifest.
    pub diff: String,
    pub changed: bool,
}

#[tauri::command]
pub async fn diff_cluster_yaml(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    yaml: String,
) -> Result<ManifestDiff, String> {
    diff_cluster_yaml_core(&state, &cluster, &yaml).await
}

pub(crate) async fn diff_cluster_yaml_core(
    state: &AppState,
    cluster: &str,
    yaml: &str,
) -> Result<ManifestDiff, String> {
    use base64::Engine as _;
    let cluster = cluster.trim();
    super::kind::check_cluster_name(cluster)?;
    check_manifest(yaml)?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(yaml.as_bytes());
    let client = local_client(state).await?;
    // Pass `--timeout=60s` as $1 to `sh -c` so `exec_budget` grants 90s instead
    // of the 30s default while `kubectl` gets up to 50s per API request.
    let out = client
        .exec_capture(
            &control_plane_node(cluster),
            vec![
                "sh".into(),
                "-c".into(),
                diff_script(&encoded),
                "sh".into(),
                "--timeout=60s".into(),
            ],
        )
        .await
        .map_err(|e| format!("kubectl diff: {e}"))?;
    let trimmed = out.trim_end();
    let (diff, changed) = if let Some((rest, marker)) = trimmed.rsplit_once("__HSX2DOCK_DIFF_RC__=") {
        let rc = marker.trim().parse::<i32>().unwrap_or(0);
        (rest.trim_end().to_string(), rc == 1)
    } else {
        (
            trimmed.to_string(),
            trimmed.lines().any(|l| l.starts_with("+++") || l.starts_with("---")),
        )
    };
    Ok(ManifestDiff { changed, diff })
}

#[tauri::command]
pub async fn apply_cluster_yaml(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    yaml: String,
) -> Result<String, String> {
    apply_cluster_yaml_core(&state, &cluster, &yaml).await
}

pub(crate) async fn apply_cluster_yaml_core(
    state: &AppState,
    cluster: &str,
    yaml: &str,
) -> Result<String, String> {
    let cluster = cluster.trim();
    super::kind::check_cluster_name(cluster)?;
    check_manifest(yaml)?;
    apply_yaml_core(state, cluster, yaml).await
}

// ==================== Logs of every pod behind a selector ====================

/// Label selectors: keys, values and the set-based operators only — anything
/// that could reach kubectl as a flag or a shell word is refused.
pub(crate) fn check_selector(sel: &str) -> Result<(), String> {
    let ok = !sel.is_empty()
        && sel.len() <= 512
        && !sel.starts_with('-')
        && sel
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./=!,() ".contains(c));
    if ok {
        Ok(())
    } else {
        Err(format!("invalid label selector '{sel}'"))
    }
}

/// `matchLabels` of a workload as a selector string (`a=b,c=d`, sorted).
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn selector_from_match_labels(v: &serde_json::Value) -> Option<String> {
    let labels = v.pointer("/spec/selector/matchLabels")?.as_object()?;
    if labels.is_empty() {
        return None;
    }
    let mut pairs: Vec<String> = labels
        .iter()
        .filter_map(|(k, v)| v.as_str().map(|v| format!("{k}={v}")))
        .collect();
    pairs.sort();
    Some(pairs.join(","))
}

/// Converts a workload's `spec.selector` (`matchLabels` and `matchExpressions`)
/// into a `kubectl -l` selector string.
pub(crate) fn selector_from_workload(v: &serde_json::Value) -> Option<String> {
    let sel = v.pointer("/spec/selector")?;
    let mut parts: Vec<String> = Vec::new();
    if let Some(labels) = sel.get("matchLabels").and_then(|m| m.as_object()) {
        let mut pairs: Vec<String> = labels
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|v| format!("{k}={v}")))
            .collect();
        pairs.sort();
        parts.extend(pairs);
    }
    if let Some(exprs) = sel.get("matchExpressions").and_then(|e| e.as_array()) {
        for expr in exprs {
            let Some(key) = expr.get("key").and_then(|k| k.as_str()) else {
                continue;
            };
            let op = expr.get("operator").and_then(|o| o.as_str()).unwrap_or("");
            let vals: Vec<&str> = expr
                .get("values")
                .and_then(|vs| vs.as_array())
                .map(|vs| vs.iter().filter_map(|x| x.as_str()).collect())
                .unwrap_or_default();
            match op {
                "In" if !vals.is_empty() => parts.push(format!("{key} in ({})", vals.join(","))),
                "NotIn" if !vals.is_empty() => {
                    parts.push(format!("{key} notin ({})", vals.join(",")))
                }
                "Exists" => parts.push(key.to_string()),
                "DoesNotExist" => parts.push(format!("!{key}")),
                _ => {}
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(","))
    }
}

/// `kubectl logs --prefix` lines are `[pod/<pod>/<container>] <ts> <msg>`;
/// moving the timestamp first lets the log views sort and merge them like
/// container logs.
pub(crate) fn timestamp_first(line: &str) -> String {
    if let Some(rest) = line.strip_prefix('[') {
        if let Some((prefix, tail)) = rest.split_once("] ") {
            if let Some((ts, msg)) = tail.split_once(' ') {
                if chrono::DateTime::parse_from_rfc3339(ts).is_ok() {
                    return format!("{ts} [{prefix}] {msg}");
                }
            }
        }
    }
    line.to_string()
}

fn rfc3339_prefix(line: &str) -> Option<chrono::DateTime<chrono::FixedOffset>> {
    let ts = line.split(' ').next()?;
    chrono::DateTime::parse_from_rfc3339(ts).ok()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorLogs {
    /// The selector that was used (resolved from the workload when given).
    pub selector: String,
    /// Lines `<RFC3339 ts> [pod/<pod>/<container>] <msg>`, oldest first.
    pub lines: String,
}

/// Logs of every pod matching `selector` — or the selector of the workload
/// `workload_kind/workload_name` — across all their containers.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn get_selector_logs(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    namespace: String,
    selector: Option<String>,
    workload_kind: Option<String>,
    workload_name: Option<String>,
    tail: Option<u32>,
    since_time: Option<String>,
) -> Result<SelectorLogs, String> {
    get_selector_logs_core(
        &state,
        &cluster,
        &namespace,
        selector,
        workload_kind.zip(workload_name),
        tail,
        since_time,
    )
    .await
}

pub(crate) async fn get_selector_logs_core(
    state: &AppState,
    cluster: &str,
    namespace: &str,
    selector: Option<String>,
    workload: Option<(String, String)>,
    tail: Option<u32>,
    since_time: Option<String>,
) -> Result<SelectorLogs, String> {
    let cluster = cluster.trim();
    super::kind::check_cluster_name(cluster)?;
    k8s_name_check(namespace)?;
    let selector = match (selector.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()), workload) {
        (Some(s), _) => s,
        (None, Some((kind, name))) => {
            k8s_name_check(&name)?;
            let kind = kind.trim().to_lowercase();
            if !["deployment", "statefulset", "daemonset", "replicaset", "job"].contains(&kind.as_str()) {
                return Err(format!("{kind} has no pod selector"));
            }
            let target = format!("{kind}/{name}");
            let v = kubectl_json_arc(state, cluster, &["get", &target, "-n", namespace, "-o", "json"]).await?;
            selector_from_workload(&v)
                .ok_or_else(|| format!("{target} has no pod selector"))?
        }
        (None, None) => return Err("a selector or a workload is required".into()),
    };
    check_selector(&selector)?;
    let tail = tail.unwrap_or(200).clamp(10, 5000);
    let mut args: Vec<String> = vec![
        "logs".into(),
        "-l".into(),
        selector.clone(),
        "-n".into(),
        namespace.into(),
        "--all-containers=true".into(),
        "--prefix=true".into(),
        "--timestamps=true".into(),
        "--ignore-errors=true".into(),
        "--max-log-requests=20".into(),
        format!("--tail={tail}"),
    ];
    if let Some(since) = since_time.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        chrono::DateTime::parse_from_rfc3339(since)
            .map_err(|_| format!("since_time '{since}' is not an RFC 3339 timestamp"))?;
        args.push(format!("--since-time={since}"));
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = kubectl_raw(state, cluster, &refs).await?;
    // Pods are read one after another; interleave them chronologically by RFC 3339 timestamp.
    let mut keyed: Vec<(Option<chrono::DateTime<chrono::FixedOffset>>, usize, String)> = out
        .lines()
        .filter(|l| !l.trim().is_empty())
        .enumerate()
        .map(|(idx, l)| {
            let formatted = timestamp_first(l);
            let ts = rfc3339_prefix(&formatted);
            (ts, idx, formatted)
        })
        .collect();
    keyed.sort_by(|a, b| match (&a.0, &b.0) {
        (Some(ta), Some(tb)) => ta.cmp(tb).then_with(|| a.1.cmp(&b.1)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.1.cmp(&b.1),
    });
    let lines: Vec<String> = keyed.into_iter().map(|(_, _, s)| s).collect();
    Ok(SelectorLogs {
        selector,
        lines: lines.join("\n"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_port_skips_claimed_and_busy_ports() {
        let taken: HashSet<u16> = [16443, 16444].into_iter().collect();
        assert_eq!(pick_api_server_port(&taken, |p| p != 16445), Some(16446));
        assert_eq!(pick_api_server_port(&HashSet::new(), |_| false), None);
        assert!(!port_is_ephemeral(API_PORT_LAST) || API_PORT_LAST >= 32768);
    }

    #[test]
    fn kubeadm_timeouts_only_for_v1beta4_images() {
        assert!(kubeadm_timeouts_patch(None).contains("kubernetesAPICall: 5m0s"));
        assert!(!kubeadm_timeouts_patch(Some("kindest/node:v1.37.0")).is_empty());
        assert!(!kubeadm_timeouts_patch(Some("kindest/node:v1.31.2@sha256:ab")).is_empty());
        assert_eq!(kubeadm_timeouts_patch(Some("kindest/node:v1.29.4")), "");
        assert_eq!(kubeadm_timeouts_patch(Some("my/node:latest")), "");
        // Valid YAML that kind reads as one patch document.
        let doc = &YamlLoader::load_from_str(kubeadm_timeouts_patch(None)).unwrap()[0];
        let patch = doc["kubeadmConfigPatches"][0].as_str().unwrap();
        assert!(patch.starts_with("kind: InitConfiguration\ntimeouts:\n"));
    }

    #[test]
    fn generated_config_carries_its_api_port() {
        let yaml = format!("kind: Cluster\n{}nodes:\n", networking_yaml(Some(16450)));
        assert!(yaml.contains("apiServerAddress: \"127.0.0.1\""));
        assert_eq!(config_api_port(&yaml), Some(16450));
        assert_eq!(networking_yaml(None), "");
        assert_eq!(config_api_port("kind: Cluster\nnodes:\n"), None);
    }

    const KUBECONFIG: &str = "apiVersion: v1
clusters:
- cluster:
    server: https://127.0.0.1:16443
  name: kind-a
- cluster:
    server: https://prod.example:6443
  name: prod
contexts:
- context:
    cluster: kind-a
    user: kind-a
  name: kind-a
- context:
    cluster: prod
    user: admin
  name: prod
current-context: kind-a
kind: Config
users:
- name: kind-a
  user:
    token: x
- name: admin
  user:
    token: y
";

    #[test]
    fn removing_a_context_keeps_every_other_entry() {
        assert_eq!(kubeconfig_contexts(KUBECONFIG), vec!["kind-a", "prod"]);
        let (out, removed) = remove_kubeconfig_entries(KUBECONFIG, "kind-a", None).unwrap();
        assert!(removed);
        assert_eq!(kubeconfig_contexts(&out), vec!["prod"]);
        let doc = &YamlLoader::load_from_str(&out).unwrap()[0];
        assert_eq!(doc["clusters"].as_vec().unwrap().len(), 1);
        assert_eq!(doc["users"][0]["name"].as_str(), Some("admin"));
        assert_eq!(doc["current-context"].as_str(), Some(""));
        assert_eq!(doc["clusters"][0]["cluster"]["server"].as_str(), Some("https://prod.example:6443"));
    }

    #[test]
    fn removing_an_absent_context_leaves_the_text_untouched() {
        let (out, removed) = remove_kubeconfig_entries(KUBECONFIG, "kind-zzz", None).unwrap();
        assert!(!removed);
        assert_eq!(out, KUBECONFIG);
        assert!(remove_kubeconfig_entries("a: [", "x", None).is_err());
    }

    #[test]
    fn removing_the_current_context_switches_back_to_the_previous_one() {
        let (out, _) = remove_kubeconfig_entries(KUBECONFIG, "kind-a", Some("prod")).unwrap();
        assert_eq!(kubeconfig_current(&out), "prod");
        // A previous context that is gone since is not restored.
        let (out, _) = remove_kubeconfig_entries(KUBECONFIG, "kind-a", Some("gone")).unwrap();
        assert_eq!(kubeconfig_current(&out), "");
        assert_eq!(kubeconfig_current(KUBECONFIG), "kind-a");
    }

    #[test]
    fn diff_script_tolerates_exit_one_only() {
        let s = diff_script("QUJD");
        assert!(s.contains("diff -f -"));
        assert!(s.contains("[ \"$rc\" -le 1 ] || exit \"$rc\""));
    }

    #[test]
    fn manifest_size_is_bounded() {
        assert!(check_manifest("  ").is_err());
        assert!(check_manifest("kind: Namespace").is_ok());
        assert!(check_manifest(&"a".repeat(MANIFEST_MAX_BYTES + 1)).is_err());
    }

    #[test]
    fn selectors_reject_flags_and_shell_words() {
        assert!(check_selector("app=web,tier!=db").is_ok());
        assert!(check_selector("env in (prod, dev)").is_ok());
        assert!(check_selector("app.kubernetes.io/name=x").is_ok());
        assert!(check_selector("--all").is_err());
        assert!(check_selector("app=$(id)").is_err());
        assert!(check_selector("a;b").is_err());
        assert!(check_selector("").is_err());
    }

    #[test]
    fn match_labels_become_a_sorted_selector() {
        let v = serde_json::json!({"spec": {"selector": {"matchLabels": {"tier": "web", "app": "shop"}}}});
        assert_eq!(selector_from_match_labels(&v).as_deref(), Some("app=shop,tier=web"));
        assert_eq!(selector_from_match_labels(&serde_json::json!({"spec": {}})), None);
    }

    #[test]
    fn prefixed_log_lines_lead_with_the_timestamp() {
        assert_eq!(
            timestamp_first("[pod/web-1/nginx] 2026-11-25T05:07:56.592092330Z GET /"),
            "2026-11-25T05:07:56.592092330Z [pod/web-1/nginx] GET /"
        );
        assert_eq!(timestamp_first("plain line"), "plain line");
        assert_eq!(timestamp_first("[pod/x/y] short msg"), "[pod/x/y] short msg");
    }

    #[test]
    fn terminal_script_quotes_paths() {
        let s = terminal_script("/home/o'neil/k.yaml", "kind-a");
        assert!(s.contains(r"export KUBECONFIG='/home/o'\''neil/k.yaml'"));
        assert!(s.ends_with("-l"));
    }
}
