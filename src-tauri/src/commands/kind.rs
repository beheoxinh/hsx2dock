//! kind cluster lifecycle: install the isolated binary, list/create/delete
//! clusters, fetch kubeconfig, and load local images — all with the kind
//! binary and its kubeconfig kept inside the app's data directory so nothing
//! leaks into `~/.kube` or the host `PATH`.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Arc;

use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

use crate::docker::kind::{
    kind_status as read_kind_status, KindInstallStatus, KindPaths, CLUSTER_LABEL,
};
use crate::docker::models::PublishedPort;
use crate::state::AppState;

#[derive(Clone, serde::Serialize)]
pub struct KindCluster {
    pub name: String,
    /// True when at least one node (control-plane) is running.
    pub running: bool,
    pub node_count: usize,
    pub running_nodes: usize,
    /// Unix timestamp (seconds) of the oldest node, if known.
    pub created: Option<i64>,
    /// True when the isolated kubeconfig for this cluster exists.
    pub has_kubeconfig: bool,
    #[serde(default)]
    pub uptime_seconds: Option<i64>,
    #[serde(default)]
    pub last_started_at: Option<i64>,
    #[serde(default)]
    pub pod_count: Option<u32>,
    #[serde(default)]
    pub running_pod_count: Option<u32>,
    /// Whether the API server answers `/readyz` right now. `None` when the
    /// cluster is stopped. Detail/monitoring is gated on this.
    #[serde(default)]
    pub api_ready: Option<bool>,
    /// Summed one-shot docker stats across node containers: CPU as % of the
    /// host, memory in MiB actually used by the cluster right now.
    #[serde(default)]
    pub cpu_percent: Option<f64>,
    #[serde(default)]
    pub mem_used_mb: Option<f64>,
    /// Total host memory in MiB. The Overview tile uses it as the
    /// denominator so "Cluster memory" answers the same question as
    /// "Cluster CPU" (`x% of host`), independent of the node cgroup caps.
    #[serde(default)]
    pub host_mem_total_mb: Option<f64>,
    /// Total writable layer disk size used across all node containers, in bytes.
    #[serde(default)]
    pub disk_size_bytes: Option<u64>,
    /// Host port bindings exposed by this cluster's nodes.
    #[serde(default)]
    pub published_ports: Vec<PublishedPort>,
    /// Node resource caps applied to this cluster (None = uncapped).
    #[serde(default)]
    pub cpu_quota_m: Option<u64>,
    #[serde(default)]
    pub mem_limit_mb: Option<f64>,
}

#[tauri::command]
pub async fn kind_status(state: State<'_, Arc<AppState>>) -> Result<KindInstallStatus, String> {
    Ok(read_kind_status(&state.kind))
}

/// Downloads and verifies the pinned kind binary, emitting step progress on
/// `engine-install-progress` (target `kind`) like the other binary updaters.
#[tauri::command]
pub async fn install_kind(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<(), String> {
    install_kind_core(Some(&app), &state.kind, None).await.map(|_| ())
}

/// Update kind to a specific release chosen by the Settings page.
#[tauri::command]
pub async fn install_kind_update(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    version: String,
) -> Result<(), String> {
    install_kind_core(Some(&app), &state.kind, Some(&version)).await.map(|_| ())
}

pub(crate) async fn install_kind_core(
    app: Option<&AppHandle>,
    paths: &KindPaths,
    version: Option<&str>,
) -> Result<String, String> {
    let ver = version
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(crate::docker::kind::KIND_VERSION);
    run_kind_install(app, paths, ver).await?;
    Ok(ver.to_string())
}

/// Check the kind GitHub release channel against what is installed.
#[tauri::command]
pub async fn check_kind_update(
    state: State<'_, Arc<AppState>>,
) -> Result<crate::docker::kind::KindUpdateInfo, String> {
    crate::docker::kind::check_kind_update(&state.kind)
        .await
        .map_err(|e| format!("{e:#}"))
}

/// True when a pod's waiting/terminated reason means it is not serving.
fn pod_is_broken(p: &K8sPodInfo) -> bool {
    matches!(
        p.reason.as_deref(),
        Some(
            "CrashLoopBackOff"
                | "ImagePullBackOff"
                | "ErrImagePull"
                | "CreateContainerConfigError"
                | "CreateContainerError"
                | "InvalidImageName"
                | "RunContainerError"
                | "Error"
                | "OOMKilled"
        )
    )
}

use crate::docker::kind::valid_kind_version;

async fn run_kind_install(app: Option<&AppHandle>, paths: &KindPaths, version: &str) -> Result<(), String> {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    if !valid_kind_version(version) {
        return Err(format!("invalid kind version '{version}'"));
    }
    // One install at a time: two concurrent downloads share the staging file.
    static INSTALLING: AtomicBool = AtomicBool::new(false);
    if INSTALLING.swap(true, Ordering::AcqRel) {
        return Err("A kind install is already running".into());
    }
    struct Release;
    impl Drop for Release {
        fn drop(&mut self) {
            INSTALLING.store(false, Ordering::Release);
        }
    }
    let _release = Release;

    let plan = crate::docker::engine::step_plan(crate::docker::kind::KIND_UPDATE_STEPS);
    let step = Arc::new(AtomicUsize::new(0));
    let handle = app.cloned();
    let seen = step.clone();
    let result = crate::docker::kind::install_kind_version(paths, version, move |progress| {
        if let Some(index) = progress.step {
            seen.store(index, Ordering::Relaxed);
        }
        if let Some(h) = &handle {
            let _ = h.emit("engine-install-progress", &progress);
        }
    })
    .await;
    match result {
        Ok(_) => Ok(()),
        Err(e) => {
            let msg = format!("{e:#}");
            if let Some(app) = app {
                let failed = crate::docker::engine::InstallProgress::failed(
                    "kind",
                    version,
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

/// Lists kind clusters by grouping node containers on the kind label. Works
/// whether or not the kind binary is installed (clusters live in the engine).
#[tauri::command]
pub async fn list_kind_clusters(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<KindCluster>, String> {
    list_kind_clusters_core(&state).await
}

type KindCache = Option<(std::time::Instant, u64, Vec<KindCluster>)>;

static KIND_CLUSTERS_CACHE: std::sync::OnceLock<std::sync::Mutex<KindCache>> =
    std::sync::OnceLock::new();
/// Single-flight gate for uncached cluster-list refreshes so concurrent pollers
/// coalesce into one Docker/kubectl pass while `KIND_CLUSTERS_CACHE` is never
/// held across async I/O.
static KIND_LIST_FLIGHT: std::sync::OnceLock<tokio::sync::Mutex<()>> =
    std::sync::OnceLock::new();
/// Bumped by every mutation. A cached list, or a pass that was already running
/// when the mutation landed, is only trusted while its generation matches.
static KIND_CACHE_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn kind_clusters_cache() -> &'static std::sync::Mutex<KindCache> {
    KIND_CLUSTERS_CACHE.get_or_init(|| std::sync::Mutex::new(None))
}

fn kind_list_flight() -> &'static tokio::sync::Mutex<()> {
    KIND_LIST_FLIGHT.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// Lock-free: create/delete/power flows used to wait here behind a running
/// list pass (one `kubectl` exec per cluster) before they could report done.
pub(crate) async fn invalidate_kind_clusters_cache() {
    KIND_CACHE_GEN.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
}

fn cached_kind_clusters(gen: u64) -> Option<Vec<KindCluster>> {
    let guard = kind_clusters_cache().lock().unwrap_or_else(|e| e.into_inner());
    if let Some((ts, cached_gen, ref cached)) = *guard {
        // Header, Dashboard and the Kubernetes page each poll every 10s; a
        // 9s window lets them share one pass instead of each missing.
        if cached_gen == gen && ts.elapsed() < std::time::Duration::from_secs(9) {
            return Some(cached.clone());
        }
    }
    None
}

/// App-free core of [`list_kind_clusters`], shared with the MCP server.
/// Coalesces concurrent misses via `KIND_LIST_FLIGHT` without holding the
/// cache mutex across I/O.
pub(crate) async fn list_kind_clusters_core(state: &AppState) -> Result<Vec<KindCluster>, String> {
    let gen = KIND_CACHE_GEN.load(std::sync::atomic::Ordering::Acquire);
    if let Some(cached) = cached_kind_clusters(gen) {
        return Ok(cached);
    }
    let _flight = kind_list_flight().lock().await;
    let gen = KIND_CACHE_GEN.load(std::sync::atomic::Ordering::Acquire);
    if let Some(cached) = cached_kind_clusters(gen) {
        return Ok(cached);
    }
    let list = tokio::time::timeout(LIST_PASS_BUDGET, list_kind_clusters_uncached(state))
        .await
        .map_err(|_| {
            format!(
                "listing kind clusters took longer than {}s; the engine may be busy",
                LIST_PASS_BUDGET.as_secs()
            )
        })??;
    // A mutation during the pass may have made this list stale: hand it to
    // this caller but don't let it serve the next one.
    let mut guard = kind_clusters_cache().lock().unwrap_or_else(|e| e.into_inner());
    if KIND_CACHE_GEN.load(std::sync::atomic::Ordering::Acquire) == gen {
        *guard = Some((std::time::Instant::now(), gen, list.clone()));
    } else {
        *guard = None;
    }
    Ok(list)
}

/// Lightweight cluster summary without expensive disk/node-size walks or
/// per-cluster `kubectl` / `docker stats` probes.
pub async fn list_kind_clusters_summary(state: &AppState) -> Result<Vec<KindCluster>, String> {
    let gen = KIND_CACHE_GEN.load(std::sync::atomic::Ordering::Acquire);
    if let Some(cached) = cached_kind_clusters(gen) {
        return Ok(cached);
    }
    let list = list_kind_containers_grouped(state).await?;
    if list.is_empty() {
        return Ok(Vec::new());
    }
    let mut clusters: Vec<KindCluster> = futures_util::future::join_all(list.into_iter().map(
        |(mut cluster, _)| async move {
            cluster.has_kubeconfig = kubeconfig_has_context(&state.kind, &cluster.name).await;
            cluster.host_mem_total_mb = host_memory_total_mb();
            cluster
        },
    ))
    .await;
    clusters.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(clusters)
}

struct ClusterNodeRef {
    id: String,
    role: String,
    running: bool,
}

async fn list_kind_containers_grouped(
    state: &AppState,
) -> Result<Vec<(KindCluster, Vec<ClusterNodeRef>)>, String> {
    // kind targets the bundled engine even when a remote endpoint is active.
    let client = local_client(state).await?;
    // Docker's filter grammar: {"label": ["key"]} = "has this label key".
    let filters: HashMap<String, Vec<String>> =
        HashMap::from([("label".to_string(), vec![CLUSTER_LABEL.to_string()])]);
    let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
        .all(true)
        .filters(&filters)
        .build();

    let containers = client
        .docker()
        .list_containers(Some(opts))
        .await
        .map_err(|e| e.to_string())?;

    let mut map: HashMap<String, (KindCluster, Vec<ClusterNodeRef>)> = HashMap::new();
    for c in containers {
        let labels = c.labels.unwrap_or_default();
        let Some(name) = labels.get(CLUSTER_LABEL).cloned() else {
            continue;
        };
        let running = c
            .state
            .as_ref()
            .map(|s| format!("{:?}", s).to_lowercase())
            .as_deref()
            == Some("running");
        let role = labels
            .get("io.x-k8s.kind.role")
            .cloned()
            .unwrap_or_else(|| "worker".into());
        let entry = map.entry(name.clone()).or_insert_with(|| {
            (
                KindCluster {
                    name: name.clone(),
                    running: false,
                    node_count: 0,
                    running_nodes: 0,
                    created: None,
                    has_kubeconfig: false,
                    uptime_seconds: None,
                    last_started_at: None,
                    pod_count: None,
                    running_pod_count: None,
                    api_ready: None,
                    cpu_percent: None,
                    mem_used_mb: None,
                    host_mem_total_mb: None,
                    disk_size_bytes: None,
                    published_ports: Vec::new(),
                    cpu_quota_m: None,
                    mem_limit_mb: None,
                },
                Vec::new(),
            )
        });
        entry.0.node_count += 1;
        if running {
            entry.0.running_nodes += 1;
            entry.0.running = true;
        }
        let ts = c.created.unwrap_or(0);
        entry.0.created = Some(match entry.0.created {
            Some(prev) if prev > 0 && prev < ts => prev,
            _ if ts > 0 => ts,
            _ => entry.0.created.unwrap_or(0),
        });
        if let Some(id) = c.id {
            entry.1.push(ClusterNodeRef { id, role, running });
        }
    }

    Ok(map.into_values().collect())
}

async fn list_kind_clusters_uncached(state: &AppState) -> Result<Vec<KindCluster>, String> {
    let mut list = list_kind_containers_grouped(state).await?;
    if list.is_empty() {
        return Ok(Vec::new());
    }
    let client = local_client(state).await?;
    // Clusters are enriched concurrently: each one does inspects plus two
    // kubectl execs, and one booting cluster must not delay the others.
    let stats = state.cached_stats.read().await.clone();
    // Never `size=true` over every container here: that walked the RW layer
    // of the whole engine on each 10s poll (a fresh client per pass meant its
    // 60s cache never hit), and right after an image/volume prune the daemon
    // answers it only once the prune releases the layer store, so the
    // cluster list hung behind it. Node sizes come from a background pass.
    let sizes = kind_node_sizes(&client, !list.is_empty()).await;
    futures_util::future::join_all(list.iter_mut().map(|(cluster, nodes)| {
        let client = &client;
        let stats = &stats;
        let sizes = &sizes;
        async move {
            cluster.has_kubeconfig = kubeconfig_has_context(&state.kind, &cluster.name).await;
            enrich_cluster_card(client, cluster, nodes, stats, sizes).await;
        }
    }))
    .await;
    let mut clusters: Vec<KindCluster> = list.into_iter().map(|(c, _)| c).collect();
    clusters.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(clusters)
}

/// Upper bound for one whole cluster-list pass (see `list_kind_clusters_core`).
const LIST_PASS_BUDGET: std::time::Duration = std::time::Duration::from_secs(40);
/// How long a card's kubectl probe may take. The card is a glance: a slow
/// API server reports "not ready" instead of holding every poller (Header,
/// Dashboard, this page) behind the shared list lock for the 30s exec budget.
const CARD_KUBECTL_BUDGET: std::time::Duration = std::time::Duration::from_secs(8);
/// A fresh one-shot `docker stats` waits for two samples; cap it per node.
const CARD_STATS_BUDGET: std::time::Duration = std::time::Duration::from_secs(4);
/// Each pass makes dockerd walk the node containers' RW layers; the card's
/// disk figure barely moves, so a few minutes is plenty (60s kept dockerd
/// busy while the Kubernetes page was open).
const NODE_SIZES_TTL: std::time::Duration = std::time::Duration::from_secs(300);
/// Bounds the background size pass itself, so a wedged daemon can't leave
/// the refresh flag set forever.
const NODE_SIZES_BUDGET: std::time::Duration = std::time::Duration::from_secs(120);

/// Backoff after a failed/timed-out node-size walk so a busy daemon isn't
/// re-walked on every 10s poll.
const NODE_SIZES_ERR_BACKOFF: std::time::Duration = std::time::Duration::from_secs(60);

type NodeSizes = HashMap<String, u64>;
#[derive(Default)]
struct NodeSizesState {
    last_ok: Option<std::time::Instant>,
    last_err: Option<std::time::Instant>,
    sizes: NodeSizes,
}
static NODE_SIZES: std::sync::Mutex<Option<NodeSizesState>> = std::sync::Mutex::new(None);
static NODE_SIZES_REFRESHING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

struct ResetFlagOnDrop(&'static std::sync::atomic::AtomicBool);

impl Drop for ResetFlagOnDrop {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::Release);
    }
}

/// RW-layer sizes of kind node containers only, stale-while-revalidate: the
/// list never waits on the size walk. A stale or missing entry starts one
/// background refresh and the card shows the last known size meanwhile.
async fn kind_node_sizes(
    client: &crate::docker::client::DockerClient,
    has_clusters: bool,
) -> NodeSizes {
    use std::sync::atomic::Ordering;
    if !has_clusters {
        return NodeSizes::new();
    }
    let (fresh, last) = {
        let guard = NODE_SIZES.lock().unwrap_or_else(|e| e.into_inner());
        match &*guard {
            Some(st) => {
                let ok_fresh = st.last_ok.is_some_and(|ts| ts.elapsed() < NODE_SIZES_TTL);
                let err_backoff = st
                    .last_err
                    .is_some_and(|ts| ts.elapsed() < NODE_SIZES_ERR_BACKOFF);
                (ok_fresh || err_backoff, st.sizes.clone())
            }
            None => (false, NodeSizes::new()),
        }
    };
    if !fresh && !NODE_SIZES_REFRESHING.swap(true, Ordering::AcqRel) {
        let client = client.clone();
        crate::runtime::spawn(async move {
            let _reset_guard = ResetFlagOnDrop(&NODE_SIZES_REFRESHING);
            let filters: HashMap<String, Vec<String>> =
                HashMap::from([("label".to_string(), vec![CLUSTER_LABEL.to_string()])]);
            let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
                .all(true)
                .size(true)
                .filters(&filters)
                .build();
            let pass = tokio::time::timeout(
                NODE_SIZES_BUDGET,
                client.docker().list_containers(Some(opts)),
            )
            .await;
            if let Ok(Ok(list)) = pass {
                if list.is_empty() {
                    let mut guard = NODE_SIZES.lock().unwrap_or_else(|e| e.into_inner());
                    *guard = Some(NodeSizesState {
                        last_ok: Some(std::time::Instant::now()),
                        last_err: None,
                        sizes: NodeSizes::new(),
                    });
                    return;
                }
                // The RW layer is tiny: images, snapshots and container logs
                // live in the node's containerd state dir on the host (the
                // d_type bind mount), so that dir is what "disk" must count.
                let entries: Vec<(String, u64, Option<std::path::PathBuf>)> = list
                    .into_iter()
                    .filter_map(|c| {
                        let id = c.id?;
                        let rw = c.size_rw.unwrap_or(0).max(0) as u64;
                        let cluster = c.labels.as_ref().and_then(|l| l.get(CLUSTER_LABEL)).cloned();
                        let state_dir = cluster.and_then(|name| {
                            c.mounts.iter().flatten().find_map(|m| {
                                if m.destination.as_deref() != Some("/var/lib/containerd") {
                                    return None;
                                }
                                let src = m.source.as_deref()?;
                                state_dir_from_mount(src, &name).map(|_| std::path::PathBuf::from(src))
                            })
                        });
                        Some((id, rw, state_dir))
                    })
                    .collect();
                let map: NodeSizes = tokio::task::spawn_blocking(move || {
                    entries
                        .into_iter()
                        .map(|(id, rw, dir)| (id, rw + dir.as_deref().map(dir_allocated_bytes).unwrap_or(0)))
                        .collect()
                })
                .await
                .unwrap_or_default();
                let mut guard = NODE_SIZES.lock().unwrap_or_else(|e| e.into_inner());
                *guard = Some(NodeSizesState {
                    last_ok: Some(std::time::Instant::now()),
                    last_err: None,
                    sizes: map,
                });
            } else {
                let mut guard = NODE_SIZES.lock().unwrap_or_else(|e| e.into_inner());
                let st = guard.get_or_insert_with(NodeSizesState::default);
                st.last_err = Some(std::time::Instant::now());
            }
        });
    }
    last
}

/// Bytes allocated on disk under `root` (like `du -s`): symlinks are not
/// followed, other filesystems are skipped, and entries the host user may not
/// read (subuid-owned dirs inside image layers) are left out instead of
/// failing the whole walk.
fn dir_allocated_bytes(root: &std::path::Path) -> u64 {
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = std::fs::symlink_metadata(root) else {
        return 0;
    };
    if meta.file_type().is_symlink() {
        return 0;
    }
    let dev = meta.dev();
    let mut seen_inodes = std::collections::HashSet::new();
    let mut total = meta.blocks() * 512;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else { continue };
        for entry in read.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let Ok(m) = entry.metadata() else { continue };
            if m.dev() != dev {
                continue;
            }
            // Hard links (shared snapshot files) are counted once.
            if m.nlink() > 1 && !m.is_dir() && !seen_inodes.insert(m.ino()) {
                continue;
            }
            total += m.blocks() * 512;
            if m.is_dir() {
                stack.push(entry.path());
            }
        }
    }
    total
}

/// Runs a card kubectl query with the short card budget.
async fn card_kubectl(
    client: &crate::docker::client::DockerClient,
    node: &str,
    args: &[&str],
) -> Option<String> {
    let mut cmd = vec![
        "kubectl".to_string(),
        "--kubeconfig=/etc/kubernetes/admin.conf".to_string(),
        "--request-timeout=6s".to_string(),
    ];
    cmd.extend(args.iter().map(|a| a.to_string()));
    tokio::time::timeout(CARD_KUBECTL_BUDGET, client.exec_capture(node, cmd))
        .await
        .ok()?
        .ok()
}

/// Fills the card-level monitoring fields (uptime, pods, live resource usage)
/// of a running cluster from node inspect data, one-shot docker stats, and a
/// single `kubectl get pods` exec. Best-effort: any failure leaves fields
/// `None` so the list still renders without the stats.
async fn enrich_cluster_card(
    client: &crate::docker::client::DockerClient,
    cluster: &mut KindCluster,
    nodes: &[ClusterNodeRef],
    cached_stats: &HashMap<String, crate::docker::models::ContainerStats>,
    sizes: &HashMap<String, u64>,
) {
    // The Overview tile reports memory as a share of the host, mirroring the
    // CPU tile's `% of host`; read it even when the cluster is stopped so the
    // number is available as soon as it starts.
    cluster.host_mem_total_mb = host_memory_total_mb();

    if nodes.is_empty() {
        return;
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // Uptime = now - oldest StartedAt among running nodes; caps from HostConfig.
    let mut started_times: Vec<i64> = Vec::new();
    let mut last_end_times: Vec<i64> = Vec::new();
    let mut cpu_quota_m = 0u64;
    let mut mem_limit_bytes = 0i64;
    let mut disk_size_bytes = 0u64;
    let mut published_ports: Vec<PublishedPort> = Vec::new();
    // Nodes are inspected concurrently; a multi-node cluster paid one
    // round-trip per node in series on every poll.
    let inspected = futures_util::future::join_all(nodes.iter().map(|n| async move {
        let id = n.id.as_str();
        let details = client
            .docker()
            .inspect_container(
                id,
                None::<bollard::query_parameters::InspectContainerOptions>,
            )
            .await
            .ok();
        (id, details)
    }))
    .await;
    for (id, details) in inspected {
        let Some(details) = details else {
            continue;
        };
        // Inspect without `size=true` never carries SizeRw; the 60s-cached
        // size pass does, without walking the node's layer on every poll.
        let full_id = details.id.clone().unwrap_or_else(|| id.to_string());
        if let Some(bytes) = sizes.get(&full_id).copied().or_else(|| {
            sizes.iter().find(|(k, _)| k.starts_with(id)).map(|(_, v)| *v)
        }) {
            disk_size_bytes += bytes;
        }
        if let Some(ports) = details
            .network_settings
            .as_ref()
            .and_then(|ns| ns.ports.as_ref())
        {
            for (container_spec, bindings) in ports {
                let Some(bindings) = bindings else { continue };
                let (c_port, proto) = match container_spec.split_once('/') {
                    Some((p, pr)) => (p.parse::<u16>().unwrap_or(0), pr.to_string()),
                    None => (container_spec.parse::<u16>().unwrap_or(0), "tcp".to_string()),
                };
                for b in bindings {
                    let host_port = b
                        .host_port
                        .as_deref()
                        .and_then(|p| p.parse::<u16>().ok())
                        .unwrap_or(0);
                    let host_ip = b.host_ip.clone().unwrap_or_default();
                    if host_port > 0 || c_port > 0 {
                        published_ports.push(PublishedPort {
                            host_ip,
                            host_port,
                            container_port: c_port,
                            protocol: proto.clone(),
                        });
                    }
                }
            }
        }
        let Some(state) = details.state else {
            continue;
        };
        if state.running.unwrap_or(false) {
            if let Some(started) = state.started_at.as_deref().and_then(parse_docker_ts) {
                started_times.push(started);
            }
        } else if let Some(finished) = state.finished_at.as_deref().and_then(parse_docker_ts) {
            last_end_times.push(finished);
        }
        if let Some(host) = details.host_config {
            if let Some(q) = host.cpu_quota.filter(|q| *q > 0) {
                cpu_quota_m += (q / 100) as u64;
            }
            if let Some(m) = host.memory.filter(|m| *m > 0) {
                mem_limit_bytes += m;
            }
        }
    }
    if disk_size_bytes > 0 {
        cluster.disk_size_bytes = Some(disk_size_bytes);
    }
    published_ports.sort_by_key(|p| (p.host_port, p.container_port, p.protocol.clone()));
    published_ports.dedup();
    cluster.published_ports = published_ports;
    if let Some(&oldest) = started_times.iter().min() {
        cluster.last_started_at = Some(oldest);
        cluster.uptime_seconds = Some((now - oldest).max(0));
    } else if let Some(&latest_end) = last_end_times.iter().max() {
        // Stopped cluster: surface when it last ran (latest node finish time).
        cluster.last_started_at = Some(latest_end);
    }
    if cpu_quota_m > 0 {
        cluster.cpu_quota_m = Some(cpu_quota_m);
    }
    if mem_limit_bytes > 0 {
        cluster.mem_limit_mb = Some(mem_limit_bytes as f64 / (1024.0 * 1024.0));
    }

    if !cluster.running {
        return;
    }

    // Live usage: one-shot docker stats per node, summed (CPU as % of host).
    let mut cpu_pct = 0.0f64;
    let mut mem_mb = 0.0f64;
    let mut any_stats = false;
    let samples = futures_util::future::join_all(nodes.iter().map(|n| async move {
        let id = n.id.as_str();
        // The background monitor already samples every running container
        // (with a correct CPU delta); only fall back to a fresh sample when
        // it has not caught up with a node yet.
        let cached = cached_stats
            .get(id)
            .or_else(|| cached_stats.iter().find(|(k, _)| k.starts_with(id)).map(|(_, v)| v))
            .cloned();
        match cached {
            Some(s) => Some(s),
            None => tokio::time::timeout(CARD_STATS_BUDGET, client.container_stats(id))
                .await
                .ok()
                .and_then(Result::ok),
        }
    }))
    .await;
    for s in samples.into_iter().flatten() {
        cpu_pct += s.cpu_percent;
        mem_mb += s.mem_usage as f64 / (1024.0 * 1024.0);
        any_stats = true;
    }
    if any_stats {
        cluster.cpu_percent = Some(cpu_pct);
        cluster.mem_used_mb = Some(mem_mb);
    }

    // Pod counts and /readyz via a running control-plane node's bundled kubectl,
    // asked together: in series a slow API server cost both budgets.
    if let Some(cp) = nodes
        .iter()
        .find(|n| n.running && n.role == "control-plane")
        .map(|n| n.id.as_str())
    {
        let (pods, ready) = tokio::join!(
            card_kubectl(client, cp, &["get", "pods", "-A", "--no-headers"]),
            card_kubectl(client, cp, &["get", "--raw", "/readyz"]),
        );
        if let Some(out) = pods {
            let (total, running) = count_pods(&out);
            cluster.pod_count = Some(total);
            cluster.running_pod_count = Some(running);
        }
        // API not answering (still booting or unhealthy) — Detail must stay shut.
        cluster.api_ready = Some(ready.is_some());
    } else {
        cluster.api_ready = Some(false);
    }
}

/// Total physical memory of the host in MiB, from `/proc/meminfo`.
///
/// `None` off Linux (or on an unreadable `/proc`), which the UI renders as
/// "n/a" rather than inventing a denominator.
fn host_memory_total_mb() -> Option<f64> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kib: f64 = text.lines().find_map(|line| {
        let rest = line.strip_prefix("MemTotal:")?;
        rest.split_whitespace().next()?.parse().ok()
    })?;
    (kib > 0.0).then(|| kib / 1024.0)
}

/// Parses Docker's RFC3339 timestamps ("2026-10-20T01:02:03.123456789Z").
/// Docker's zero value ("0001-01-01T00:00:00Z", i.e. never started/stopped)
/// yields `None`.
fn parse_docker_ts(ts: &str) -> Option<i64> {
    let t = chrono::DateTime::parse_from_rfc3339(ts).ok()?.timestamp();
    (t > 0).then_some(t)
}

/// Counts pods in `kubectl get pods -A --no-headers` output: (total, running).
/// Status is the 4th whitespace-separated column (NS NAME READY STATUS ...).
fn count_pods(out: &str) -> (u32, u32) {
    let mut total = 0u32;
    let mut running = 0u32;
    for line in out.lines() {
        if line.trim().is_empty() {
            continue;
        }
        total += 1;
        if line.split_whitespace().nth(3) == Some("Running") {
            running += 1;
        }
    }
    (total, running)
}

#[cfg(test)]
mod cluster_card_tests {
    use super::*;

    #[test]
    fn kind_version_rejects_path_tricks() {
        assert!(valid_kind_version("0.27.0"));
        assert!(valid_kind_version("v0.27.0"));
        assert!(valid_kind_version("v0.28.0-alpha.1"));
        assert!(!valid_kind_version("../../etc"));
        assert!(!valid_kind_version("0.27.0/../x"));
        assert!(!valid_kind_version("0.27"));
        assert!(!valid_kind_version(""));
    }

    #[test]
    fn kubectl_queries_get_a_request_timeout() {
        assert_eq!(kubectl_request_timeout(&["get", "pods"]), Some("--request-timeout=25s"));
        assert_eq!(kubectl_request_timeout(&["patch", "node", "x"]), Some("--request-timeout=60s"));
        assert_eq!(kubectl_request_timeout(&["exec", "-n", "a", "p"]), None);
        assert_eq!(kubectl_request_timeout(&["drain", "n", "--timeout=120s"]), None);
        assert!(apply_file_script("/tmp/a.yaml").contains("--kubeconfig=/etc/kubernetes/admin.conf"));
        assert!(apply_file_script("/tmp/a.yaml").contains("--request-timeout=60s"));
        assert!(apply_file_script("/tmp/a.yaml").contains(" apply -f "));
        assert!(apply_file_script("/tmp/a.yaml").contains("rm -f"));
    }

    #[test]
    fn parse_docker_ts_reads_rfc3339_and_rejects_zero_or_garbage() {
        assert_eq!(parse_docker_ts("1970-01-01T00:00:10Z"), Some(10));
        assert_eq!(parse_docker_ts("1970-01-01T00:00:10.500Z"), Some(10));
        assert_eq!(parse_docker_ts("0001-01-01T00:00:00Z"), None);
        assert_eq!(parse_docker_ts(""), None);
        assert_eq!(parse_docker_ts("not-a-date"), None);
    }

    #[test]
    fn count_pods_tallies_total_and_running() {
        let out = "default       nginx-abc     1/1     Running   0          2m\n\
                   kube-system   coredns-xyz   1/1     Running   0          5m\n\
                   default       job-1         0/1     Completed 0          1m\n\
                   default       pending-1     0/1     Pending   0          1m\n\n";
        assert_eq!(count_pods(out), (4, 2));
        assert_eq!(count_pods(""), (0, 0));
    }
}

/// Distinct cluster names currently known to the engine — same label query as
/// [`list_kind_clusters`] but without the per-cluster kubeconfig probe, so the
/// tray's periodic refresh stays cheap.
pub async fn count_kind_clusters(state: &AppState) -> Result<usize, String> {
    let client = local_client(state).await?;
    let filters: HashMap<String, Vec<String>> =
        HashMap::from([("label".to_string(), vec![CLUSTER_LABEL.to_string()])]);
    let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
        .all(true)
        .filters(&filters)
        .build();
    let containers = client
        .docker()
        .list_containers(Some(opts))
        .await
        .map_err(|e| e.to_string())?;
    let mut names: std::collections::HashSet<String> = std::collections::HashSet::new();
    for c in containers {
        if let Some(n) = c.labels.as_ref().and_then(|l| l.get(CLUSTER_LABEL)) {
            names.insert(n.clone());
        }
    }
    Ok(names.len())
}

/// Builds a kind `Command` wired to this app's isolated layout and engine.
pub(crate) fn kind_command(paths: &KindPaths, docker_host: &str) -> Command {
    let mut cmd = Command::new(paths.binary());
    // Keep kubeconfig inside the app dir — never `~/.kube/config`.
    cmd.env("KUBECONFIG", &paths.kubeconfig);
    // Point kind at the engine this app manages (isolated from any host
    // docker context the user may have).
    if !docker_host.is_empty() {
        cmd.env("DOCKER_HOST", docker_host);
    }
    cmd.stdin(Stdio::null());
    cmd.kill_on_drop(true);
    cmd
}

/// Streams a kind subprocess's combined output, echoing each line to `event`.
///
/// `app` is optional so the MCP server (which has no window) can run the same
/// code paths: without an `AppHandle` the output is read and discarded instead
/// of being emitted to the frontend.
pub(crate) async fn run_kind_streaming(
    paths: &KindPaths,
    docker_host: &str,
    args: &[&str],
    app: Option<&AppHandle>,
    event: &str,
) -> Result<(), String> {
    let mut cmd = kind_command(paths, docker_host);
    cmd.args(args);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!(
                "kind binary not found at {} — install kind first",
                paths.binary().display()
            )
        } else {
            format!("failed to run kind: {e}")
        }
    })?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    fn spawn_line_reader<R>(
        pipe: R,
        app: Option<AppHandle>,
        event: String,
    ) -> tokio::task::JoinHandle<Vec<String>>
    where
        R: tokio::io::AsyncRead + Unpin + Send + 'static,
    {
        tokio::spawn(async move {
            let mut lines = BufReader::new(pipe).lines();
            let mut tail: std::collections::VecDeque<String> = Default::default();
            // kind prints its `ERROR: …` summary and then kubeadm's whole
            // output plus a Go stack trace, so the summary is long gone from
            // the tail by the time kind exits. Keep it aside.
            let mut summary: Option<String> = None;
            while let Ok(Some(raw)) = lines.next_line().await {
                let Some(line) = clean_kind_line(&raw) else {
                    continue;
                };
                if let Some(app) = &app {
                    let _ = app.emit(&event, serde_json::json!({ "line": line }));
                }
                if summary.is_none() && line.starts_with("ERROR:") {
                    summary = Some(line.clone());
                }
                if tail.len() == KIND_ERROR_TAIL {
                    tail.pop_front();
                }
                tail.push_back(line);
            }
            let mut tail: Vec<String> = tail.into();
            tail.extend(summary);
            tail
        })
    }

    let mut readers: Vec<tokio::task::JoinHandle<Vec<String>>> = Vec::new();
    if let Some(out) = stdout {
        readers.push(spawn_line_reader(out, app.cloned(), event.to_string()));
    }
    if let Some(err) = stderr {
        readers.push(spawn_line_reader(err, app.cloned(), event.to_string()));
    }

    // A hung kind (stuck image pull, wedged daemon) used to hold the create /
    // delete flow, and its per-cluster busy state, forever. Cluster creation
    // pulls a ~1 GB node image, so the budget is generous.
    const KIND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30 * 60);
    let status = match tokio::time::timeout(KIND_TIMEOUT, child.wait()).await {
        Ok(r) => r.map_err(|e| format!("wait kind: {e}"))?,
        Err(_) => {
            let _ = child.kill().await;
            for r in readers {
                r.abort();
            }
            return Err(format!(
                "kind {} did not finish within {} minutes and was stopped",
                args.first().copied().unwrap_or(""),
                KIND_TIMEOUT.as_secs() / 60
            ));
        }
    };
    let mut output_tail = Vec::new();
    for r in readers {
        if let Ok(lines) = r.await {
            output_tail.extend(lines);
        }
    }

    if status.success() {
        Ok(())
    } else {
        // "exited with 1" alone told the user nothing; kind prints the cause
        // (port in use, image pull failure…) as its last lines.
        let detail = output_tail
            .iter()
            .rev()
            .find(|l| l.starts_with("ERROR:"))
            .or_else(|| {
                output_tail
                    .iter()
                    .rev()
                    .find(|l| l.contains("ERROR") || l.contains("error") || l.contains("failed"))
            })
            .or_else(|| output_tail.last())
            .map(|l| format!(": {l}"))
            .unwrap_or_default();
        Err(format!(
            "kind {} exited with {}{detail}",
            args.first().copied().unwrap_or(""),
            status.code().unwrap_or(-1)
        ))
    }
}

/// Lines of kind output kept for the error message of a failed run.
const KIND_ERROR_TAIL: usize = 20;

/// One kind output line as the UI should show it: spinner redraws (`\r`)
/// collapsed to their final frame, ANSI colour codes removed, blank lines
/// dropped. kind uses a TTY-style spinner when it thinks it may, and the raw
/// frames showed up as garbled duplicates in the progress log.
pub(crate) fn clean_kind_line(raw: &str) -> Option<String> {
    let last = raw.rsplit('\r').find(|s| !s.trim().is_empty()).unwrap_or("");
    let mut out = String::with_capacity(last.len());
    let mut chars = last.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                // CSI: parameters/intermediates until a final byte @..~
                for n in chars.by_ref() {
                    if ('@'..='~').contains(&n) {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    let out = out.trim_end().to_string();
    (!out.trim().is_empty()).then_some(out)
}

/// kind always rides this app's bundled engine (kubeconfig points at the
/// engine host's localhost API port, which only resolves when kind runs here —
/// never through a remote endpoint).
pub(crate) fn docker_host_for(state: &AppState) -> String {
    format!("unix://{}", state.engine.socket().display())
}

pub(crate) async fn local_client(
    state: &AppState,
) -> Result<crate::docker::client::DockerClient, String> {
    state.get_local_client().await
}

#[tauri::command]
pub async fn create_kind_cluster(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    name: String,
    image: Option<String>,
    nodes: Option<u32>,
    spec: Option<super::kind_spec::ClusterSpec>,
    config: Option<String>,
) -> Result<(), String> {
    let spec = spec.unwrap_or_else(|| super::kind_spec::ClusterSpec::simple(image, nodes));
    create_kind_cluster_core(&state, Some(&app), name, spec, config).await
}

/// App-free core of [`create_kind_cluster`], shared with the MCP server: with
/// no `AppHandle` the progress lines are dropped instead of emitted.
pub(crate) async fn create_kind_cluster_core(
    state: &AppState,
    app: Option<&AppHandle>,
    name: String,
    spec: super::kind_spec::ClusterSpec,
    raw_config: Option<String>,
) -> Result<(), String> {
    use super::kind_spec::{config_uses_registry, finalize_config, spec_to_yaml, validate_spec};
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("Cluster name is required".into());
    }
    check_cluster_name(&name)?;
    let host = docker_host_for(state);
    let paths = &state.kind;
    if !paths.is_installed() {
        return Err("kind is not installed yet".into());
    }

    let _busy = ClusterBusy::claim(&name)?;
    // Snapshot, restore and clone of this name use their own lock; both must
    // be free, or the cleanup of one operation wipes the other's state.
    let _snapshot_busy = super::kind_snapshots::claim_busy(&name)?;
    // A failed create cleans up after itself below; that must never touch a
    // cluster that already existed under this name.
    // An engine hiccup here must abort: treating "could not count" as zero
    // would let the failure cleanup below delete a cluster that exists.
    if count_cluster_nodes(state, &name)
        .await
        .map_err(|e| format!("Could not check for an existing cluster '{name}': {e}"))?
        > 0
    {
        return Err(format!("A cluster named '{name}' already exists"));
    }

    // The wizard's spec, or a config the user edited in the preview. Either
    // way it is finalized again below, which forces in the state mounts and
    // the API port, so an edit cannot drop them.
    let raw_config = raw_config.filter(|c| !c.trim().is_empty());
    let custom_yaml = raw_config.is_some();
    let user_config = match &raw_config {
        Some(text) => text.clone(),
        None => {
            let errors = validate_spec(&spec, |p| std::path::Path::new(p).exists());
            if !errors.is_empty() {
                return Err(errors.join("; "));
            }
            spec_to_yaml(&spec)
        }
    };
    let registry = if custom_yaml {
        config_uses_registry(&user_config)
    } else {
        spec.local_registry || config_uses_registry(&user_config)
    };
    // Dry run: node count and published host ports, before touching disk.
    let probe = finalize_config(&user_config, |i| format!("/probe/node{i}"), None, registry)?;
    let taken_by_kind = super::kind_access::kind_published_ports(state).await;
    for port in &probe.host_ports {
        if taken_by_kind.contains(port) {
            return Err(format!("Host port {port} is already published by another cluster"));
        }
        if !super::kind_access::host_port_is_free(*port) {
            return Err(format!("Host port {port} is already in use on this machine"));
        }
    }
    if registry {
        super::kind_registry::ensure_registry_core(state).await?;
    }

    let dtype_root = crate::docker::engine::dtype_compat_root().ok_or_else(|| {
        "no d_type-capable directory is available for the kind node containerd state".to_string()
    })?;
    let cluster_state = dtype_root.join("kind-nodes").join(&name);
    // No node of this name exists (checked above), so anything here is the
    // containerd state of an earlier cluster that was not cleaned up. Booting
    // on it makes kubelet restart stale static pods and `kubeadm init` time
    // out, so it has to go — and if it cannot, refuse instead.
    if cluster_state.exists() {
        remove_state_dir(&cluster_state).map_err(|e| {
            format!(
                "Leftover node state from an earlier '{name}' cluster could not be removed ({e}). \
                 Delete {} and try again.",
                cluster_state.display()
            )
        })?;
    }
    for i in 0..probe.nodes {
        let node_state = cluster_state.join(format!("node{i}"));
        std::fs::create_dir_all(&node_state)
            .map_err(|e| format!("cannot create {}: {e}", node_state.display()))?;
        // Rootless engines may map the node's root to a subuid; 0777 keeps
        // the mount writable either way, and the parent dirs stay private.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&node_state, std::fs::Permissions::from_mode(0o777));
        }
    }
    let config_path = cluster_config_path(paths, &name)
        .ok_or_else(|| "kind data directory is unavailable".to_string())?;
    // A fixed API port the host can reach (kind's random one lands in the
    // range the engine's network never forwards — see `kind_access`).
    let bound = super::kind_access::kind_published_ports(state).await;
    let state_for = |i: usize| cluster_state.join(format!("node{i}")).display().to_string();
    let api_port = super::kind_access::write_config_with(paths, &config_path, &bound, |port| {
        finalize_config(&user_config, state_for, port, registry).map(|f| f.yaml)
    });
    let api_port = match api_port {
        Ok(p) => p,
        Err(e) => {
            cleanup_cluster_state(&name, &[]);
            return Err(e);
        }
    };
    if let Some(p) = api_port {
        emit_kind_progress(
            app,
            serde_json::json!({ "action": "create", "name": name, "line": format!("API server on 127.0.0.1:{p}") }),
        );
    }

    // The node layout lives in the config file now (`--config` conflicts with
    // `--nodes`/`--image`); `--wait` is CLI-only, so keep it as a flag.
    let args: Vec<String> = vec![
        "create".into(),
        "cluster".into(),
        "--name".into(),
        name.clone(),
        "--config".into(),
        config_path.display().to_string(),
        "--wait".into(),
        "120s".into(),
    ];
    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();

    emit_kind_progress(
        app,
        serde_json::json!({ "action": "create", "name": name, "line": format!("Creating cluster {name}…") }),
    );
    let result = run_kind_streaming(paths, &host, &arg_refs, app, "kind-progress")
        .await
        .map_err(|e| format!("create cluster '{name}' failed: {e}"));
    if result.is_ok() {
        // Creation "succeeds" as soon as kind exits 0; the cluster is usable
        // because the create command waits for nodes by default.
        if let Some(app) = app {
            crate::tray::notify_kind_event(app, true, &name);
        }
        // kind ships nodes with on-failure:1 — pin them so a later engine
        // start cannot resurrect a cluster the user stopped.
        let _ = enforce_kind_restart_policy(state).await;
        if registry {
            emit_kind_progress(
                app,
                serde_json::json!({ "action": "create", "name": name, "line": "Connecting the local registry…" }),
            );
            if let Err(e) = super::kind_registry::wire_cluster_core(state, &name).await {
                emit_kind_progress(
                    app,
                    serde_json::json!({ "action": "create", "name": name, "line": format!("Local registry: {e}") }),
                );
            }
        }
    } else {
        // kind removes its nodes on a clean failure, but not when it was
        // killed on timeout, and never the node state dirs (image layers,
        // often gigabytes) or the config file written above.
        if delete_cluster_containers(state, &name).await.is_ok() {
            cleanup_cluster_state(&name, &[]);
        }
        let _ = std::fs::remove_file(&config_path);
    }
    invalidate_kind_clusters_cache().await;
    result
}

/// Number of node containers carrying this cluster's label.
async fn count_cluster_nodes(state: &AppState, name: &str) -> Result<usize, String> {
    let client = local_client(state).await?;
    let mut filters = HashMap::new();
    filters.insert("label".to_string(), vec![format!("{CLUSTER_LABEL}={name}")]);
    let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
        .all(true)
        .filters(&filters)
        .build();
    client
        .docker()
        .list_containers(Some(opts))
        .await
        .map(|v| v.len())
        .map_err(|e| e.to_string())
}

/// Per-cluster single flight: a create and a delete (or two creates) of one
/// name used to interleave, and the failure cleanup of one could wipe the
/// state of the other.
pub(crate) struct ClusterBusy(String);

fn busy_clusters() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static BUSY: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    BUSY.get_or_init(Default::default)
}

impl ClusterBusy {
    pub(crate) fn claim(name: &str) -> Result<Self, String> {
        let mut set = busy_clusters().lock().map_err(|_| "kind state lock poisoned".to_string())?;
        if !set.insert(name.to_string()) {
            return Err(format!("Another operation on cluster '{name}' is still running"));
        }
        Ok(Self(name.to_string()))
    }
}

impl Drop for ClusterBusy {
    fn drop(&mut self) {
        if let Ok(mut set) = busy_clusters().lock() {
            set.remove(&self.0);
        }
    }
}

/// Path of the generated per-cluster kind config.
fn cluster_config_path(paths: &KindPaths, name: &str) -> Option<std::path::PathBuf> {
    paths
        .kubeconfig
        .parent()
        .map(|d| d.join(format!("cluster-config-{name}.yaml")))
}

/// Emits a `kind-progress` line when there is a window to emit to; the MCP
/// server runs the same cores without one.
fn emit_kind_progress(app: Option<&AppHandle>, payload: serde_json::Value) {
    if let Some(app) = app {
        let _ = app.emit("kind-progress", payload);
    }
}

#[tauri::command]
pub async fn delete_kind_cluster(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    name: String,
) -> Result<(), String> {
    delete_kind_cluster_core(&state, Some(&app), name).await
}

/// App-free core of [`delete_kind_cluster`].
pub(crate) async fn delete_kind_cluster_core(
    state: &AppState,
    app: Option<&AppHandle>,
    name: String,
) -> Result<(), String> {
    let name = name.trim().to_string();
    check_cluster_name(&name)?;
    let _busy = ClusterBusy::claim(&name)?;
    let _snapshot_busy = super::kind_snapshots::claim_busy(&name)?;
    super::kind_portforward::stop_cluster_forwards(&name);
    super::kind_watch::forget_cluster(&name);
    super::k8s_tools::forget_cluster_kubeconfig(state, &name);
    let host = docker_host_for(state);
    let paths = &state.kind;
    if let Some(cfg) = cluster_config_path(paths, &name) {
        let _ = std::fs::remove_file(cfg);
    }
    let mounted = cluster_state_dirs(state, &name).await;
    if !paths.is_installed() {
        // Fall back to removing the node containers directly so a stale
        // cluster can still be cleaned up without the binary.
        let result = delete_cluster_containers(state, &name).await;
        if result.is_ok() {
            if let Some(app) = app {
                crate::tray::notify_kind_event(app, false, &name);
            }
            cleanup_cluster_state(&name, &mounted);
            forget_cluster_leftovers(state, &name).await;
            invalidate_kind_clusters_cache().await;
        }
        return result;
    }
    emit_kind_progress(
        app,
        serde_json::json!({ "action": "delete", "name": name, "line": format!("Deleting cluster {name}…") }),
    );
    let args = ["delete", "cluster", "--name", name.as_str()];
    let result = run_kind_streaming(paths, &host, &args, app, "kind-progress").await;
    if result.is_ok() {
        if let Some(app) = app {
            crate::tray::notify_kind_event(app, false, &name);
        }
        cleanup_cluster_state(&name, &mounted);
        forget_cluster_leftovers(state, &name).await;
        invalidate_kind_clusters_cache().await;
    }
    result
}

/// What the app keeps about a cluster outside the engine: add-on states and
/// the saved prefs (auto-start, node caps, tags). Without this a deleted
/// cluster stays on the auto-start list and a new one with the same name
/// inherits its settings.
async fn forget_cluster_leftovers(state: &AppState, name: &str) {
    super::kind_addons::forget_cluster(name);
    super::kind_portforward::forget_cluster_forwards(name).await;
    let _ = super::kind_addons::purge_cluster_ingress_routes(state, name).await;
    let had_prefs = state.config.read().await.kind_cluster_prefs.contains_key(name);
    if had_prefs {
        let name = name.to_string();
        if let Err(e) = state
            .update_config(move |c| {
                c.kind_cluster_prefs.remove(&name);
                Ok(())
            })
            .await
        {
            tracing::warn!("could not drop saved prefs of deleted cluster: {e}");
        }
    }
}

/// Cluster names reach `kind` arguments and filesystem paths, so they are
/// held to kind's own shape: lowercase letters, digits, '-' and '.', starting
/// with a letter or digit, never `..`.
pub(crate) fn check_cluster_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Cluster name is required".into());
    }
    let first_ok = name.chars().next().is_some_and(|c| c.is_ascii_alphanumeric());
    let chars_ok = name
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.');
    if !first_ok || !chars_ok || name.contains("..") || name.len() > 50 {
        return Err(
            "Cluster name must start with a letter or digit and contain only lowercase letters, digits, '-' and '.'"
                .into(),
        );
    }
    Ok(())
}

/// Removes the d_type-compat bind-mount dirs a created cluster left behind.
/// Best-effort: image layers can be gigabytes, and a failure here must not
/// fail the delete itself (the containers are already gone).
///
/// `mounted` are the state dirs the node containers actually used (see
/// [`cluster_state_dirs`]): a cluster created before the app was renamed
/// keeps its state under the legacy data dir, not the current compat root.
/// Removes one node's containerd state dir — only when `dir` really is a
/// `…/kind-nodes/<cluster>/node<N>` path (never the cluster's whole dir).
pub(crate) fn remove_node_state(cluster: &str, dir: &std::path::Path) {
    if check_cluster_name(cluster).is_err() {
        return;
    }
    // `state_dir_from_mount` validates the node path and yields its cluster
    // dir; only the node dir itself is removed here.
    if state_dir_from_mount(&dir.to_string_lossy(), cluster).is_none() {
        tracing::warn!("refusing to remove unexpected node state path {}", dir.display());
        return;
    }
    if dir.is_dir() {
        if let Err(e) = remove_state_dir(dir) {
            tracing::warn!("could not clean kind node state {}: {e}", dir.display());
        }
    }
}

pub(crate) fn cleanup_cluster_state(name: &str, mounted: &[std::path::PathBuf]) {
    // The name becomes a path component of a recursive delete: `..` or `.`
    // would have wiped the engine's compat root or every cluster's state.
    if check_cluster_name(name).is_err() {
        return;
    }
    let mut dirs: Vec<std::path::PathBuf> = mounted.to_vec();
    if let Some(root) = crate::docker::engine::dtype_compat_root() {
        dirs.push(root.join("kind-nodes").join(name));
    }
    dirs.sort();
    dirs.dedup();
    for dir in dirs {
        if dir.is_dir() {
            if let Err(e) = remove_state_dir(&dir) {
                tracing::warn!("could not clean kind node state {}: {e}", dir.display());
            }
        }
    }
}

/// The per-cluster state dir (`…/kind-nodes/<name>`) behind a node's
/// `/var/lib/containerd` bind mount, or `None` for any other source. The
/// strict shape check matters: the result is deleted recursively, so a
/// hand-edited mount must never point this at an arbitrary directory.
fn state_dir_from_mount(source: &str, name: &str) -> Option<std::path::PathBuf> {
    let node = std::path::Path::new(source);
    if !node.is_absolute()
        || node.components().any(|c| !matches!(c, std::path::Component::RootDir | std::path::Component::Normal(_)))
    {
        return None;
    }
    let leaf = node.file_name()?.to_str()?;
    let idx = leaf.strip_prefix("node")?;
    if idx.is_empty() || !idx.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let cluster = node.parent()?;
    if cluster.file_name()?.to_str()? != name {
        return None;
    }
    let kind_nodes = cluster.parent()?;
    if kind_nodes.file_name()?.to_str()? != "kind-nodes" {
        return None;
    }
    Some(cluster.to_path_buf())
}

/// State dirs mounted into this cluster's node containers. Read before the
/// nodes are deleted; empty when the engine cannot be asked.
pub(crate) async fn cluster_state_dirs(state: &AppState, name: &str) -> Vec<std::path::PathBuf> {
    let Ok(client) = local_client(state).await else {
        return Vec::new();
    };
    let mut filters = HashMap::new();
    filters.insert("label".to_string(), vec![format!("{CLUSTER_LABEL}={name}")]);
    let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
        .all(true)
        .filters(&filters)
        .build();
    let Ok(containers) = client.docker().list_containers(Some(opts)).await else {
        return Vec::new();
    };
    let mut dirs: Vec<std::path::PathBuf> = containers
        .iter()
        .flat_map(|c| c.mounts.iter().flatten())
        .filter(|m| m.destination.as_deref() == Some("/var/lib/containerd"))
        .filter_map(|m| state_dir_from_mount(m.source.as_deref()?, name))
        .collect();
    dirs.sort();
    dirs.dedup();
    dirs
}

/// Deletes a node's containerd state dir. A plain recursive delete is not
/// enough: overlayfs leaves `work/work` dirs with mode 000, and image layers
/// hold files owned by the rootless engine's subuids, which the host user
/// cannot unlink. Both are removable as root of a user namespace mapped like
/// the engine's (`unshare --map-auto --map-root-user`, uid 0 → us, 1.. →
/// subuids), so that is the fallback.
pub(crate) fn remove_state_dir(dir: &std::path::Path) -> Result<(), String> {
    let first = match std::fs::remove_dir_all(dir) {
        Ok(()) => return Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => e,
    };
    let out = std::process::Command::new("unshare")
        .args(["--map-auto", "--map-root-user", "rm", "-rf", "--one-file-system", "--"])
        .arg(dir)
        .stdin(std::process::Stdio::null())
        .output();
    match out {
        Ok(_) if !dir.exists() => Ok(()),
        Ok(o) => Err(format!(
            "{first}; user-namespace delete failed: {}",
            String::from_utf8_lossy(&o.stderr).trim()
        )),
        Err(e) => Err(format!("{first}; unshare is unavailable: {e}")),
    }
}

/// A `kind-nodes/<cluster>` state dir no container mounts any more.
#[derive(Debug, Clone, serde::Serialize)]
pub struct OrphanState {
    pub path: String,
    pub cluster: String,
    /// Bytes readable by the host user (files owned by subuids may be
    /// unreadable, so this is a lower bound when `partial`).
    pub size: u64,
    pub partial: bool,
}

/// Every compat root kind node state may live under: the current app dir,
/// the pre-rename `docker-manager` dir and the `/tmp` fallback.
fn kind_state_roots() -> Vec<std::path::PathBuf> {
    let home = dirs::home_dir().unwrap_or_default();
    let mut roots = vec![
        home.join(".local/share").join(crate::migrate::APP_DIR).join("dtype-compat"),
        home.join(".local/share/docker-manager/dtype-compat"),
        std::path::PathBuf::from("/tmp").join(crate::migrate::DTYPE_COMPAT_DIR),
    ];
    if let Some(r) = crate::docker::engine::dtype_compat_root() {
        roots.push(r);
    }
    roots.sort();
    roots.dedup();
    roots.into_iter().map(|r| r.join("kind-nodes")).filter(|r| r.is_dir()).collect()
}

/// A dir this young may belong to a cluster being created right now.
const ORPHAN_MIN_AGE: std::time::Duration = std::time::Duration::from_secs(15 * 60);

/// State dirs not mounted by any container (running or not) and not named
/// after a cluster that still has nodes.
async fn find_orphan_states(state: &AppState) -> Result<Vec<(std::path::PathBuf, String)>, String> {
    let client = local_client(state).await?;
    let opts = bollard::query_parameters::ListContainersOptionsBuilder::default().all(true).build();
    let containers = client.docker().list_containers(Some(opts)).await.map_err(|e| e.to_string())?;
    let mounted: Vec<std::path::PathBuf> = containers
        .iter()
        .flat_map(|c| c.mounts.iter().flatten())
        .filter_map(|m| m.source.as_deref().map(std::path::PathBuf::from))
        .collect();
    let live: Vec<String> = containers
        .iter()
        .filter_map(|c| c.labels.as_ref()?.get(CLUSTER_LABEL).cloned())
        .collect();
    let mut out = Vec::new();
    for root in kind_state_roots() {
        let Ok(entries) = std::fs::read_dir(&root) else { continue };
        for e in entries.flatten() {
            let path = e.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else { continue };
            if !e.file_type().map(|t| t.is_dir()).unwrap_or(false) || check_cluster_name(&name).is_err() {
                continue;
            }
            if live.contains(&name) || mounted.iter().any(|m| m.starts_with(&path)) {
                continue;
            }
            let young = e
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_none_or(|age| age < ORPHAN_MIN_AGE);
            if !young {
                out.push((path, name));
            }
        }
    }
    Ok(out)
}

/// Kind node state left behind by clusters that no longer exist.
#[tauri::command]
pub async fn kind_orphan_states(state: State<'_, Arc<AppState>>) -> Result<Vec<OrphanState>, String> {
    kind_orphan_states_core(&state).await
}

pub(crate) async fn kind_orphan_states_core(state: &AppState) -> Result<Vec<OrphanState>, String> {
    let found = find_orphan_states(state).await?;
    tokio::task::spawn_blocking(move || {
        found
            .into_iter()
            .map(|(path, cluster)| {
                let (size, partial) = match crate::fsutil::dir_size(&path) {
                    Ok(d) => (d.bytes, d.restricted_dirs > 0),
                    Err(_) => (0, true),
                };
                OrphanState { path: path.display().to_string(), cluster, size, partial }
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

/// Deletes the given orphan state dirs. Each is checked again first, so a
/// path that became used (or was never an orphan) is refused, not deleted.
#[tauri::command]
pub async fn kind_clean_orphan_states(
    state: State<'_, Arc<AppState>>,
    paths: Vec<String>,
) -> Result<u32, String> {
    kind_clean_orphan_states_core(&state, paths).await
}

pub(crate) async fn kind_clean_orphan_states_core(
    state: &AppState,
    paths: Vec<String>,
) -> Result<u32, String> {
    let initial = find_orphan_states(state).await?;
    let initial_matches: Vec<(std::path::PathBuf, String)> = initial
        .into_iter()
        .filter(|(p, _)| paths.iter().any(|w| std::path::Path::new(w) == p))
        .collect();
    if initial_matches.len() != paths.len() {
        return Err("some of these folders are no longer unused; refresh the list".into());
    }
    let mut lock_names: Vec<String> = initial_matches.iter().map(|(_, c)| c.clone()).collect();
    lock_names.sort();
    lock_names.dedup();
    let mut _cluster_busies = Vec::with_capacity(lock_names.len());
    for name in &lock_names {
        _cluster_busies.push(ClusterBusy::claim(name)?);
    }
    let mut _snap_busies = Vec::with_capacity(lock_names.len());
    for name in &lock_names {
        _snap_busies.push(super::kind_snapshots::claim_busy(name)?);
    }

    // Re-check under ClusterBusy -> kind_snapshots::Busy so a concurrent
    // create/restore cannot race with the delete.
    let orphans = find_orphan_states(state).await?;
    let wanted: Vec<std::path::PathBuf> = orphans
        .into_iter()
        .map(|(p, _)| p)
        .filter(|p| paths.iter().any(|w| std::path::Path::new(w) == p))
        .collect();
    if wanted.len() != paths.len() {
        return Err("some of these folders are no longer unused; refresh the list".into());
    }
    tokio::task::spawn_blocking(move || {
        let mut n = 0;
        for p in wanted {
            remove_state_dir(&p)?;
            n += 1;
        }
        Ok(n)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) async fn delete_cluster_containers(state: &AppState, name: &str) -> Result<(), String> {
    let client = local_client(state).await?;
    let mut filters = HashMap::new();
    // {"label": ["key=value"]} narrows to this cluster's node containers.
    filters.insert("label".to_string(), vec![format!("{CLUSTER_LABEL}={name}")]);
    let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
        .all(true)
        .filters(&filters)
        .build();
    let containers = client
        .docker()
        .list_containers(Some(opts))
        .await
        .map_err(|e| e.to_string())?;
    let mut failed = Vec::new();
    for c in containers {
        if let Some(id) = c.id {
            let removed = client
                .docker()
                .remove_container(
                    &id,
                    Some(
                        bollard::query_parameters::RemoveContainerOptionsBuilder::default()
                            .force(true)
                            .v(true)
                            .build(),
                    ),
                )
                .await;
            match removed {
                Ok(()) => {}
                // Already gone (a concurrent delete, or kind removed it first).
                Err(bollard::errors::Error::DockerResponseServerError { status_code: 404, .. }) => {}
                Err(e) => failed.push(format!("{}: {e}", &id[..id.len().min(12)])),
            }
        }
    }
    // Callers delete the node state dirs next: doing that while a node
    // container still bind-mounts them would corrupt its containerd.
    if failed.is_empty() {
        Ok(())
    } else {
        Err(format!("could not remove node container(s): {}", failed.join("; ")))
    }
}

/// Starts every node container of a cluster. kind has no native start/stop —
/// nodes are plain containers, so this drives them directly.
#[tauri::command]
pub async fn start_kind_cluster(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    name: String,
) -> Result<(), String> {
    set_cluster_power(Some(&app), &state, &name, true).await?;
    super::kind_portforward::restore_cluster_forwards(state.inner().clone(), name.trim().to_string());
    Ok(())
}

/// Stops every node container of a cluster (state persists; Start resumes it).
#[tauri::command]
pub async fn stop_kind_cluster(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    name: String,
) -> Result<(), String> {
    set_cluster_power(Some(&app), &state, &name, false).await
}

pub(crate) async fn set_cluster_power(
    app: Option<&AppHandle>,
    state: &AppState,
    name: &str,
    start: bool,
) -> Result<(), String> {
    let name = name.trim();
    check_cluster_name(name)?;
    let _busy = ClusterBusy::claim(name)?;
    let _snapshot_busy = super::kind_snapshots::claim_busy(name)?;
    set_cluster_power_unlocked(app, state, name, start).await
}

/// Power control for callers that already hold `ClusterBusy` (and
/// `kind_snapshots::Busy` where applicable).
pub(crate) async fn set_cluster_power_unlocked(
    app: Option<&AppHandle>,
    state: &AppState,
    name: &str,
    start: bool,
) -> Result<(), String> {
    let name = name.trim();
    check_cluster_name(name)?;
    if !start {
        super::kind_portforward::stop_cluster_forwards(name);
    }
    if start {
        // Re-apply the cluster's per-node caps so a resumed cluster starts
        // under the same limits (docker keeps them across stop/start, but a
        // user may have edited prefs while the cluster was down).
        let prefs = state
            .config
            .read()
            .await
            .kind_cluster_prefs
            .get(name)
            .cloned()
            .unwrap_or_default();
        if prefs.node_cpu_m > 0 || prefs.node_memory_mb > 0 {
            if let Err(e) = apply_cluster_limits(state, name, &prefs).await {
                tracing::warn!("could not apply node limits for {name}: {e}");
            }
        }
    }
    let client = local_client(state).await?;
    let mut filters = HashMap::new();
    filters.insert("label".to_string(), vec![format!("{CLUSTER_LABEL}={name}")]);
    let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
        .all(true)
        .filters(&filters)
        .build();
    let mut containers = client
        .docker()
        .list_containers(Some(opts))
        .await
        .map_err(|e| e.to_string())?;
    if containers.is_empty() {
        return Err(format!("No node containers found for cluster '{name}'"));
    }
    // Docker listed nodes in arbitrary order, so workers often booted before
    // the API server they join and sat in back-off. Start the load balancer
    // and control plane first; stop in reverse so workers drain first.
    containers.sort_by_key(|c| {
        let role = c
            .labels
            .as_ref()
            .and_then(|l| l.get("io.x-k8s.kind.role"))
            .map(String::as_str)
            .unwrap_or("worker");
        node_start_rank(role)
    });
    if !start {
        containers.reverse();
    }

    let action = if start { "start" } else { "stop" };
    let verb = if start { "Starting" } else { "Stopping" };
    emit_kind_progress(
        app,
        serde_json::json!({ "action": action, "name": name, "line": format!("{verb} cluster {name}…") }),
    );

    let mut changed = 0usize;
    for c in containers {
        let Some(id) = c.id else { continue };
        let is_running = c
            .state
            .as_ref()
            .map(|s| format!("{:?}", s).to_lowercase())
            .as_deref()
            == Some("running");
        // Docker errors when starting an already-running container (or
        // stopping a stopped one) — only touch nodes in the opposite state.
        if start == is_running {
            continue;
        }
        let mut res = if start {
            client.start_container(&id).await
        } else {
            client.stop_container_with_timeout(&id, Some(30)).await
        };
        // Auto-heal stale network endpoint on startup: if Docker daemon was restarted
        // or killed, kind containers can fail to start with "failed to create endpoint ... on network kind: network ... does not exist"
        // Reconnecting the container to the kind network resolves the stale endpoint.
        if start {
            if let Err(ref e) = res {
                let err_str = e.to_string();
                if err_str.contains("failed to create endpoint") && err_str.contains("on network kind") {
                    tracing::warn!("reconnecting node {id} to kind network due to stale endpoint: {err_str}");
                    // Keep a pinned address (cloned clusters have one).
                    let pinned = client
                        .docker()
                        .inspect_container(&id, None)
                        .await
                        .ok()
                        .and_then(|i| i.network_settings)
                        .and_then(|n| n.networks)
                        .and_then(|mut n| n.remove("kind"))
                        .and_then(|e| e.ipam_config)
                        .filter(|c| c.ipv4_address.as_deref().is_some_and(|a| !a.is_empty()));
                    let _ = client.docker().disconnect_network(
                        "kind",
                        bollard::models::NetworkDisconnectRequest {
                            container: id.clone(),
                            force: Some(true),
                        },
                    ).await;
                    let _ = client.docker().connect_network(
                        "kind",
                        bollard::models::NetworkConnectRequest {
                            container: id.clone(),
                            endpoint_config: pinned.map(|c| bollard::models::EndpointSettings {
                                ipam_config: Some(c),
                                ..Default::default()
                            }),
                        },
                    ).await;
                    res = client.start_container(&id).await;
                }
            }
        }
        if let Err(e) = res {
            return Err(format!("{verb} cluster '{name}' failed: {e}"));
        }
        changed += 1;
    }

    let summary = if changed == 0 {
        format!(
            "Cluster '{name}' is already {}",
            if start { "running" } else { "stopped" }
        )
    } else {
        format!(
            "{} cluster '{name}' complete ({changed} node{})",
            verb,
            if changed == 1 { "" } else { "s" }
        )
    };
    emit_kind_progress(
        app,
        serde_json::json!({ "action": action, "name": name, "line": summary }),
    );
    invalidate_kind_clusters_cache().await;
    if start && changed > 0 {
        super::kind_registry::start_for_cluster(state, name).await;
    }
    Ok(())
}

/// Boot order of a kind node role: lower starts first.
fn node_start_rank(role: &str) -> u8 {
    match role {
        "external-load-balancer" => 0,
        "control-plane" => 1,
        _ => 2,
    }
}

/// Ensures the cluster's context is present in the app-managed kubeconfig and
/// returns that file's path. Uses `kind export kubeconfig` (which MERGES into
/// the file named by KUBECONFIG) instead of stdout + overwrite — overwriting
/// would wipe every other cluster's context from the shared file.
#[tauri::command]
pub async fn get_kind_kubeconfig(
    state: State<'_, Arc<AppState>>,
    name: String,
) -> Result<String, String> {
    get_kind_kubeconfig_core(&state, name).await
}

/// App-free core of [`get_kind_kubeconfig`], shared with the MCP server.
pub(crate) async fn get_kind_kubeconfig_core(
    state: &AppState,
    name: String,
) -> Result<String, String> {
    let name = name.trim().to_string();
    check_cluster_name(&name)?;
    let paths = &state.kind;
    if !paths.is_installed() {
        return Err("kind is not installed yet".into());
    }
    if kubeconfig_has_context(paths, &name).await {
        return Ok(paths.kubeconfig.display().to_string());
    }

    if let Some(parent) = paths.kubeconfig.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create kubeconfig dir: {e}"))?;
    }

    // kind_command pins KUBECONFIG to the app file, so the exported context
    // lands there and nowhere near ~/.kube.
    let host = docker_host_for(state);
    let mut cmd = kind_command(paths, &host);
    cmd.args(["export", "kubeconfig", "--name", &name]);
    let output = tokio::time::timeout(std::time::Duration::from_secs(60), cmd.output())
        .await
        .map_err(|_| "kind export kubeconfig timed out".to_string())?
        .map_err(|e| format!("run kind export kubeconfig: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "kind export kubeconfig failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    if !kubeconfig_has_context(paths, &name).await {
        return Err(format!(
            "kubeconfig context 'kind-{name}' was not written — is the cluster running?"
        ));
    }
    Ok(paths.kubeconfig.display().to_string())
}

async fn kubeconfig_has_context(paths: &KindPaths, name: &str) -> bool {
    tokio::task::spawn_blocking({
        let p = paths.kubeconfig.clone();
        let needle = format!("kind-{name}");
        move || {
            std::fs::read_to_string(&p)
                // Whole-value match: `contains("kind-dev")` also matched
                // `kind-dev2` and skipped exporting dev's context.
                .map(|s| {
                    s.lines().any(|l| {
                        let l = l.trim().trim_start_matches("- ").trim();
                        l.strip_prefix("name:")
                            .map(|v| v.trim().trim_matches('"') == needle)
                            .unwrap_or(false)
                    })
                })
                .unwrap_or(false)
        }
    })
    .await
    .unwrap_or(false)
}

/// Loads a locally-present image into a cluster via `kind load docker-image`.
#[tauri::command]
pub async fn load_image_to_cluster(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    cluster: String,
    image: String,
) -> Result<(), String> {
    load_image_to_cluster_core(&state, Some(&app), cluster, image).await
}

/// App-free core of [`load_image_to_cluster`].
pub(crate) async fn load_image_to_cluster_core(
    state: &AppState,
    app: Option<&AppHandle>,
    cluster: String,
    image: String,
) -> Result<(), String> {
    let cluster = cluster.trim().to_string();
    let image = image.trim().to_string();
    check_cluster_name(&cluster)?;
    if image.is_empty() || image.starts_with('-') {
        return Err("Cluster and a valid image reference are required".into());
    }
    let host = docker_host_for(state);
    let paths = &state.kind;
    if !paths.is_installed() {
        return Err("kind is not installed yet".into());
    }
    emit_kind_progress(
        app,
        serde_json::json!({ "action": "load", "name": cluster, "line": format!("Loading {image} into {cluster}…") }),
    );
    let args = [
        "load",
        "docker-image",
        image.as_str(),
        "--name",
        cluster.as_str(),
    ];
    run_kind_streaming(paths, &host, &args, app, "kind-progress").await
}

/// Applies a Kubernetes manifest to a cluster (`kubectl apply -f <tmp>`).
///
/// Writes the manifest into the control-plane node in 96 KiB chunks via
/// `write_node_file` so large manifests never hit `ARG_MAX`.
pub(crate) async fn apply_yaml_core(
    state: &AppState,
    cluster: &str,
    yaml: &str,
) -> Result<String, String> {
    check_cluster_name(cluster)?;
    if yaml.trim().is_empty() {
        return Err("Manifest yaml is required".into());
    }
    let tmp = format!("/tmp/hsx2dock-apply-{}.yaml", uuid::Uuid::new_v4().simple());
    super::kind_addons::write_node_file(state, cluster, &tmp, yaml.as_bytes()).await?;
    let script = apply_file_script(&tmp);
    forget_kubectl_reads(cluster);
    // Not `kubectl_raw`: that prefixes `kubectl --kubeconfig=…`, which would
    // turn this into `kubectl … sh -c …` and fail every apply.
    let client = local_client(state).await?;
    client
        .exec_capture(
            &control_plane_node(cluster),
            vec!["sh".to_string(), "-c".to_string(), script, "apply".to_string()],
        )
        .await
        .map_err(|e| format!("kubectl apply: {e}"))
}

/// Shell script that applies a staged manifest file with the node's admin
/// kubeconfig and removes the temp file afterward.
fn apply_file_script(path: &str) -> String {
    format!(
        "kubectl --kubeconfig=/etc/kubernetes/admin.conf --request-timeout=60s apply -f '{path}'; rc=$?; rm -f '{path}'; exit $rc"
    )
}

/// `--request-timeout` for a kubectl call, so kubectl gives up on a dead API
/// server before the exec budget does — otherwise the timed-out exec leaves
/// kubectl running inside the node and they pile up. Interactive `exec` and
/// verbs that carry their own `--timeout` are left alone.
fn kubectl_request_timeout(args: &[&str]) -> Option<&'static str> {
    match args.first().copied() {
        Some("exec") | Some("drain") | Some("wait") => None,
        _ if args.iter().any(|a| a.starts_with("--request-timeout")) => None,
        Some("apply" | "delete" | "create" | "replace" | "scale" | "patch" | "rollout"
            | "cordon" | "uncordon" | "label" | "annotate") => Some("--request-timeout=60s"),
        _ => Some("--request-timeout=25s"),
    }
}

// ==================== Cluster monitoring (kubectl inside the control-plane node) ====================
//
// All monitoring rides `docker exec <cluster>-control-plane kubectl …` with the
// node's own admin kubeconfig — no host kubectl, no network exposure. The JSON
// parsing is factored into pure functions so it unit-tests without a cluster.

/// Container name kind gives the control-plane node of `cluster`.
pub(crate) fn control_plane_node(cluster: &str) -> String {
    format!("{cluster}-control-plane")
}

/// Runs `kubectl <args>` inside the cluster's control-plane node, returning stdout.
pub(crate) async fn kubectl_raw(
    state: &AppState,
    cluster: &str,
    args: &[&str],
) -> Result<String, String> {
    check_cluster_name(cluster)?;
    let client = local_client(state).await?;
    let mut cmd = vec![
        "kubectl".to_string(),
        "--kubeconfig=/etc/kubernetes/admin.conf".to_string(),
    ];
    if let Some(flag) = kubectl_request_timeout(args) {
        cmd.push(flag.to_string());
    }
    if !matches!(args.first().copied(), Some("get" | "top" | "version" | "api-resources")) {
        // Anything that may change the cluster drops its cached reads, so the
        // refresh after an action never shows the state from before it.
        forget_kubectl_reads(cluster);
    }
    cmd.extend(args.iter().map(|s| s.to_string()));
    client
        .exec_capture(&control_plane_node(cluster), cmd)
        .await
        .map_err(|e| format!("kubectl {args:?}: {e}"))
}

/// Same as [`kubectl_raw`] but parses stdout as JSON. kubectl warnings can land
/// in the merged exec stream ahead of the payload, so a first failed parse
/// retries from the first `{`/`[`.
pub(crate) async fn kubectl_json(
    state: &AppState,
    cluster: &str,
    args: &[&str],
) -> Result<serde_json::Value, String> {
    let arc = kubectl_json_arc(state, cluster, args).await?;
    Ok(Arc::try_unwrap(arc).unwrap_or_else(|a| (*a).clone()))
}

/// Shared-reference variant of [`kubectl_json`]: cache hits bump an `Arc`
/// refcount without deep-cloning large Kubernetes list payloads.
pub(crate) async fn kubectl_json_arc(
    state: &AppState,
    cluster: &str,
    args: &[&str],
) -> Result<Arc<serde_json::Value>, String> {
    check_cluster_name(cluster)?;
    if args.first().copied() != Some("get") {
        let out = kubectl_raw(state, cluster, args).await?;
        let parsed = tokio::task::spawn_blocking(move || extract_json(&out))
            .await
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("bad kubectl JSON from {args:?}"))?;
        return Ok(Arc::new(parsed));
    }
    // The monitor asks for the same listing from several commands at once
    // (summary and pods both read every pod each tick). Identical reads share
    // one exec: callers queue on a per-key lock and take a fresh result.
    let key = format!("{cluster}\0{}", args.join("\0"));
    let lock = {
        let mut locks = kubectl_read_locks().lock().unwrap_or_else(|e| e.into_inner());
        if locks.len() > 64 {
            let cache = kubectl_read_cache().lock().unwrap_or_else(|e| e.into_inner());
            locks.retain(|k, v| cache.entries.contains_key(k) || Arc::strong_count(v) > 1);
        }
        locks.entry(key.clone()).or_default().clone()
    };
    let _turn = lock.lock().await;
    if let Some(v) = cached_kubectl_read(&key) {
        return Ok(v);
    }
    let gen = kubectl_read_gen(cluster);
    let out = kubectl_raw(state, cluster, args).await?;
    let parsed = Arc::new(
        tokio::task::spawn_blocking(move || extract_json(&out))
            .await
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("bad kubectl JSON from {args:?}"))?,
    );
    let mut cache = kubectl_read_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.entries.retain(|_, (at, _)| at.elapsed() < KUBECTL_READ_TTL * 4);
    if cache.gens.get(cluster).copied().unwrap_or(0) == gen {
        cache.entries.insert(key, (std::time::Instant::now(), Arc::clone(&parsed)));
    }
    Ok(parsed)
}

/// How long one `kubectl get` result serves identical reads.
const KUBECTL_READ_TTL: std::time::Duration = std::time::Duration::from_secs(2);

#[derive(Default)]
struct KubectlReadCache {
    entries: HashMap<String, (std::time::Instant, Arc<serde_json::Value>)>,
    gens: HashMap<String, u64>,
}

fn kubectl_read_cache() -> &'static std::sync::Mutex<KubectlReadCache> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<KubectlReadCache>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn kubectl_read_locks(
) -> &'static std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>> {
    static LOCKS: std::sync::OnceLock<
        std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    > = std::sync::OnceLock::new();
    LOCKS.get_or_init(Default::default)
}

fn kubectl_read_gen(cluster: &str) -> u64 {
    kubectl_read_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .gens
        .get(cluster)
        .copied()
        .unwrap_or(0)
}

fn cached_kubectl_read(key: &str) -> Option<Arc<serde_json::Value>> {
    let cache = kubectl_read_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache
        .entries
        .get(key)
        .filter(|(at, _)| at.elapsed() < KUBECTL_READ_TTL)
        .map(|(_, v)| Arc::clone(v))
}

/// Drops every cached read of `cluster` (after a write, or a delete).
pub(crate) fn forget_kubectl_reads(cluster: &str) {
    let prefix = format!("{cluster}\0");
    {
        let mut cache = kubectl_read_cache().lock().unwrap_or_else(|e| e.into_inner());
        cache.gens.entry(cluster.to_string()).and_modify(|g| *g += 1).or_insert(1);
        cache.entries.retain(|k, _| !k.starts_with(&prefix));
    }
    let mut locks = kubectl_read_locks().lock().unwrap_or_else(|e| e.into_inner());
    locks.retain(|k, v| !k.starts_with(&prefix) || Arc::strong_count(v) > 1);
}

/// Parses `out` as JSON, tolerating leading warning lines.
pub(crate) fn extract_json(out: &str) -> Option<serde_json::Value> {
    let trimmed = out.trim();
    if let Ok(v) = serde_json::from_str(trimmed) {
        return Some(v);
    }
    let start = trimmed.find(['{', '['])?;
    serde_json::from_str(&trimmed[start..]).ok()
}

fn rfc3339_to_epoch(ts: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|d| d.timestamp())
}

/// "250m" → 250.0 · "1500000000n" → 1.5 · "2" → 2000.0 (millicores).
fn cpu_to_millicores(s: &str) -> Option<f64> {
    let s = s.trim();
    if let Some(v) = s.strip_suffix('m') {
        return v.parse().ok();
    }
    if let Some(v) = s.strip_suffix('n') {
        return v.parse::<f64>().ok().map(|v| v / 1e6);
    }
    if let Some(v) = s.strip_suffix('u') {
        return v.parse::<f64>().ok().map(|v| v / 1e3);
    }
    s.parse::<f64>().ok().map(|v| v * 1000.0)
}

/// Kubernetes quantity → bytes. "1927Mi" → 2020…; "2Gi" → 2^31; bare "512" → 512.
fn mem_to_bytes(s: &str) -> Option<u64> {
    let s = s.trim();
    let (num, mult) = if let Some(v) = s.strip_suffix("Ki") {
        (v, 1024f64)
    } else if let Some(v) = s.strip_suffix("Mi") {
        (v, 1024f64.powi(2))
    } else if let Some(v) = s.strip_suffix("Gi") {
        (v, 1024f64.powi(3))
    } else if let Some(v) = s.strip_suffix("Ti") {
        (v, 1024f64.powi(4))
    } else if let Some(v) = s.strip_suffix('G') {
        (v, 1e9)
    } else if let Some(v) = s.strip_suffix('M') {
        (v, 1e6)
    } else if let Some(v) = s.strip_suffix('k') {
        (v, 1e3)
    } else {
        (s, 1.0)
    };
    num.trim().parse::<f64>().ok().map(|v| (v * mult) as u64)
}

// ---- Serialized payloads (camelCase on the wire) ----

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sNodeInfo {
    pub name: String,
    pub ready: bool,
    pub status: String,
    pub roles: Vec<String>,
    pub kubelet_version: String,
    pub os_image: String,
    pub container_runtime: String,
    pub internal_ip: String,
    pub cpu_capacity_m: f64,
    pub mem_capacity_bytes: u64,
    pub pods_capacity: u32,
    /// `spec.unschedulable` — true after `kubectl cordon`.
    pub unschedulable: bool,
    pub created: Option<i64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sPodInfo {
    pub name: String,
    pub namespace: String,
    pub phase: String,
    pub ready_containers: u32,
    pub total_containers: u32,
    pub restarts: u32,
    pub node: String,
    pub images: Vec<String>,
    pub created: Option<i64>,
    pub reason: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sEventInfo {
    #[serde(rename = "type")]
    pub kind: String,
    pub reason: String,
    pub message: String,
    pub object: String,
    pub namespace: String,
    pub count: u32,
    pub last_timestamp: Option<i64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sWorkloadInfo {
    pub kind: String,
    pub name: String,
    pub namespace: String,
    pub ready: u32,
    pub desired: u32,
    pub available: u32,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sNodeMetric {
    pub name: String,
    pub cpu_m: f64,
    pub mem_bytes: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sPodMetric {
    pub namespace: String,
    pub name: String,
    pub cpu_m: f64,
    pub mem_bytes: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sMetrics {
    pub nodes: Vec<K8sNodeMetric>,
    pub pods: Vec<K8sPodMetric>,
    /// Set when `kubectl top` failed (typically: metrics-server not installed).
    pub error: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sClusterSummary {
    pub git_version: String,
    pub platform: String,
    pub ready: bool,
    pub ready_message: Option<String>,
    pub node_count: usize,
    pub ready_nodes: usize,
    pub namespace_count: usize,
    pub pod_running: usize,
    pub pod_pending: usize,
    pub pod_failed: usize,
    pub pod_succeeded: usize,
    /// Failures of individual sub-queries (pods/nodes/ns/…), surfaced in the
    /// UI so a partial summary explains itself instead of showing zeros.
    pub errors: Vec<String>,
}

// ---- Pure parsers (unit-tested) ----

pub(crate) fn parse_nodes(json: &serde_json::Value) -> Vec<K8sNodeInfo> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|n| {
            let meta = n.get("metadata")?;
            let name = meta.get("name")?.as_str()?.to_string();
            let created = meta
                .get("creationTimestamp")
                .and_then(|t| t.as_str())
                .and_then(rfc3339_to_epoch);
            let status = n.get("status")?;
            let kubelet = status.get("nodeInfo")?;
            let conds = status
                .get("conditions")
                .and_then(|c| c.as_array())
                .cloned()
                .unwrap_or_default();
            let ready_cond = conds
                .iter()
                .find(|c| c.get("type").and_then(|t| t.as_str()) == Some("Ready"));
            let ready = ready_cond
                .map(|c| c.get("status").and_then(|s| s.as_str()) == Some("True"))
                .unwrap_or(false);
            let status_str = if ready {
                "Ready".to_string()
            } else {
                ready_cond
                    .and_then(|c| c.get("reason").and_then(|r| r.as_str()))
                    .unwrap_or("NotReady")
                    .to_string()
            };
            let roles: Vec<String> = meta
                .get("labels")
                .and_then(|l| l.as_object())
                .map(|labels| {
                    labels
                        .keys()
                        .filter_map(|k| {
                            k.strip_prefix("node-role.kubernetes.io/").map(|r| {
                                if r.is_empty() {
                                    "worker".to_string()
                                } else {
                                    r.to_string()
                                }
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let cpu_capacity_m = kubelet
                .get("cpuCapacity")
                .and_then(|v| v.as_str())
                .and_then(cpu_to_millicores)
                .unwrap_or(0.0);
            let mem_capacity_bytes = kubelet
                .get("memoryCapacity")
                .and_then(|v| v.as_str())
                .and_then(mem_to_bytes)
                .unwrap_or(0);
            let internal_ip = status
                .get("addresses")
                .and_then(|a| a.as_array())
                .and_then(|arr| {
                    arr.iter()
                        .find(|x| x.get("type").and_then(|t| t.as_str()) == Some("InternalIP"))
                        .and_then(|x| x.get("address"))
                        .and_then(|a| a.as_str())
                })
                .unwrap_or("")
                .to_string();
            Some(K8sNodeInfo {
                name,
                ready,
                status: status_str,
                roles,
                kubelet_version: kubelet
                    .get("kubeletVersion")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                os_image: kubelet
                    .get("osImage")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                container_runtime: kubelet
                    .get("containerRuntimeVersion")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                internal_ip,
                cpu_capacity_m,
                mem_capacity_bytes,
                // kubectl serializes capacity quantities as strings ("110").
                pods_capacity: kubelet
                    .get("podsCapacity")
                    .and_then(|v| {
                        v.as_u64()
                            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
                    })
                    .unwrap_or(0) as u32,
                unschedulable: n
                    .pointer("/spec/unschedulable")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                created,
            })
        })
        .collect()
}

pub(crate) fn parse_pods(json: &serde_json::Value) -> Vec<K8sPodInfo> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|p| {
            let meta = p.get("metadata")?;
            let name = meta.get("name")?.as_str()?.to_string();
            let namespace = meta
                .get("namespace")
                .and_then(|v| v.as_str())
                .unwrap_or("default")
                .to_string();
            let created = meta
                .get("creationTimestamp")
                .and_then(|t| t.as_str())
                .and_then(rfc3339_to_epoch);
            let status = p.get("status")?;
            let phase = status
                .get("phase")
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown")
                .to_string();
            let reason = status
                .get("reason")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let cstatuses = status
                .get("containerStatuses")
                .and_then(|c| c.as_array())
                .cloned()
                .unwrap_or_default();
            let ready_containers = cstatuses
                .iter()
                .filter(|c| c.get("ready").and_then(|r| r.as_bool()) == Some(true))
                .count() as u32;
            let restarts = cstatuses
                .iter()
                .filter_map(|c| c.get("restartCount").and_then(|r| r.as_u64()))
                .sum::<u64>() as u32;
            let mut images: Vec<String> = cstatuses
                .iter()
                .filter_map(|c| {
                    c.get("image")
                        .and_then(|i| i.as_str())
                        .map(|s| s.to_string())
                })
                .collect();
            if images.is_empty() {
                images = p
                    .get("spec")
                    .and_then(|s| s.get("containers"))
                    .and_then(|c| c.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|c| {
                                c.get("image")
                                    .and_then(|i| i.as_str())
                                    .map(|s| s.to_string())
                            })
                            .collect()
                    })
                    .unwrap_or_default();
            }
            let total_containers = p
                .get("spec")
                .and_then(|s| s.get("containers"))
                .and_then(|c| c.as_array())
                .map(|a| a.len() as u32)
                .unwrap_or(images.len() as u32);
            Some(K8sPodInfo {
                name,
                namespace,
                phase,
                ready_containers,
                total_containers,
                restarts,
                node: p
                    .get("spec")
                    .and_then(|s| s.get("nodeName"))
                    .and_then(|n| n.as_str())
                    .unwrap_or("")
                    .to_string(),
                images,
                created,
                reason,
            })
        })
        .collect()
}

pub(crate) fn parse_events(json: &serde_json::Value) -> Vec<K8sEventInfo> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|e| {
            let meta = e.get("metadata")?;
            let obj = e.get("involvedObject")?;
            // Events written through events.k8s.io/v1 (the scheduler, kubelet
            // on newer releases) carry `lastTimestamp: null` and keep the time
            // in `series.lastObservedTime` / `eventTime`. `.get()` returned
            // that JSON null, so the fallbacks never ran and those events
            // showed no time and sorted first.
            let ts_at = |v: Option<&serde_json::Value>| {
                v.and_then(|t| t.as_str()).and_then(rfc3339_to_epoch)
            };
            let last_ts = ts_at(e.get("lastTimestamp"))
                .or_else(|| ts_at(e.get("series").and_then(|s| s.get("lastObservedTime"))))
                .or_else(|| ts_at(e.get("eventTime")))
                .or_else(|| ts_at(e.get("firstTimestamp")))
                .or_else(|| ts_at(meta.get("creationTimestamp")));
            let count = e
                .get("count")
                .and_then(|v| v.as_u64())
                .or_else(|| e.get("series").and_then(|s| s.get("count")).and_then(|v| v.as_u64()))
                .unwrap_or(1) as u32;
            Some(K8sEventInfo {
                kind: e
                    .get("type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Normal")
                    .to_string(),
                reason: e
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                message: e
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                object: format!(
                    "{} {}",
                    obj.get("kind").and_then(|v| v.as_str()).unwrap_or(""),
                    obj.get("name").and_then(|v| v.as_str()).unwrap_or("")
                )
                .trim()
                .to_string(),
                namespace: meta
                    .get("namespace")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                count,
                last_timestamp: last_ts,
            })
        })
        .collect()
}

/// Jobs (`resource = "jobs"`) or CronJobs (`"cronjobs"`) in every namespace,
/// reduced to the fields an agent needs to judge them.
///
/// Returned as JSON rather than a bespoke struct: the two kinds carry
/// different status shapes (completions vs. schedule/last-run), and inventing
/// one struct with half-empty fields would be less useful than the real values.
pub(crate) async fn get_cluster_jobs_core(
    state: &AppState,
    cluster: String,
    resource: &str,
) -> Result<serde_json::Value, String> {
    if !matches!(resource, "jobs" | "cronjobs") {
        return Err(format!("unsupported job resource '{resource}'"));
    }
    let v = kubectl_json_arc(
        state,
        &cluster,
        &["get", resource, "--all-namespaces", "-o", "json"],
    )
    .await?;
    Ok(parse_jobs(&v, resource))
}

fn ts(v: &serde_json::Value, key: &str) -> Option<i64> {
    parse_docker_ts(v.get(key)?.as_str()?)
}

pub(crate) fn parse_jobs(json: &serde_json::Value, resource: &str) -> serde_json::Value {
    let items = json
        .get("items")
        .and_then(|i| i.as_array())
        .cloned()
        .unwrap_or_default();
    let out: Vec<serde_json::Value> = items
        .iter()
        .map(|j| {
            let meta = j.get("metadata").cloned().unwrap_or(serde_json::json!({}));
            let status = j.get("status").cloned().unwrap_or(serde_json::json!({}));
            if resource == "cronjobs" {
                serde_json::json!({
                    "name": meta.get("name").cloned().unwrap_or_default(),
                    "namespace": meta.get("namespace").cloned().unwrap_or_default(),
                    "schedule": j.get("spec").and_then(|s| s.get("schedule")).cloned().unwrap_or_default(),
                    "suspend": j.get("spec").and_then(|s| s.get("suspend")).cloned().unwrap_or(serde_json::json!(false)),
                    "active": status.get("active").and_then(|a| a.as_array()).map(|a| a.len()).unwrap_or(0),
                    "last_schedule": ts(&status, "lastScheduleTime"),
                    "created": ts(&meta, "creationTimestamp"),
                })
            } else {
                let succeeded = status.get("succeeded").and_then(|v| v.as_u64()).unwrap_or(0);
                let completions = j
                    .get("spec")
                    .and_then(|s| s.get("completions"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1);
                let active = status.get("active").and_then(|v| v.as_u64()).unwrap_or(0);
                let failed = status.get("failed").and_then(|v| v.as_u64()).unwrap_or(0);
                let state = if active > 0 {
                    "Running"
                } else if failed > 0 && succeeded < completions {
                    "Failed"
                } else if succeeded >= completions {
                    "Complete"
                } else {
                    "Pending"
                };
                let reason = status
                    .get("conditions")
                    .and_then(|c| c.as_array())
                    .and_then(|c| c.iter().find(|x| x.get("status").and_then(|s| s.as_str()) == Some("True")))
                    .and_then(|x| x.get("reason"))
                    .and_then(|r| r.as_str())
                    .unwrap_or(state);
                serde_json::json!({
                    "name": meta.get("name").cloned().unwrap_or_default(),
                    "namespace": meta.get("namespace").cloned().unwrap_or_default(),
                    "completions": completions,
                    "succeeded": succeeded,
                    "failed": failed,
                    "active": active,
                    "state": reason,
                    "created": ts(&meta, "creationTimestamp"),
                })
            }
        })
        .collect();
    serde_json::Value::Array(out)
}

pub(crate) fn parse_workloads(json: &serde_json::Value) -> Vec<K8sWorkloadInfo> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|w| {
            let meta = w.get("metadata")?;
            Some(K8sWorkloadInfo {
                kind: w
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Unknown")
                    .to_string(),
                name: meta.get("name")?.as_str()?.to_string(),
                namespace: meta
                    .get("namespace")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default")
                    .to_string(),
                ready: w
                    .get("status")
                    .and_then(|s| s.get("readyReplicas"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32,
                desired: w
                    .get("spec")
                    .and_then(|s| s.get("replicas"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32,
                available: w
                    .get("status")
                    .and_then(|s| s.get("availableReplicas"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32,
            })
        })
        .collect()
}

pub(crate) fn parse_node_metrics(json: &serde_json::Value) -> Vec<K8sNodeMetric> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|n| {
            let name = n.get("metadata")?.get("name")?.as_str()?.to_string();
            let usage = n.get("usage")?;
            Some(K8sNodeMetric {
                name,
                cpu_m: usage
                    .get("cpu")
                    .and_then(|v| v.as_str())
                    .and_then(cpu_to_millicores)
                    .unwrap_or(0.0),
                mem_bytes: usage
                    .get("memory")
                    .and_then(|v| v.as_str())
                    .and_then(mem_to_bytes)
                    .unwrap_or(0),
            })
        })
        .collect()
}

pub(crate) fn parse_pod_metrics(json: &serde_json::Value) -> Vec<K8sPodMetric> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|p| {
            let meta = p.get("metadata")?;
            let name = meta.get("name")?.as_str()?.to_string();
            let namespace = meta
                .get("namespace")
                .and_then(|v| v.as_str())
                .unwrap_or("default")
                .to_string();
            let containers = p
                .get("containers")
                .and_then(|c| c.as_array())
                .cloned()
                .unwrap_or_default();
            let mut cpu_m = 0.0;
            let mut mem_bytes = 0u64;
            for c in &containers {
                let Some(usage) = c.get("usage") else {
                    continue;
                };
                cpu_m += usage
                    .get("cpu")
                    .and_then(|v| v.as_str())
                    .and_then(cpu_to_millicores)
                    .unwrap_or(0.0);
                mem_bytes += usage
                    .get("memory")
                    .and_then(|v| v.as_str())
                    .and_then(mem_to_bytes)
                    .unwrap_or(0);
            }
            Some(K8sPodMetric {
                namespace,
                name,
                cpu_m,
                mem_bytes,
            })
        })
        .collect()
}

// ---- Commands ----

/// Interprets `kubectl get --raw /readyz[?verbose]` output.
/// Success = no failing check; accepts plain "ok", verbose `[+]check ok`
/// lines, and bare lines ending in "ok".
fn readyz_verdict(out: &str) -> (bool, Option<String>) {
    let trimmed = out.trim();
    let failed_line = trimmed
        .lines()
        .find(|l| l.trim_start().starts_with("[-]") || l.contains("fail"));
    if let Some(l) = failed_line {
        return (false, Some(l.trim().to_string()));
    }
    let ok = trimmed.starts_with("ok")
        || trimmed.contains("[+]")
        || trimmed.lines().any(|l| l.trim().ends_with(" ok"));
    if ok {
        (true, None)
    } else {
        (
            false,
            Some(
                trimmed
                    .lines()
                    .find(|l| !l.is_empty())
                    .unwrap_or("not ready")
                    .to_string(),
            ),
        )
    }
}

#[tauri::command]
pub async fn get_cluster_nodes(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<Vec<K8sNodeInfo>, String> {
    get_cluster_nodes_core(&state, cluster).await
}

/// App-free core of [`get_cluster_nodes`], shared with the MCP server.
pub(crate) async fn get_cluster_nodes_core(
    state: &AppState,
    cluster: String,
) -> Result<Vec<K8sNodeInfo>, String> {
    let v = kubectl_json_arc(state, &cluster, &["get", "nodes", "-o", "json"]).await?;
    Ok(parse_nodes(&v))
}

/// Cordon (`schedulable = false`) or uncordon a node.
///
/// Patches `spec.unschedulable`, the same field `kubectl cordon/uncordon`
/// writes. Reversible, so it needs no confirmation beyond the button itself.
#[tauri::command]
pub async fn set_node_schedulable(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    node: String,
    schedulable: bool,
) -> Result<(), String> {
    set_node_schedulable_core(&state, cluster, node, schedulable).await
}

/// App-free core of [`set_node_schedulable`], shared with the MCP server.
pub(crate) async fn set_node_schedulable_core(
    state: &AppState,
    cluster: String,
    node: String,
    schedulable: bool,
) -> Result<(), String> {
    let node = node.trim();
    k8s_name_check(node).map_err(|_| "Invalid node name".to_string())?;
    let unschedulable = if schedulable { "false" } else { "true" };
    let patch = format!(r#"{{"spec":{{"unschedulable":{unschedulable}}}}}"#);
    kubectl_raw(
        state,
        &cluster,
        &["patch", "node", node, "--type", "merge", "-p", &patch],
    )
    .await
    .map(|_| ())
}

/// `kubectl drain` — evicts pods and cordons the node.
///
/// The UI asks for confirmation first. DaemonSet pods are ignored and
/// `emptyDir` data is discarded, which matches what "take this kind node out
/// of rotation" means in practice.
#[tauri::command]
pub async fn drain_node(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    node: String,
) -> Result<String, String> {
    drain_node_core(&state, cluster, node).await
}

/// App-free core of [`drain_node`], shared with the MCP server.
pub(crate) async fn drain_node_core(
    state: &AppState,
    cluster: String,
    node: String,
) -> Result<String, String> {
    let node = node.trim();
    k8s_name_check(node).map_err(|_| "Invalid node name".to_string())?;
    kubectl_raw(
        state,
        &cluster,
        &[
            "drain",
            node,
            "--ignore-daemonsets",
            "--delete-emptydir-data",
            "--force",
            "--timeout=120s",
        ],
    )
    .await
}

#[tauri::command]
pub async fn get_cluster_pods(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    namespace: Option<String>,
) -> Result<Vec<K8sPodInfo>, String> {
    get_cluster_pods_core(&state, cluster, namespace).await
}

/// App-free core of [`get_cluster_pods`], shared with the MCP server.
pub(crate) async fn get_cluster_pods_core(
    state: &AppState,
    cluster: String,
    namespace: Option<String>,
) -> Result<Vec<K8sPodInfo>, String> {
    let v = kubectl_json_arc(
        state,
        &cluster,
        &["get", "pods", "--all-namespaces", "-o", "json"],
    )
    .await?;
    let pods = parse_pods(&v);
    Ok(match namespace.filter(|n| !n.is_empty() && n != "all") {
        Some(ns) => pods.into_iter().filter(|p| p.namespace == ns).collect(),
        None => pods,
    })
}

#[tauri::command]
pub async fn get_cluster_events(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<Vec<K8sEventInfo>, String> {
    get_cluster_events_core(&state, cluster).await
}

/// App-free core of [`get_cluster_events`], shared with the MCP server.
pub(crate) async fn get_cluster_events_core(
    state: &AppState,
    cluster: String,
) -> Result<Vec<K8sEventInfo>, String> {
    let v = kubectl_json_arc(
        state,
        &cluster,
        &[
            "get",
            "events",
            "--all-namespaces",
            "--sort-by=.lastTimestamp",
            "-o",
            "json",
        ],
    )
    .await?;
    let mut events = parse_events(&v);
    // kubectl's `--sort-by=.lastTimestamp` puts events with a null
    // lastTimestamp (events.k8s.io writers) first; sort on the resolved time.
    events.sort_by_key(|e| std::cmp::Reverse(e.last_timestamp.unwrap_or(0)));
    Ok(events)
}

#[tauri::command]
pub async fn get_cluster_workloads(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<Vec<K8sWorkloadInfo>, String> {
    get_cluster_workloads_core(&state, cluster).await
}

/// App-free core of [`get_cluster_workloads`], shared with the MCP server.
pub(crate) async fn get_cluster_workloads_core(
    state: &AppState,
    cluster: String,
) -> Result<Vec<K8sWorkloadInfo>, String> {
    let v = kubectl_json_arc(
        state,
        &cluster,
        &[
            "get",
            "deployments,statefulsets,daemonsets",
            "--all-namespaces",
            "-o",
            "json",
        ],
    )
    .await?;
    Ok(parse_workloads(&v))
}

#[tauri::command]
pub async fn get_cluster_metrics(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<K8sMetrics, String> {
    get_cluster_metrics_core(&state, cluster).await
}

/// App-free core of [`get_cluster_metrics`], shared with the MCP server.
pub(crate) async fn get_cluster_metrics_core(
    state: &AppState,
    cluster: String,
) -> Result<K8sMetrics, String> {
    // Both metric queries are best-effort: without metrics-server the API
    // isn't registered, so a failure is data (reported via `error`), not an
    // error. NOTE: `kubectl top` only prints a table — it has no `-o json`
    // flag at all — so asking it for JSON fails even with a healthy
    // metrics-server. The Metrics API returns the same data as real JSON.
    let (nodes_res, pods_res) = tokio::join!(
        kubectl_json_arc(
            state,
            &cluster,
            &["get", "--raw", "/apis/metrics.k8s.io/v1beta1/nodes"],
        ),
        kubectl_json_arc(
            state,
            &cluster,
            &["get", "--raw", "/apis/metrics.k8s.io/v1beta1/pods"],
        ),
    );
    let error = match (&nodes_res, &pods_res) {
        (Err(a), Err(b)) => Some(format!("{a}; {b}")),
        (Err(a), Ok(_)) => Some(a.clone()),
        (Ok(_), Err(b)) => Some(b.clone()),
        _ => None,
    };
    Ok(K8sMetrics {
        nodes: nodes_res
            .as_deref()
            .map(parse_node_metrics)
            .unwrap_or_default(),
        pods: pods_res
            .as_deref()
            .map(parse_pod_metrics)
            .unwrap_or_default(),
        error,
    })
}

#[tauri::command]
pub async fn get_cluster_summary(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<K8sClusterSummary, String> {
    get_cluster_summary_core(&state, cluster).await
}

/// App-free core of [`get_cluster_summary`], shared with the MCP server.
pub(crate) async fn get_cluster_summary_core(
    state: &AppState,
    cluster: String,
) -> Result<K8sClusterSummary, String> {
    let (ver_res, ready_res, pods_res, nodes_res, ns_res) = tokio::join!(
        kubectl_json_arc(state, &cluster, &["version", "-o", "json"]),
        kubectl_raw(state, &cluster, &["get", "--raw", "/readyz?verbose"]),
        kubectl_json_arc(state, &cluster, &["get", "pods", "--all-namespaces", "-o", "json"]),
        kubectl_json_arc(state, &cluster, &["get", "nodes", "-o", "json"]),
        kubectl_json_arc(state, &cluster, &["get", "namespaces", "-o", "json"]),
    );

    let ver = ver_res.unwrap_or_else(|_| Arc::new(serde_json::json!({})));
    let server = ver.get("serverVersion").unwrap_or(&*ver);
    let git_version = server
        .get("gitVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let platform = server
        .get("platform")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    // /readyz is plain text: non-verbose = "ok" or a failure list; verbose
    // = one `[+]check ok` / `[-]check failed: …` line per check.
    let (ready, ready_message) = match ready_res {
        Ok(out) => readyz_verdict(&out),
        Err(e) => (false, Some(e)),
    };

    let mut errors: Vec<String> = Vec::new();
    let pods = match pods_res {
        Ok(v) => parse_pods(&v),
        Err(e) => {
            errors.push(format!("pods: {e}"));
            vec![]
        }
    };
    let (mut pod_running, mut pod_pending, mut pod_failed, mut pod_succeeded) = (0, 0, 0, 0);
    for p in &pods {
        match p.phase.as_str() {
            // A Running pod whose container is crash-looping or cannot pull
            // its image is not healthy, so it counts as failed.
            "Running" if pod_is_broken(p) => pod_failed += 1,
            "Running" => pod_running += 1,
            "Pending" => pod_pending += 1,
            "Failed" => pod_failed += 1,
            "Succeeded" => pod_succeeded += 1,
            _ => {}
        }
    }

    let nodes = match nodes_res {
        Ok(v) => parse_nodes(&v),
        Err(e) => {
            errors.push(format!("nodes: {e}"));
            vec![]
        }
    };
    let ready_nodes = nodes.iter().filter(|n| n.ready).count();

    let namespace_count = match ns_res {
        Ok(v) => v
            .get("items")
            .and_then(|i| i.as_array())
            .map(|a| {
                a.iter()
                    .filter(|n| {
                        n.get("status")
                            .and_then(|s| s.get("phase"))
                            .and_then(|p| p.as_str())
                            == Some("Active")
                    })
                    .count()
            })
            .unwrap_or(0),
        Err(e) => {
            errors.push(format!("namespaces: {e}"));
            0
        }
    };

    Ok(K8sClusterSummary {
        git_version,
        platform,
        ready,
        ready_message,
        node_count: nodes.len(),
        ready_nodes,
        namespace_count,
        pod_running,
        pod_pending,
        pod_failed,
        pod_succeeded,
        errors,
    })
}

/// Where the upstream metrics-server manifest lives.
const METRICS_SERVER_MANIFEST: &str =
    "https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml";

/// One metrics-server pod as the UI reports it.
#[derive(Clone, serde::Serialize)]
pub struct MetricsPodStatus {
    pub name: String,
    pub phase: String,
    pub ready: bool,
    pub restarts: i64,
    /// `state.waiting.reason` / `state.terminated.reason` when the pod is stuck.
    pub reason: Option<String>,
}

/// Real state of metrics-server in a cluster. `installed` is about the
/// deployment existing at all; `top_works` is about `kubectl top` succeeding —
/// they diverge for the first ~minute after install, which is exactly what a
/// `kubectl top`-only heuristic used to get wrong.
#[derive(Clone, serde::Serialize)]
pub struct MetricsServerStatus {
    pub installed: bool,
    pub desired_replicas: i64,
    pub available_replicas: i64,
    pub ready: bool,
    /// True when the container args carry `--kubelet-insecure-tls` (required on
    /// kind, whose kubelet serving certs are self-signed).
    pub kubelet_insecure_tls: bool,
    pub pods: Vec<MetricsPodStatus>,
    pub top_works: bool,
    /// `namespace/name` of the workload backing the metrics API, when found.
    /// The manifest allows a rename, so this is reported rather than assumed.
    pub workload: Option<String>,
    /// True when `v1beta1.metrics.k8s.io` is registered in the cluster. This
    /// alone proves metrics-server is deployed even if its workload uses an
    /// unexpected name/namespace, which a deployment-only probe missed.
    pub apiservice_found: bool,
    /// `Available` condition of that APIService (`None` when not registered).
    pub apiservice_available: Option<bool>,
    /// Human-readable diagnosis when something needs attention.
    pub message: Option<String>,
}

/// True when the deployment's first container already passes `arg`.
fn deployment_has_arg(deployment: &serde_json::Value, arg: &str) -> bool {
    deployment
        .pointer("/spec/template/spec/containers/0/args")
        .and_then(|a| a.as_array())
        .map(|args| args.iter().any(|v| v.as_str() == Some(arg)))
        .unwrap_or(false)
}

fn deployment_available_replicas(deployment: &serde_json::Value) -> i64 {
    deployment
        .pointer("/status/availableReplicas")
        .and_then(|v| v.as_i64())
        .unwrap_or(0)
}

fn deployment_desired_replicas(deployment: &serde_json::Value) -> i64 {
    deployment
        .pointer("/spec/replicas")
        .and_then(|v| v.as_i64())
        .unwrap_or(1)
}

/// Parses `kubectl get pods -n kube-system -l k8s-app=metrics-server -o json`.
fn parse_metrics_pods(json: &serde_json::Value) -> Vec<MetricsPodStatus> {
    json.get("items")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .map(|p| {
                    let status = p.get("status");
                    let cs = status
                        .and_then(|s| s.get("containerStatuses"))
                        .and_then(|c| c.as_array());
                    let ready = cs
                        .map(|list| {
                            !list.is_empty()
                                && list.iter().all(|c| {
                                    c.get("ready").and_then(|r| r.as_bool()).unwrap_or(false)
                                })
                        })
                        .unwrap_or(false);
                    let restarts = cs
                        .map(|list| {
                            list.iter()
                                .filter_map(|c| c.get("restartCount").and_then(|r| r.as_i64()))
                                .sum()
                        })
                        .unwrap_or(0);
                    // A stuck pod explains itself in waiting/terminated.reason
                    // (ImagePullBackOff, CrashLoopBackOff, ...).
                    // Only the first container was read, so a sidecar in
                    // CrashLoopBackOff showed as a healthy-looking pod. A
                    // waiting reason anywhere wins over a terminated one.
                    let reason_at = |ptr: &str| {
                        cs.and_then(|list| {
                            list.iter().find_map(|c| {
                                c.get("state")
                                    .and_then(|s| s.pointer(ptr))
                                    .and_then(|r| r.as_str())
                                    .map(str::to_string)
                            })
                        })
                    };
                    let reason = reason_at("/waiting/reason")
                        .or_else(|| reason_at("/terminated/reason"));
                    MetricsPodStatus {
                        name: p
                            .pointer("/metadata/name")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string(),
                        phase: status
                            .and_then(|s| s.get("phase"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("Unknown")
                            .to_string(),
                        ready,
                        restarts,
                        reason,
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Turns the raw flags into the one sentence the UI shows (or nothing).
///
/// `kubelet_insecure_tls` is `None` when no Deployment was found (an
/// APIService-only install), so the app never claims a flag is missing on a
/// workload it could not inspect.
fn diagnose_metrics(
    installed: bool,
    ready: bool,
    kubelet_insecure_tls: Option<bool>,
    top_works: bool,
    pods: &[MetricsPodStatus],
    apiservice_available: Option<bool>,
) -> Option<String> {
    if !installed {
        return None;
    }
    if let Some(p) = pods
        .iter()
        .find(|p| p.reason.is_some() || p.phase == "Failed")
    {
        let why = p.reason.clone().unwrap_or_else(|| p.phase.clone());
        return Some(format!(
            "metrics-server pod {} is stuck in {why} (restarts: {})",
            p.name, p.restarts
        ));
    }
    if !ready {
        if apiservice_available == Some(false) {
            return Some(
                "metrics-server is deployed but the v1beta1.metrics.k8s.io API service reports unavailable — check the pod below."
                    .to_string(),
            );
        }
        if let Some(p) = pods.iter().find(|p| !p.ready) {
            return Some(format!(
                "metrics-server pod {} is {} — waiting for it to become ready.",
                p.name, p.phase
            ));
        }
        if pods.is_empty() {
            return Some(
                "metrics-server is deployed but has no pod — the workload may be scaled to zero or blocked by scheduling."
                    .to_string(),
            );
        }
        return Some(
            "metrics-server deployment is installed but has no ready replica yet — the pod is still starting."
                .to_string(),
        );
    }
    if kubelet_insecure_tls == Some(false) {
        return Some(
            "metrics-server is running without --kubelet-insecure-tls; kind's self-signed kubelet certs make every scrape fail. Restart the install to patch it."
                .to_string(),
        );
    }
    if !top_works {
        return Some(
            "metrics-server is running — usage data usually shows up within a minute.".to_string(),
        );
    }
    None
}

/// `Available` condition of an APIService object (`None` when missing).
fn apiservice_available_condition(json: &serde_json::Value) -> Option<bool> {
    json.pointer("/status/conditions")
        .and_then(|c| c.as_array())
        .and_then(|conditions| {
            conditions
                .iter()
                .find(|c| c.get("type").and_then(|v| v.as_str()) == Some("Available"))
        })
        .and_then(|c| c.get("status").and_then(|v| v.as_str()))
        .map(|s| s.eq_ignore_ascii_case("true"))
}

/// Turns a Deployment `spec.selector` (with `matchLabels`) or a Service
/// `spec.selector` (a flat map) into a `kubectl -l` argument.
fn selector_arg(selector: &serde_json::Value) -> Option<String> {
    let map = selector
        .get("matchLabels")
        .unwrap_or(selector)
        .as_object()?;
    let mut parts: Vec<String> = map
        .iter()
        .filter_map(|(k, v)| v.as_str().map(|v| format!("{k}={v}")))
        .collect();
    parts.sort();
    (!parts.is_empty()).then(|| parts.join(","))
}

/// Finds a Deployment whose selector equals `selector` in a `get deployments`
/// list. Used when the install uses a name other than `metrics-server`.
fn find_deployment_by_selector(
    list: &serde_json::Value,
    selector: &str,
) -> Option<serde_json::Value> {
    list.get("items")?.as_array()?.iter().find_map(|d| {
        let own = d.pointer("/spec/selector").and_then(selector_arg);
        (own.as_deref() == Some(selector)).then(|| d.clone())
    })
}

/// Selector of the Service behind the metrics APIService, when it exists.
async fn metrics_service_selector(
    state: &AppState,
    cluster: &str,
    namespace: &str,
    service: Option<&str>,
) -> Option<serde_json::Value> {
    let service = service?;
    let svc = kubectl_json_arc(
        state,
        cluster,
        &["get", "service", service, "-n", namespace, "-o", "json"],
    )
    .await
    .ok()?;
    svc.pointer("/spec/selector").cloned()
}

/// Metrics-server pods, trying progressively looser matches so a renamed or
/// re-labelled install is still visible:
/// 1. the workload's own selector;
/// 2. the conventional `k8s-app=metrics-server` label;
/// 3. any pod whose name mentions metrics-server.
async fn metrics_pods(
    state: &AppState,
    cluster: &str,
    namespace: &str,
    selector: Option<&str>,
) -> Vec<MetricsPodStatus> {
    if let Some(selector) = selector {
        if let Ok(v) = kubectl_json_arc(
            state,
            cluster,
            &["get", "pods", "-n", namespace, "-l", selector, "-o", "json"],
        )
        .await
        {
            let pods = parse_metrics_pods(&v);
            if !pods.is_empty() {
                return pods;
            }
        }
    }
    if let Ok(v) = kubectl_json_arc(
        state,
        cluster,
        &[
            "get",
            "pods",
            "-n",
            namespace,
            "-l",
            "k8s-app=metrics-server",
            "-o",
            "json",
        ],
    )
    .await
    {
        let pods = parse_metrics_pods(&v);
        if !pods.is_empty() {
            return pods;
        }
    }
    let Ok(v) = kubectl_json_arc(
        state,
        cluster,
        &["get", "pods", "-n", namespace, "-o", "json"],
    )
    .await
    else {
        return Vec::new();
    };
    let mut pods = parse_metrics_pods(&v);
    pods.retain(|p| p.name.contains("metrics-server"));
    pods
}

/// Reads the real metrics-server state of a cluster.
///
/// Detection is belt-and-braces: a Deployment-only probe reports "not
/// installed" for perfectly valid installs (renamed workload, chart installed
/// under another release name) and for a workload that is deployed but not
/// ready — exactly the case where the UI used to offer to install it again.
///
/// 1. the aggregated APIService (`v1beta1.metrics.k8s.io`) — authoritative
///    registration of the metrics API;
/// 2. the Deployment behind it (classic `kube-system/metrics-server`, else the
///    one matching the APIService's Service selector);
/// 3. its pods, so "starting" and "crash-looping" can be told apart;
/// 4. `kubectl get --raw` — whether usage actually answers yet.
pub(crate) async fn read_metrics_status(
    state: &AppState,
    cluster: &str,
) -> Result<MetricsServerStatus, String> {
    let (apiservice_res, classic_res) = tokio::join!(
        kubectl_json_arc(
            state,
            cluster,
            &["get", "apiservice", "v1beta1.metrics.k8s.io", "-o", "json"],
        ),
        kubectl_json_arc(
            state,
            cluster,
            &[
                "get",
                "deployment",
                "metrics-server",
                "-n",
                "kube-system",
                "-o",
                "json",
            ],
        ),
    );
    let apiservice = apiservice_res.ok();
    let apiservice_found = apiservice.is_some();
    let apiservice_available = apiservice
        .as_deref()
        .and_then(apiservice_available_condition);

    // Namespace/name the APIService points at; Helm installs can move it.
    let service_ns = apiservice
        .as_ref()
        .and_then(|v| v.pointer("/spec/service/namespace"))
        .and_then(|v| v.as_str())
        .unwrap_or("kube-system")
        .to_string();
    let service_name = apiservice
        .as_ref()
        .and_then(|v| v.pointer("/spec/service/name"))
        .and_then(|v| v.as_str())
        .map(str::to_string);

    // 1. Classic manifest name first — cheapest, covers the normal case.
    let mut workload_ns = "kube-system".to_string();
    let mut deployment = classic_res
        .ok()
        .map(|arc| Arc::try_unwrap(arc).unwrap_or_else(|a| (*a).clone()));
    let mut workload = deployment
        .as_ref()
        .map(|_| "kube-system/metrics-server".to_string());

    // 2. Otherwise match the Deployment whose selector backs the Service the
    //    APIService exposes. Labels are more reliable than names.
    if deployment.is_none() && apiservice_found {
        // An APIService-only install lives wherever its Service does.
        workload_ns = service_ns.clone();
        if let Some(selector) =
            metrics_service_selector(state, cluster, &service_ns, service_name.as_deref()).await
        {
            if let Some(want) = selector_arg(&selector) {
                if let Ok(list) = kubectl_json_arc(
                    state,
                    cluster,
                    &[
                        "get",
                        "deployments",
                        "-n",
                        service_ns.as_str(),
                        "-o",
                        "json",
                    ],
                )
                .await
                {
                    if let Some(found) = find_deployment_by_selector(&list, &want) {
                        workload = found
                            .pointer("/metadata/name")
                            .and_then(|v| v.as_str())
                            .map(|name| format!("{service_ns}/{name}"));
                        deployment = Some(found);
                    }
                }
            }
        }
    }

    if !apiservice_found && deployment.is_none() {
        return Ok(MetricsServerStatus {
            installed: false,
            desired_replicas: 0,
            available_replicas: 0,
            ready: false,
            kubelet_insecure_tls: false,
            pods: Vec::new(),
            top_works: false,
            workload: None,
            apiservice_found: false,
            apiservice_available: None,
            message: None,
        });
    }

    // Pods: prefer the workload's own selector, then the conventional label,
    // then a name scan so a custom-labelled install is still visible.
    let selector = deployment
        .as_ref()
        .and_then(|d| d.pointer("/spec/selector"))
        .and_then(selector_arg);
    let (pods, top_works_res) = tokio::join!(
        metrics_pods(state, cluster, &workload_ns, selector.as_deref()),
        kubectl_json_arc(
            state,
            cluster,
            &["get", "--raw", "/apis/metrics.k8s.io/v1beta1/nodes"],
        ),
    );
    let top_works = top_works_res.is_ok();

    let desired_replicas = deployment
        .as_ref()
        .map(deployment_desired_replicas)
        .unwrap_or(0);
    let available_replicas = deployment
        .as_ref()
        .map(deployment_available_replicas)
        .unwrap_or(0);
    let deployment_ready = desired_replicas > 0 && available_replicas >= desired_replicas;
    // The APIService is what actually serves usage; trust it when it answers,
    // otherwise require the workload to be available.
    let ready = match apiservice_available {
        Some(true) => true,
        // The APIService is what serves usage: if it reports unavailable, the
        // deployment's replica count is not enough to call this ready.
        Some(false) => false,
        None => deployment_ready,
    };
    // `None` when no Deployment was found: the flag cannot be judged for an
    // APIService-only install, and claiming it is missing would be wrong.
    let kubelet_insecure_tls = deployment
        .as_ref()
        .map(|d| deployment_has_arg(d, "--kubelet-insecure-tls"));
    let message = diagnose_metrics(
        true,
        ready,
        kubelet_insecure_tls,
        top_works,
        &pods,
        apiservice_available,
    );

    Ok(MetricsServerStatus {
        installed: true,
        desired_replicas,
        available_replicas,
        ready,
        kubelet_insecure_tls: kubelet_insecure_tls.unwrap_or(false),
        pods,
        top_works,
        workload,
        apiservice_found,
        apiservice_available,
        message,
    })
}

/// Real metrics-server state — lets the UI show "installed but starting",
/// "installed but broken", or "working" instead of only "no usage numbers".
#[tauri::command]
pub async fn metrics_server_status(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<MetricsServerStatus, String> {
    metrics_server_status_core(&state, cluster).await
}

/// App-free core of [`metrics_server_status`], shared with the MCP server.
pub(crate) async fn metrics_server_status_core(
    state: &AppState,
    cluster: String,
) -> Result<MetricsServerStatus, String> {
    read_metrics_status(state, &cluster).await
}

/// Installs metrics-server the way kind needs it: upstream manifest, the
/// `--kubelet-insecure-tls` flag kind's self-signed kubelets require, a wait
/// for the rollout, then a bounded wait until `kubectl top` actually answers.
/// Idempotent — running it again on an existing install repairs/updates it.
#[tauri::command]
pub async fn install_metrics_server(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<MetricsServerStatus, String> {
    install_metrics_server_core(&state, cluster).await
}

/// App-free core of [`install_metrics_server`], shared with the MCP server.
pub(crate) async fn install_metrics_server_core(
    state: &AppState,
    cluster: String,
) -> Result<MetricsServerStatus, String> {
    // Two installs (UI button + MCP, or a double click) raced on the patch
    // below and could append the kubelet flag twice.
    static INSTALLING: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    let _one = INSTALLING
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .try_lock()
        .map_err(|_| "metrics-server is already being installed".to_string())?;
    kubectl_raw(state, &cluster, &["apply", "-f", METRICS_SERVER_MANIFEST]).await?;

    // Only patch when the flag is missing: a second `add` would append a
    // duplicate argument on every re-install.
    let deployment = kubectl_json_arc(
        state,
        &cluster,
        &[
            "get",
            "deployment",
            "metrics-server",
            "-n",
            "kube-system",
            "-o",
            "json",
        ],
    )
    .await?;
    if !deployment_has_arg(&deployment, "--kubelet-insecure-tls") {
        kubectl_raw(
            state,
            &cluster,
            &[
                "patch",
                "deployment",
                "metrics-server",
                "-n",
                "kube-system",
                "--type=json",
                "-p",
                r#"[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]"#,
            ],
        )
        .await?;
    }

    // Bounded wait for the rollout; a timeout is not fatal — the status read
    // below reports whatever actually happened (ImagePullBackOff, slow pull…).
    let _ = kubectl_raw(
        state,
        &cluster,
        &[
            "rollout",
            "status",
            "deployment/metrics-server",
            "-n",
            "kube-system",
            "--timeout=150s",
        ],
    )
    .await;

    // metrics-server needs one scrape cycle before the Metrics API answers.
    for _ in 0..12 {
        if kubectl_json_arc(
            state,
            &cluster,
            &["get", "--raw", "/apis/metrics.k8s.io/v1beta1/nodes"],
        )
        .await
        .is_ok()
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    }

    read_metrics_status(state, &cluster).await
}

/// Shells probed, in order, when opening a pod terminal. Absolute paths only —
/// some images have no `PATH` entries but do have `/bin/sh`.
const POD_SHELL_CANDIDATES: &[&str] = &["/bin/sh", "/bin/bash", "/bin/ash", "/busybox/sh"];

/// Detects which shell (if any) exists inside a pod container, by running each
/// candidate with `-c true`. Returns the first working path, or `None` for
/// images with no shell at all (distroless), which is what produced
/// `exec: "sh": executable file not found in $PATH`.
#[tauri::command]
pub async fn detect_pod_shell(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    namespace: String,
    name: String,
    container: Option<String>,
) -> Result<Option<String>, String> {
    k8s_name_check(&name)?;
    k8s_name_check(&namespace)?;
    if let Some(c) = container.as_deref().filter(|s| !s.is_empty()) {
        k8s_name_check(c)?;
    }

    for shell in POD_SHELL_CANDIDATES {
        let mut args: Vec<&str> = vec!["exec", "-n", &namespace, &name];
        if let Some(c) = container.as_deref().filter(|s| !s.is_empty()) {
            args.extend(["-c", c]);
        }
        args.extend(["--", shell, "-c", "true"]);
        if kubectl_raw(&state, &cluster, &args).await.is_ok() {
            return Ok(Some((*shell).to_string()));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod metrics_status_tests {
    use super::*;
    use serde_json::json;

    fn deployment(args: &[&str], available: i64) -> serde_json::Value {
        json!({
            "spec": { "replicas": 1, "template": { "spec": { "containers": [
                { "args": args }
            ] } } },
            "status": { "availableReplicas": available }
        })
    }

    #[test]
    fn deployment_args_detected_without_duplicates() {
        let d = deployment(&["--kubelet-insecure-tls"], 1);
        assert!(deployment_has_arg(&d, "--kubelet-insecure-tls"));
        let d = deployment(&["--metric-resolution=15s"], 1);
        assert!(!deployment_has_arg(&d, "--kubelet-insecure-tls"));
        // Missing args array must not panic.
        assert!(!deployment_has_arg(&json!({}), "--kubelet-insecure-tls"));
    }

    #[test]
    fn replicas_are_read_from_status_and_spec() {
        assert_eq!(deployment_available_replicas(&deployment(&[], 1)), 1);
        assert_eq!(deployment_available_replicas(&deployment(&[], 0)), 0);
        assert_eq!(deployment_desired_replicas(&deployment(&[], 1)), 1);
        assert_eq!(deployment_desired_replicas(&json!({})), 1);
    }

    #[test]
    fn pod_reason_comes_from_any_stuck_container() {
        let json = serde_json::json!({
            "items": [{
                "metadata": { "name": "web" },
                "status": {
                    "phase": "Running",
                    "containerStatuses": [
                        { "ready": true, "restartCount": 0, "state": { "running": {} } },
                        { "ready": false, "restartCount": 7,
                          "state": { "waiting": { "reason": "CrashLoopBackOff" } } }
                    ]
                }
            }]
        });
        let parsed = parse_metrics_pods(&json);
        assert_eq!(parsed[0].reason.as_deref(), Some("CrashLoopBackOff"));
        assert_eq!(parsed[0].restarts, 7);
    }

    #[test]
    fn pod_status_captures_ready_state_restarts_and_reason() {
        let pods = json!({ "items": [
            { "metadata": { "name": "ms-1" },
              "status": {
                "phase": "Running",
                "containerStatuses": [
                  { "ready": false, "restartCount": 4,
                    "state": { "waiting": { "reason": "CrashLoopBackOff" } } }
                ]
              } }
        ]});
        let parsed = parse_metrics_pods(&pods);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].name, "ms-1");
        assert!(!parsed[0].ready);
        assert_eq!(parsed[0].restarts, 4);
        assert_eq!(parsed[0].reason.as_deref(), Some("CrashLoopBackOff"));
        assert!(parse_metrics_pods(&json!({})).is_empty());
    }

    #[test]
    fn diagnosis_prefers_the_most_actionable_problem() {
        // Not installed → nothing to say (the UI offers Install).
        assert_eq!(
            diagnose_metrics(false, false, Some(false), false, &[], None),
            None
        );
        // A stuck pod explains itself first.
        let stuck = vec![MetricsPodStatus {
            name: "ms".into(),
            phase: "Pending".into(),
            ready: false,
            restarts: 0,
            reason: Some("ImagePullBackOff".into()),
        }];
        let msg = diagnose_metrics(true, false, Some(false), false, &stuck, None).unwrap();
        assert!(msg.contains("ImagePullBackOff"));
        // Installed, not ready, no pod → never says "install it again".
        let msg = diagnose_metrics(true, false, Some(false), false, &[], None).unwrap();
        assert!(msg.contains("no pod"), "unexpected: {msg}");
        assert!(!msg.to_lowercase().contains("not installed"));
        // Installed deployment with a pending pod → names the pod, not an install.
        let pending = vec![MetricsPodStatus {
            name: "metrics-server-abc".into(),
            phase: "Pending".into(),
            ready: false,
            restarts: 0,
            reason: None,
        }];
        let msg = diagnose_metrics(true, false, Some(false), false, &pending, None).unwrap();
        assert!(msg.contains("metrics-server-abc"), "unexpected: {msg}");
        // APIService unavailable is the specific reason when known.
        assert!(
            diagnose_metrics(true, false, Some(false), false, &[], Some(false))
                .unwrap()
                .contains("API service")
        );
        // Ready but missing the kind flag → the real misconfiguration.
        assert!(diagnose_metrics(true, true, Some(false), false, &[], None)
            .unwrap()
            .contains("kubelet-insecure-tls"));
        // Ready + flag + no data yet → warming up, not an error.
        assert!(diagnose_metrics(true, true, Some(true), false, &[], None)
            .unwrap()
            .contains("within a minute"));
        // APIService-only install: the flag cannot be judged, so do not claim
        // it is missing just because no Deployment was found.
        assert!(diagnose_metrics(true, true, None, false, &[], Some(true))
            .unwrap()
            .contains("within a minute"));
        // Fully healthy → no banner.
        assert_eq!(
            diagnose_metrics(true, true, Some(true), true, &[], Some(true)),
            None
        );
    }

    #[test]
    fn apiservice_condition_is_read_from_status() {
        let available = json!({
            "status": { "conditions": [
                { "type": "Available", "status": "True" },
                { "type": "NamesAccepted", "status": "True" }
            ]}
        });
        assert_eq!(apiservice_available_condition(&available), Some(true));
        let broken = json!({
            "status": { "conditions": [{ "type": "Available", "status": "False" }] }
        });
        assert_eq!(apiservice_available_condition(&broken), Some(false));
        assert_eq!(apiservice_available_condition(&json!({})), None);
    }

    #[test]
    fn selectors_work_for_deployments_and_services() {
        let deployment_sel = json!({ "matchLabels": { "k8s-app": "metrics-server" } });
        assert_eq!(
            selector_arg(&deployment_sel).as_deref(),
            Some("k8s-app=metrics-server")
        );
        // Service selectors are flat maps.
        assert_eq!(
            selector_arg(&json!({ "k8s-app": "metrics-server" })).as_deref(),
            Some("k8s-app=metrics-server")
        );
        assert_eq!(
            selector_arg(&json!({ "a": "2", "b": "1" })).as_deref(),
            Some("a=2,b=1")
        );
        assert_eq!(selector_arg(&json!({ "matchLabels": {} })), None);
    }

    #[test]
    fn renamed_workload_is_found_by_its_selector() {
        let list = json!({ "items": [
            { "metadata": { "name": "other" }, "spec": { "selector": { "matchLabels": { "app": "x" } } } },
            { "metadata": { "name": "metrics-helm" }, "spec": { "selector": { "matchLabels": { "app.kubernetes.io/name": "metrics-server" } } } }
        ]});
        let found = find_deployment_by_selector(&list, "app.kubernetes.io/name=metrics-server")
            .expect("renamed deployment must be found");
        assert_eq!(
            found.pointer("/metadata/name").and_then(|v| v.as_str()),
            Some("metrics-helm")
        );
        assert!(find_deployment_by_selector(&list, "app=missing").is_none());
    }
}

// ==================== Cluster prefs: auto-start + per-node caps ====================

use crate::config::KindClusterPrefs;

/// Reads a cluster's persisted prefs (defaults when none were set).
#[tauri::command]
pub async fn get_cluster_prefs(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<KindClusterPrefs, String> {
    get_cluster_prefs_core(&state, &cluster).await
}

/// App-free core of [`get_cluster_prefs`], shared with the MCP server.
pub(crate) async fn get_cluster_prefs_core(
    state: &AppState,
    cluster: &str,
) -> Result<KindClusterPrefs, String> {
    Ok(state
        .config
        .read()
        .await
        .kind_cluster_prefs
        .get(cluster.trim())
        .cloned()
        .unwrap_or_default())
}

/// Saves a cluster's prefs and applies the node caps immediately.
#[tauri::command]
pub async fn set_cluster_prefs(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    prefs: KindClusterPrefs,
) -> Result<(), String> {
    set_cluster_prefs_core(&state, &cluster, prefs).await
}

/// App-free core of [`set_cluster_prefs`], shared with the MCP server.
pub(crate) async fn set_cluster_prefs_core(
    state: &AppState,
    cluster: &str,
    prefs: KindClusterPrefs,
) -> Result<(), String> {
    let cluster = cluster.trim().to_string();
    check_cluster_name(&cluster)?;
    let prefs = normalize_cluster_prefs(prefs)?;
    {
        // Save a copy first so a failed write leaves memory matching disk.
        let mut cfg = state.config.write().await;
        let mut next = cfg.clone();
        next.kind_cluster_prefs.insert(cluster.clone(), prefs.clone());
        next.save().await.map_err(|e| e.to_string())?;
        *cfg = next;
    }
    if prefs.node_cpu_m > 0 || prefs.node_memory_mb > 0 {
        let capped = apply_cluster_limits(state, &cluster, &prefs).await?;
        tracing::info!("applied node caps to {capped} container(s) of '{cluster}'");
    }
    Ok(())
}

/// Validates the card colour and tidies the tags (trimmed, deduplicated,
/// at most 8 of at most 24 characters).
pub(crate) fn normalize_cluster_prefs(mut prefs: KindClusterPrefs) -> Result<KindClusterPrefs, String> {
    prefs.color = prefs.color.trim().to_ascii_lowercase();
    let hex = prefs.color.strip_prefix('#').unwrap_or("");
    if !prefs.color.is_empty() && !(hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Err(format!("colour '{}' is not #rrggbb", prefs.color));
    }
    let mut tags: Vec<String> = Vec::new();
    for t in prefs.tags.iter().map(|t| t.trim()).filter(|t| !t.is_empty()) {
        let t: String = t.chars().take(24).collect();
        if !tags.contains(&t) {
            tags.push(t);
        }
    }
    tags.truncate(8);
    prefs.tags = tags;
    Ok(prefs)
}

/// CPU/memory-caps every node container of `cluster` via `docker update`.
/// Returns how many containers were capped.
pub(crate) async fn apply_cluster_limits(
    state: &AppState,
    cluster: &str,
    prefs: &KindClusterPrefs,
) -> Result<u32, String> {
    let client = local_client(state).await?;
    let ids = cluster_node_ids(&client, cluster).await?;
    let mut capped = 0u32;
    for id in ids {
        let cpu = Some(prefs.node_cpu_m).filter(|v| *v > 0);
        let mem = Some(prefs.node_memory_mb).filter(|v| *v > 0);
        if client.update_container_caps(&id, cpu, mem).await.is_ok() {
            capped += 1;
        }
    }
    Ok(capped)
}

/// Ids of every (running or stopped) node container of a cluster.
pub(crate) async fn cluster_node_ids(
    client: &crate::docker::client::DockerClient,
    cluster: &str,
) -> Result<Vec<String>, String> {
    let mut filters = HashMap::new();
    filters.insert(
        "label".to_string(),
        vec![format!("{CLUSTER_LABEL}={cluster}")],
    );
    let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
        .all(true)
        .filters(&filters)
        .build();
    let list = client
        .docker()
        .list_containers(Some(opts))
        .await
        .map_err(|e| e.to_string())?;
    Ok(list.into_iter().filter_map(|c| c.id).collect())
}

/// Clusters eligible for auto-start, sorted. Both switches must agree: the
/// master `kind_auto_start` and the cluster's own `auto_start`.
fn auto_start_names(cfg: &crate::config::AppConfig) -> Vec<String> {
    if !cfg.kind_auto_start {
        return Vec::new();
    }
    let mut names: Vec<String> = cfg
        .kind_cluster_prefs
        .iter()
        .filter(|(_, p)| p.auto_start)
        .map(|(k, _)| k.clone())
        .collect();
    names.sort();
    names
}

/// Auto-starts every cluster flagged `auto_start` when the engine comes up.
/// Starts are sequential with a configurable pause so N clusters don't hit
/// the host at once; caps are applied before each start.
pub async fn auto_start_kind_clusters(
    app: AppHandle,
    state: &Arc<AppState>,
) -> Result<u32, String> {
    let (names, delay) = {
        let cfg = state.config.read().await;
        (auto_start_names(&cfg), cfg.kind_auto_start_delay)
    };
    if names.is_empty() {
        return Ok(0);
    }
    let mut started = 0u32;
    for (i, name) in names.iter().enumerate() {
        if i > 0 && delay > 0 {
            tokio::time::sleep(std::time::Duration::from_secs(delay as u64)).await;
        }
        // Skip clusters whose node containers are gone (deleted outside the app).
        let exists = {
            let Ok(client) = local_client(state).await else {
                break;
            };
            matches!(cluster_node_ids(&client, name).await, Ok(ids) if !ids.is_empty())
        };
        if !exists {
            continue;
        }
        match set_cluster_power(Some(&app), state, name, true).await {
            Ok(()) => {
                started += 1;
                // Same as a manual Start: forwards saved for this cluster come back.
                super::kind_portforward::restore_cluster_forwards(state.clone(), name.clone());
            }
            Err(e) => tracing::warn!("auto-start cluster '{name}' failed: {e}"),
        }
    }
    if started > 0 {
        let _ = app.emit(
            "kind-progress",
            serde_json::json!({
                "action": "auto-start",
                "name": "",
                "line": format!("Auto-started {started} cluster(s)"),
            }),
        );
    }
    Ok(started)
}

/// Pins every kind node container to `restart=no`. kind creates nodes with
/// `on-failure:1`, so Docker otherwise restarts a cluster on its own whenever
/// the engine comes up — bypassing the auto-start switches entirely.
pub async fn enforce_kind_restart_policy(state: &AppState) -> Result<usize, String> {
    let client = local_client(state).await?;
    let containers = client
        .list_containers(true)
        .await
        .map_err(|e| e.to_string())?;
    let mut pinned = 0;
    for c in containers.iter().filter(|c| c.kind_cluster.is_some()) {
        let policy = client
            .inspect_container(&c.id)
            .await
            .map(|d| d.restart_policy)
            .unwrap_or_default();
        if policy != "no" && client.update_restart_policy(&c.id, "no").await.is_ok() {
            pinned += 1;
        }
    }
    Ok(pinned)
}

/// A running node is stopped only when its cluster is not eligible and the
/// container came up as part of this engine launch (restored), not before it.
fn should_stop_restored(eligible: bool, started_at: i64, restored_since: i64) -> bool {
    !eligible && started_at >= restored_since
}

/// Brings the cluster set in line with the auto-start configuration whenever
/// the engine comes up:
///  * node restart policies are pinned to `no` (for the next boot),
///  * clusters that started at/after `restored_since` while not marked
///    auto-start are stopped again (that covers containers Docker restored on
///    engine start; pass `0` on a known stopped→running transition, and the
///    process start time on the first observation after launch so clusters
///    that were already running are left alone),
///  * marked clusters are started staggered, as before.
pub async fn reconcile_kind_auto_start(
    app: AppHandle,
    state: &Arc<AppState>,
    restored_since: i64,
) -> Result<u32, String> {
    let _ = enforce_kind_restart_policy(state).await;
    // Docker restores containers in parallel right after the socket appears;
    // give that pass a moment so nothing is started again after we look.
    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;

    let mut any_stopped = false;
    {
        let allowed: std::collections::HashSet<String> = {
            let cfg = state.config.read().await;
            auto_start_names(&cfg).into_iter().collect()
        };
        if let Ok(client) = local_client(state).await {
            let filters = HashMap::from([("label".to_string(), vec![CLUSTER_LABEL.to_string()])]);
            let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
                .all(true)
                .filters(&filters)
                .build();
            if let Ok(containers) = client.docker().list_containers(Some(opts)).await {
                let mut by_cluster: std::collections::BTreeMap<String, Vec<(u8, String)>> =
                    std::collections::BTreeMap::new();
                for c in containers {
                    let is_running = c
                        .state
                        .as_ref()
                        .map(|s| format!("{s:?}").to_lowercase())
                        .as_deref()
                        == Some("running");
                    if !is_running {
                        continue;
                    }
                    let Some(id) = c.id else {
                        continue;
                    };
                    let labels = c.labels.unwrap_or_default();
                    let Some(cluster) = labels.get(CLUSTER_LABEL).cloned() else {
                        continue;
                    };
                    if allowed.contains(&cluster) || check_cluster_name(&cluster).is_err() {
                        continue;
                    }
                    // Only touch containers this engine launch brought up;
                    // ones that predate the launch were deliberate.
                    let started = client.container_started_at(&id).await.unwrap_or(0);
                    if !should_stop_restored(false, started, restored_since) {
                        continue;
                    }
                    let role = labels
                        .get("io.x-k8s.kind.role")
                        .map(String::as_str)
                        .unwrap_or("worker");
                    by_cluster
                        .entry(cluster)
                        .or_default()
                        .push((node_start_rank(role), id));
                }

                for (cluster, mut nodes) in by_cluster {
                    // A create/start/delete of this cluster owns it right now;
                    // stopping its nodes underneath would break that operation.
                    let Ok(_busy) = ClusterBusy::claim(&cluster) else {
                        continue;
                    };
                    let Ok(_snap_busy) = super::kind_snapshots::claim_busy(&cluster) else {
                        continue;
                    };
                    // Stop workers before control-plane / load-balancer.
                    nodes.sort_by_key(|(rank, _)| std::cmp::Reverse(*rank));
                    let mut stopped_any = false;
                    for (_, id) in nodes {
                        if client.stop_container_with_timeout(&id, Some(30)).await.is_ok() {
                            stopped_any = true;
                        }
                    }
                    if stopped_any {
                        any_stopped = true;
                        let _ = app.emit(
                            "kind-progress",
                            serde_json::json!({
                                "action": "auto-start",
                                "name": cluster,
                                "line": format!("Stopped {cluster}: auto-start is off"),
                            }),
                        );
                    }
                }
            }
        }
    }
    if any_stopped {
        invalidate_kind_clusters_cache().await;
    }

    auto_start_kind_clusters(app, state).await
}

// ==================== Pod & resource management ====================

/// Kubernetes object names (DNS-1123 subdomain: lowercase alphanumerics, `-`
/// and `.`, alphanumeric at both ends, at most 253 chars).
///
/// The old check only rejected whitespace, so a "name" such as
/// `--kubeconfig=/other` or `-A` reached kubectl as a flag. Names are passed
/// on untrimmed, so surrounding whitespace is rejected too rather than trimmed.
pub(crate) fn k8s_name_check(s: &str) -> Result<(), String> {
    let b = s.as_bytes();
    let alnum = |c: &u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    let ok = !b.is_empty()
        && b.len() <= 253
        && b.first().is_some_and(alnum)
        && b.last().is_some_and(alnum)
        && b.iter().all(|c| alnum(c) || *c == b'-' || *c == b'.');
    if ok {
        Ok(())
    } else {
        Err(format!("invalid Kubernetes name '{s}'"))
    }
}

/// Container logs of a pod (its first container, or `container` when given).
/// `tail` lines, default 200.
#[tauri::command]
pub async fn get_pod_logs(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    namespace: String,
    name: String,
    tail: Option<u32>,
    container: Option<String>,
) -> Result<String, String> {
    get_pod_logs_core(&state, cluster, namespace, name, tail, container.as_deref()).await
}

/// App-free core of [`get_pod_logs`], shared with the MCP server.
pub(crate) async fn get_pod_logs_core(
    state: &AppState,
    cluster: String,
    namespace: String,
    name: String,
    tail: Option<u32>,
    container: Option<&str>,
) -> Result<String, String> {
    k8s_name_check(&name)?;
    k8s_name_check(&namespace)?;
    let container = container.map(str::trim).filter(|c| !c.is_empty());
    if let Some(c) = container {
        k8s_name_check(c)?;
    }
    let tail = tail.unwrap_or(200).clamp(10, 5000);
    let tail_arg = format!("--tail={tail}");
    let mut args = vec!["logs", &name, "-n", &namespace, &tail_arg];
    if let Some(c) = container {
        args.extend(["-c", c]);
    }
    kubectl_raw(state, &cluster, &args).await
}

/// Resource kinds `get_resource_yaml` will fetch (singular and plural forms,
/// mirroring what `kubectl get` accepts). Anything else is rejected before the
/// exec so the allowlist stays an auditable constant.
const YAML_RESOURCE_KINDS: &[&str] = &[
    "pod",
    "pods",
    "deployment",
    "deployments",
    "statefulset",
    "statefulsets",
    "daemonset",
    "daemonsets",
    "replicaset",
    "replicasets",
    "job",
    "jobs",
    "cronjob",
    "cronjobs",
    "service",
    "services",
    "configmap",
    "configmaps",
    "secret",
    "secrets",
    "persistentvolumeclaim",
    "persistentvolumeclaims",
    "persistentvolume",
    "persistentvolumes",
    "namespace",
    "namespaces",
    "node",
    "nodes",
    "ingress",
    "ingresses",
];

/// True when `kind` is on the [`YAML_RESOURCE_KINDS`] allowlist.
fn is_yaml_kind(kind: &str) -> bool {
    YAML_RESOURCE_KINDS.contains(&kind.trim().to_lowercase().as_str())
}

/// Full manifest (`-o yaml`) of a single namespaced/cluster-scoped resource.
/// `namespace` is ignored for cluster-scoped kinds (node, namespace).
#[tauri::command]
pub async fn get_resource_yaml(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    kind: String,
    namespace: Option<String>,
    name: String,
) -> Result<String, String> {
    get_resource_yaml_core(&state, cluster, kind, namespace, name).await
}

/// App-free core of [`get_resource_yaml`], shared with the MCP server.
pub(crate) async fn get_resource_yaml_core(
    state: &AppState,
    cluster: String,
    kind: String,
    namespace: Option<String>,
    name: String,
) -> Result<String, String> {
    k8s_name_check(&name)?;
    if !is_yaml_kind(&kind) {
        return Err(format!(
            "resource kind '{kind}' is not supported for YAML viewing"
        ));
    }
    if let Some(ns) = namespace.as_deref().filter(|s| !s.is_empty()) {
        k8s_name_check(ns)?;
    }
    let kind_l = kind.trim().to_lowercase();
    let mut args: Vec<&str> = vec!["get", kind_l.as_str(), &name];
    if let Some(ns) = namespace.as_deref().filter(|s| !s.is_empty()) {
        args.extend(["-n", ns]);
    }
    args.extend(["-o", "yaml"]);
    kubectl_raw(state, &cluster, &args).await
}

/// Events whose `involvedObject` is the given object (oldest first).
#[tauri::command]
pub async fn get_resource_events(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    namespace: String,
    name: String,
) -> Result<Vec<K8sEventInfo>, String> {
    get_resource_events_core(&state, cluster, namespace, name).await
}

/// App-free core of [`get_resource_events`], shared with the MCP server.
pub(crate) async fn get_resource_events_core(
    state: &AppState,
    cluster: String,
    namespace: String,
    name: String,
) -> Result<Vec<K8sEventInfo>, String> {
    k8s_name_check(&name)?;
    k8s_name_check(&namespace)?;
    let selector = format!("involvedObject.name={name}");
    let v = match kubectl_json_arc(
        state,
        &cluster,
        &[
            "get",
            "events",
            "-n",
            &namespace,
            "--field-selector",
            &selector,
            "--sort-by=.lastTimestamp",
            "-o",
            "json",
        ],
    )
    .await
    {
        Ok(v) => v,
        // Some apiservers reject a field selector on events with
        // "the server could not find the requested resource" (notably while
        // the cluster is still settling). Listing the namespace and filtering
        // here gives the same answer without the server-side selector. Any
        // other failure (a timeout, an unreachable cluster) is returned as is:
        // retrying it without the selector would only double the wait.
        Err(e) if selector_unsupported(&e) => {
            let all = kubectl_json_arc(
                state,
                &cluster,
                &["get", "events", "-n", &namespace, "-o", "json"],
            )
            .await?;
            let items: Vec<serde_json::Value> = all
                .get("items")
                .and_then(|i| i.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter(|e| {
                            e.get("involvedObject")
                                .and_then(|o| o.get("name"))
                                .and_then(|n| n.as_str())
                                == Some(name.as_str())
                        })
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            Arc::new(serde_json::json!({ "items": items }))
        }
        Err(e) => return Err(e),
    };
    let mut events = parse_events(&v);
    events.sort_by_key(|e| e.last_timestamp.unwrap_or(0));
    Ok(events)
}

/// Whether a kubectl error is the apiserver refusing the events field selector
/// (as opposed to a timeout or an unreachable cluster).
fn selector_unsupported(err: &str) -> bool {
    let e = err.to_ascii_lowercase();
    e.contains("could not find the requested resource")
        || e.contains("field label not supported")
        || e.contains("is not a known field selector")
}

/// Aggregated logs of a workload (`kubectl logs deployment/name` picks one of
/// its pods) across all containers.
#[tauri::command]
pub async fn get_workload_logs(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    kind: String,
    namespace: String,
    name: String,
    tail: Option<u32>,
) -> Result<String, String> {
    get_workload_logs_core(&state, cluster, kind, namespace, name, tail).await
}

/// App-free core of [`get_workload_logs`], shared with the MCP server.
pub(crate) async fn get_workload_logs_core(
    state: &AppState,
    cluster: String,
    kind: String,
    namespace: String,
    name: String,
    tail: Option<u32>,
) -> Result<String, String> {
    k8s_name_check(&name)?;
    k8s_name_check(&namespace)?;
    let kind_l = kind.trim().to_lowercase();
    if !["deployment", "statefulset", "daemonset"].contains(&kind_l.as_str()) {
        return Err(format!(
            "logs are not available for {kind_l} resources — select a workload"
        ));
    }
    let tail = tail.unwrap_or(300).clamp(10, 5000);
    let target = format!("{kind_l}/{name}");
    kubectl_raw(
        state,
        &cluster,
        &[
            "logs",
            &target,
            "-n",
            &namespace,
            "--all-containers=true",
            &format!("--tail={tail}"),
        ],
    )
    .await
}

#[cfg(test)]
mod resource_view_tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn allocated_bytes_counts_nested_files_once() {
        let root = std::env::temp_dir().join(format!("hsx2dock-du-{}", std::process::id()));
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        std::fs::write(root.join("a/b/f"), vec![7u8; 64 * 1024]).unwrap();
        std::fs::hard_link(root.join("a/b/f"), root.join("a/g")).unwrap();
        let total = dir_allocated_bytes(&root);
        std::fs::remove_dir_all(&root).unwrap();
        assert!(total >= 64 * 1024, "{total}");
        assert!(total < 2 * 64 * 1024 + 64 * 1024, "hard link counted twice: {total}");
        assert_eq!(dir_allocated_bytes(std::path::Path::new("/nonexistent/x")), 0);
    }

    #[test]
    fn state_dir_only_from_kind_node_mounts() {
        let legacy = "/home/u/.local/share/docker-manager/dtype-compat/kind-nodes/mycluster/node0";
        assert_eq!(
            state_dir_from_mount(legacy, "mycluster").unwrap(),
            std::path::PathBuf::from("/home/u/.local/share/docker-manager/dtype-compat/kind-nodes/mycluster")
        );
        assert!(state_dir_from_mount(legacy, "other").is_none());
        assert!(state_dir_from_mount("/home/u/data/mycluster/node0", "mycluster").is_none());
        assert!(state_dir_from_mount("/x/kind-nodes/mycluster/nodeX", "mycluster").is_none());
        assert!(state_dir_from_mount("/x/kind-nodes/mycluster/node", "mycluster").is_none());
        assert!(state_dir_from_mount("/x/kind-nodes/mycluster/../node0", "mycluster").is_none());
        assert!(state_dir_from_mount("kind-nodes/mycluster/node0", "mycluster").is_none());
        assert!(state_dir_from_mount("/lib/modules", "mycluster").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn state_dir_with_mode_000_subdirs_is_removed() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("hsx2dock-state-{}", std::process::id()));
        let work = root.join("node0/snapshots/1/work/work");
        std::fs::create_dir_all(work.join("inner")).unwrap();
        std::fs::set_permissions(&work, std::fs::Permissions::from_mode(0o000)).unwrap();
        let res = remove_state_dir(&root);
        if root.exists() {
            // No user namespaces here (some sandboxes): restore and clean up.
            let _ = std::fs::set_permissions(&work, std::fs::Permissions::from_mode(0o700));
            let _ = std::fs::remove_dir_all(&root);
            assert!(res.is_err());
            return;
        }
        assert!(res.is_ok());
        assert!(remove_state_dir(&root).is_ok(), "a missing dir is already clean");
    }

    #[test]
    fn cluster_prefs_colour_and_tags_are_normalised() {
        let p = normalize_cluster_prefs(KindClusterPrefs {
            color: " #A1B2C3 ".into(),
            tags: vec![" dev ".into(), "dev".into(), "".into(), "x".repeat(40)],
            ..Default::default()
        })
        .unwrap();
        assert_eq!(p.color, "#a1b2c3");
        assert_eq!(p.tags, vec!["dev".to_string(), "x".repeat(24)]);
        assert!(normalize_cluster_prefs(KindClusterPrefs { color: "red".into(), ..Default::default() }).is_err());
        assert!(normalize_cluster_prefs(KindClusterPrefs::default()).is_ok());
    }

    #[test]
    fn events_fallback_only_on_an_unsupported_selector() {
        assert!(selector_unsupported(
            "Error from server (BadRequest): Unable to find \"events\" that match label selector \"\", field selector \"involvedObject.uid=x\": field label not supported: involvedObject.uid"
        ));
        assert!(selector_unsupported(
            "error: the server could not find the requested resource"
        ));
        assert!(selector_unsupported("\"regarding.uid\" is not a known field selector"));
        // A timeout or an unreachable cluster must surface, not be retried
        // as an unfiltered (and possibly huge) namespace-wide listing.
        assert!(!selector_unsupported("Unable to connect to the server: dial tcp 127.0.0.1:6443: connect: connection refused"));
        assert!(!selector_unsupported("kubectl timed out after 20s"));
    }

    #[test]
    fn yaml_kind_allowlist_accepts_singular_and_plural_only() {
        assert!(is_yaml_kind("pod"));
        assert!(is_yaml_kind("pods"));
        assert!(is_yaml_kind("Deployment")); // case-insensitive
        assert!(is_yaml_kind("statefulsets"));
        assert!(is_yaml_kind("persistentvolumeclaims"));
        assert!(is_yaml_kind("persistentvolume"));
        assert!(!is_yaml_kind("clusterrole"));
        assert!(!is_yaml_kind(""));
        assert!(!is_yaml_kind("pods; rm -rf /"));
    }
}

/// Deletes a pod (the owning controller recreates it unless it's bare).
#[tauri::command]
pub async fn delete_pod(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    namespace: String,
    name: String,
    force: Option<bool>,
) -> Result<(), String> {
    delete_pod_core(&state, cluster, namespace, name, force).await
}

/// App-free core of [`delete_pod`], shared with the MCP server.
pub(crate) async fn delete_pod_core(
    state: &AppState,
    cluster: String,
    namespace: String,
    name: String,
    force: Option<bool>,
) -> Result<(), String> {
    k8s_name_check(&name)?;
    k8s_name_check(&namespace)?;
    let mut args = vec!["delete", "pod", name.trim(), "-n", namespace.trim()];
    if force.unwrap_or(false) {
        args.push("--force");
        args.push("--grace-period=0");
    }
    kubectl_raw(state, &cluster, &args).await.map(|_| ())
}

/// Generic delete for services/configmaps/secrets/PVCs/namespaces/workloads.
#[tauri::command]
pub async fn delete_k8s_resource(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    kind: String,
    namespace: Option<String>,
    name: String,
) -> Result<(), String> {
    delete_k8s_resource_core(&state, cluster, kind, namespace, name).await
}

/// App-free core of [`delete_k8s_resource`], shared with the MCP server.
pub(crate) async fn delete_k8s_resource_core(
    state: &AppState,
    cluster: String,
    kind: String,
    namespace: Option<String>,
    name: String,
) -> Result<(), String> {
    k8s_name_check(&name)?;
    let allowed = [
        "service",
        "configmap",
        "secret",
        "persistentvolumeclaim",
        "deployment",
        "statefulset",
        "daemonset",
        "namespace",
    ];
    if !allowed.contains(&kind.as_str()) {
        return Err(format!("kind '{kind}' is not deletable from the UI"));
    }
    let ns_owned = namespace.filter(|n| !n.is_empty() && n != "all");
    if let Some(ns) = &ns_owned {
        k8s_name_check(ns)?;
    }
    let mut args = vec!["delete", kind.trim(), name.trim()];
    if let Some(ns) = &ns_owned {
        args.push("-n");
        args.push(ns.trim());
    }
    kubectl_raw(state, &cluster, &args).await.map(|_| ())
}

/// Scales a Deployment/StatefulSet to `replicas`.
#[tauri::command]
pub async fn scale_workload(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    kind: String,
    namespace: String,
    name: String,
    replicas: u32,
) -> Result<(), String> {
    scale_workload_core(&state, cluster, kind, namespace, name, replicas).await
}

/// App-free core of [`scale_workload`], shared with the MCP server.
pub(crate) async fn scale_workload_core(
    state: &AppState,
    cluster: String,
    kind: String,
    namespace: String,
    name: String,
    replicas: u32,
) -> Result<(), String> {
    k8s_name_check(&name)?;
    k8s_name_check(&namespace)?;
    let kind = kind.trim().to_lowercase();
    if !["deployment", "statefulset"].contains(&kind.as_str()) {
        return Err("only deployments and statefulsets are scalable".into());
    }
    kubectl_raw(
        state,
        &cluster,
        &[
            "scale",
            &kind,
            &name,
            "-n",
            &namespace,
            &format!("--replicas={replicas}"),
        ],
    )
    .await
    .map(|_| ())
}

/// Rolling-restarts a workload (`kubectl rollout restart`).
#[tauri::command]
pub async fn restart_workload(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    kind: String,
    namespace: String,
    name: String,
) -> Result<(), String> {
    restart_workload_core(&state, cluster, kind, namespace, name).await
}

/// App-free core of [`restart_workload`], shared with the MCP server.
pub(crate) async fn restart_workload_core(
    state: &AppState,
    cluster: String,
    kind: String,
    namespace: String,
    name: String,
) -> Result<(), String> {
    k8s_name_check(&name)?;
    k8s_name_check(&namespace)?;
    // `kind` went to kubectl unchecked, so any string (a flag included) was
    // accepted. Only workloads support `rollout restart`.
    let kind = kind.trim().to_lowercase();
    if !["deployment", "statefulset", "daemonset"].contains(&kind.as_str()) {
        return Err(format!("'{kind}' cannot be restarted — select a workload"));
    }
    kubectl_raw(
        state,
        &cluster,
        &["rollout", "restart", &kind, &name, "-n", &namespace],
    )
    .await
    .map(|_| ())
}

/// Creates a namespace.
#[tauri::command]
pub async fn create_namespace(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    name: String,
) -> Result<(), String> {
    create_namespace_core(&state, cluster, name).await
}

/// App-free core of [`create_namespace`], shared with the MCP server.
pub(crate) async fn create_namespace_core(
    state: &AppState,
    cluster: String,
    name: String,
) -> Result<(), String> {
    k8s_name_check(&name)?;
    kubectl_raw(state, &cluster, &["create", "namespace", name.trim()])
        .await
        .map(|_| ())
}

// ---- Service / ConfigMap+Secret / PVC listings ----

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sServiceInfo {
    pub name: String,
    pub namespace: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub cluster_ip: String,
    pub ports: String,
    /// `spec.selector` as `k=v,k2=v2` (sorted); "" for selector-less services.
    pub selector: String,
    pub created: Option<i64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sConfigInfo {
    pub name: String,
    pub namespace: String,
    /// "ConfigMap" or "Secret".
    pub resource_kind: String,
    pub keys: Vec<String>,
    pub created: Option<i64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sPvcInfo {
    pub name: String,
    pub namespace: String,
    pub status: String,
    pub capacity: String,
    pub access_modes: String,
    pub storage_class: String,
    pub created: Option<i64>,
}

pub(crate) fn parse_services(json: &serde_json::Value) -> Vec<K8sServiceInfo> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|s| {
            let meta = s.get("metadata")?;
            let ports = s
                .get("spec")
                .and_then(|sp| sp.get("ports"))
                .and_then(|p| p.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|p| {
                            let port = p.get("port").and_then(|v| v.as_u64()).unwrap_or(0);
                            let proto = p.get("protocol").and_then(|v| v.as_str()).unwrap_or("TCP");
                            let node = p
                                .get("nodePort")
                                .and_then(|v| v.as_u64())
                                .map(|np| format!(":{np}"))
                                .unwrap_or_default();
                            format!("{port}{node}/{proto}")
                        })
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            let selector = s
                .pointer("/spec/selector")
                .and_then(|v| v.as_object())
                .map(|m| {
                    let mut pairs: Vec<String> = m
                        .iter()
                        .filter_map(|(k, v)| v.as_str().map(|v| format!("{k}={v}")))
                        .collect();
                    pairs.sort();
                    pairs.join(",")
                })
                .unwrap_or_default();
            Some(K8sServiceInfo {
                selector,
                name: meta.get("name")?.as_str()?.to_string(),
                namespace: meta
                    .get("namespace")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default")
                    .to_string(),
                kind: s
                    .get("spec")
                    .and_then(|sp| sp.get("type"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("ClusterIP")
                    .to_string(),
                cluster_ip: s
                    .get("spec")
                    .and_then(|sp| sp.get("clusterIP"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                ports,
                created: meta
                    .get("creationTimestamp")
                    .and_then(|t| t.as_str())
                    .and_then(rfc3339_to_epoch),
            })
        })
        .collect()
}

pub(crate) fn parse_config_resources(
    json: &serde_json::Value,
    resource_kind: &str,
) -> Vec<K8sConfigInfo> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|c| {
            let meta = c.get("metadata")?;
            let keys = c
                .get("data")
                .and_then(|d| d.as_object())
                .map(|o| o.keys().cloned().collect())
                .unwrap_or_default();
            Some(K8sConfigInfo {
                name: meta.get("name")?.as_str()?.to_string(),
                namespace: meta
                    .get("namespace")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default")
                    .to_string(),
                resource_kind: resource_kind.to_string(),
                keys,
                created: meta
                    .get("creationTimestamp")
                    .and_then(|t| t.as_str())
                    .and_then(rfc3339_to_epoch),
            })
        })
        .collect()
}

pub(crate) fn parse_pvcs(json: &serde_json::Value) -> Vec<K8sPvcInfo> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|p| {
            let meta = p.get("metadata")?;
            let spec = p.get("spec")?;
            let status = p.get("status")?;
            Some(K8sPvcInfo {
                name: meta.get("name")?.as_str()?.to_string(),
                namespace: meta
                    .get("namespace")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default")
                    .to_string(),
                status: status
                    .get("phase")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Unknown")
                    .to_string(),
                capacity: status
                    .get("capacity")
                    .and_then(|c| c.get("storage"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                access_modes: spec
                    .get("accessModes")
                    .and_then(|a| a.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|m| m.as_str())
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
                    .unwrap_or_default(),
                storage_class: spec
                    .get("storageClassName")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                created: meta
                    .get("creationTimestamp")
                    .and_then(|t| t.as_str())
                    .and_then(rfc3339_to_epoch),
            })
        })
        .collect()
}

#[tauri::command]
pub async fn get_cluster_services(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<Vec<K8sServiceInfo>, String> {
    get_cluster_services_core(&state, cluster).await
}

/// App-free core of [`get_cluster_services`], shared with the MCP server.
pub(crate) async fn get_cluster_services_core(
    state: &AppState,
    cluster: String,
) -> Result<Vec<K8sServiceInfo>, String> {
    let v = kubectl_json(
        state,
        &cluster,
        &["get", "services", "--all-namespaces", "-o", "json"],
    )
    .await?;
    Ok(parse_services(&v))
}

#[tauri::command]
pub async fn get_cluster_config_resources(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    include_secrets: Option<bool>,
) -> Result<Vec<K8sConfigInfo>, String> {
    get_cluster_config_resources_core(&state, cluster, include_secrets).await
}

/// App-free core of [`get_cluster_config_resources`], shared with the MCP server.
pub(crate) async fn get_cluster_config_resources_core(
    state: &AppState,
    cluster: String,
    include_secrets: Option<bool>,
) -> Result<Vec<K8sConfigInfo>, String> {
    let mut out = Vec::new();
    if include_secrets.unwrap_or(true) {
        let (cm_res, sec_res) = tokio::join!(
            kubectl_json_arc(
                state,
                &cluster,
                &["get", "configmaps", "--all-namespaces", "-o", "json"],
            ),
            kubectl_json_arc(
                state,
                &cluster,
                &["get", "secrets", "--all-namespaces", "-o", "json"],
            ),
        );
        let cm = cm_res?;
        let sec = sec_res?;
        out.extend(parse_config_resources(&cm, "ConfigMap"));
        out.extend(parse_config_resources(&sec, "Secret"));
    } else {
        let cm = kubectl_json_arc(
            state,
            &cluster,
            &["get", "configmaps", "--all-namespaces", "-o", "json"],
        )
        .await?;
        out.extend(parse_config_resources(&cm, "ConfigMap"));
    }
    Ok(out)
}

#[tauri::command]
pub async fn get_cluster_pvcs(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<Vec<K8sPvcInfo>, String> {
    get_cluster_pvcs_core(&state, cluster).await
}

/// App-free core of [`get_cluster_pvcs`], shared with the MCP server.
pub(crate) async fn get_cluster_pvcs_core(
    state: &AppState,
    cluster: String,
) -> Result<Vec<K8sPvcInfo>, String> {
    let v = kubectl_json_arc(
        state,
        &cluster,
        &[
            "get",
            "persistentvolumeclaims",
            "--all-namespaces",
            "-o",
            "json",
        ],
    )
    .await?;
    Ok(parse_pvcs(&v))
}

// ---- Namespaces / Ingresses / PersistentVolumes ----

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sNamespaceInfo {
    pub name: String,
    pub status: String,
    pub created: Option<i64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sIngressInfo {
    pub name: String,
    pub namespace: String,
    pub class_name: String,
    /// Comma-separated host rules (`*` when a rule has no host).
    pub hosts: String,
    /// `status.loadBalancer.ingress` address, if the controller assigned one.
    pub address: String,
    pub tls: bool,
    pub created: Option<i64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct K8sPvInfo {
    pub name: String,
    pub capacity: String,
    pub access_modes: String,
    pub reclaim_policy: String,
    pub status: String,
    pub storage_class: String,
    /// `namespace/name` of the bound claim (`""` when unbound).
    pub claim: String,
    pub created: Option<i64>,
}

pub(crate) fn parse_namespaces(json: &serde_json::Value) -> Vec<K8sNamespaceInfo> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|n| {
            let meta = n.get("metadata")?;
            Some(K8sNamespaceInfo {
                name: meta.get("name")?.as_str()?.to_string(),
                status: n
                    .get("status")
                    .and_then(|s| s.get("phase"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("Active")
                    .to_string(),
                created: meta
                    .get("creationTimestamp")
                    .and_then(|t| t.as_str())
                    .and_then(rfc3339_to_epoch),
            })
        })
        .collect()
}

pub(crate) fn parse_ingresses(json: &serde_json::Value) -> Vec<K8sIngressInfo> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|ing| {
            let meta = ing.get("metadata")?;
            let spec = ing.get("spec");
            let mut hosts: Vec<String> = spec
                .and_then(|s| s.get("rules"))
                .and_then(|r| r.as_array())
                .map(|rules| {
                    rules
                        .iter()
                        .map(|r| {
                            r.get("host")
                                .and_then(|h| h.as_str())
                                .filter(|h| !h.is_empty())
                                .unwrap_or("*")
                                .to_string()
                        })
                        .collect()
                })
                .unwrap_or_default();
            // Preserve rule order while dropping repeats: the same host usually
            // appears once per path, and the column must not repeat it.
            let mut seen = std::collections::HashSet::new();
            hosts.retain(|h| seen.insert(h.clone()));
            let tls = spec
                .and_then(|s| s.get("tls"))
                .and_then(|t| t.as_array())
                .map(|t| !t.is_empty())
                .unwrap_or(false);
            let address = ing
                .pointer("/status/loadBalancer/ingress")
                .and_then(|i| i.as_array())
                .and_then(|a| a.first())
                .and_then(|a| {
                    a.get("ip")
                        .or_else(|| a.get("hostname"))
                        .and_then(|v| v.as_str())
                })
                .unwrap_or("")
                .to_string();
            Some(K8sIngressInfo {
                name: meta.get("name")?.as_str()?.to_string(),
                namespace: meta
                    .get("namespace")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default")
                    .to_string(),
                class_name: spec
                    .and_then(|s| s.get("ingressClassName"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                hosts: if hosts.is_empty() {
                    "*".to_string()
                } else {
                    hosts.join(", ")
                },
                address,
                tls,
                created: meta
                    .get("creationTimestamp")
                    .and_then(|t| t.as_str())
                    .and_then(rfc3339_to_epoch),
            })
        })
        .collect()
}

pub(crate) fn parse_pvs(json: &serde_json::Value) -> Vec<K8sPvInfo> {
    let Some(items) = json.get("items").and_then(|i| i.as_array()) else {
        return vec![];
    };
    items
        .iter()
        .filter_map(|pv| {
            let meta = pv.get("metadata")?;
            let spec = pv.get("spec");
            let claim = spec
                .and_then(|s| s.get("claimRef"))
                .map(|c| {
                    let ns = c.get("namespace").and_then(|v| v.as_str()).unwrap_or("");
                    let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    if ns.is_empty() {
                        name.to_string()
                    } else {
                        format!("{ns}/{name}")
                    }
                })
                .unwrap_or_default();
            let access_modes = spec
                .and_then(|s| s.get("accessModes"))
                .and_then(|m| m.as_array())
                .map(|modes| {
                    modes
                        .iter()
                        .filter_map(|m| m.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            Some(K8sPvInfo {
                name: meta.get("name")?.as_str()?.to_string(),
                capacity: pv
                    .pointer("/spec/capacity/storage")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                access_modes,
                reclaim_policy: spec
                    .and_then(|s| s.get("persistentVolumeReclaimPolicy"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                status: pv
                    .pointer("/status/phase")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Unknown")
                    .to_string(),
                storage_class: spec
                    .and_then(|s| s.get("storageClassName"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                claim,
                created: meta
                    .get("creationTimestamp")
                    .and_then(|t| t.as_str())
                    .and_then(rfc3339_to_epoch),
            })
        })
        .collect()
}

#[tauri::command]
pub async fn get_cluster_namespaces(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<Vec<K8sNamespaceInfo>, String> {
    get_cluster_namespaces_core(&state, cluster).await
}

/// App-free core of [`get_cluster_namespaces`], shared with the MCP server.
pub(crate) async fn get_cluster_namespaces_core(
    state: &AppState,
    cluster: String,
) -> Result<Vec<K8sNamespaceInfo>, String> {
    let v = kubectl_json_arc(state, &cluster, &["get", "namespaces", "-o", "json"]).await?;
    Ok(parse_namespaces(&v))
}

#[tauri::command]
pub async fn get_cluster_ingresses(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<Vec<K8sIngressInfo>, String> {
    get_cluster_ingresses_core(&state, cluster).await
}

/// App-free core of [`get_cluster_ingresses`], shared with the MCP server.
pub(crate) async fn get_cluster_ingresses_core(
    state: &AppState,
    cluster: String,
) -> Result<Vec<K8sIngressInfo>, String> {
    let v = kubectl_json_arc(
        state,
        &cluster,
        &["get", "ingresses", "--all-namespaces", "-o", "json"],
    )
    .await?;
    Ok(parse_ingresses(&v))
}

#[tauri::command]
pub async fn get_cluster_pvs(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<Vec<K8sPvInfo>, String> {
    get_cluster_pvs_core(&state, cluster).await
}

/// App-free core of [`get_cluster_pvs`], shared with the MCP server.
pub(crate) async fn get_cluster_pvs_core(
    state: &AppState,
    cluster: String,
) -> Result<Vec<K8sPvInfo>, String> {
    let v = kubectl_json_arc(state, &cluster, &["get", "persistentvolumes", "-o", "json"]).await?;
    Ok(parse_pvs(&v))
}

#[cfg(test)]
mod monitor_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extract_json_tolerates_leading_warnings() {
        // Clean payloads parse directly.
        assert_eq!(extract_json(r#"{"items":[]}"#), Some(json!({"items": []})));
        // kubectl warnings merged into the exec stream must not break parsing.
        let noisy =
            "Warning: v1 PodMetrics is deprecated\n{\"items\":[{\"metadata\":{\"name\":\"p\"}}]}";
        assert_eq!(
            extract_json(noisy),
            Some(json!({"items":[{"metadata":{"name":"p"}}]}))
        );
        assert_eq!(extract_json("no json here"), None);
        assert_eq!(extract_json(""), None);
    }

    #[test]
    fn readyz_verdict_accepts_all_formats() {
        // plain non-verbose success
        assert_eq!(readyz_verdict("ok"), (true, None));
        // verbose success (what kind clusters actually return)
        assert_eq!(
            readyz_verdict("[+]ping ok\n[+]log ok\n[+]etcd ok"),
            (true, None)
        );
        // verbose failure keeps the failing line
        let (r, msg) = readyz_verdict("[+]ping ok\n[-]etcd failed: timeout");
        assert!(!r);
        assert_eq!(msg.as_deref(), Some("[-]etcd failed: timeout"));
        // non-verbose failure list
        let (r, msg) = readyz_verdict("ping failed: connection refused");
        assert!(!r);
        assert!(msg.unwrap().contains("failed"));
        // garbage → not ready, not a panic
        assert!(!readyz_verdict("").0);
    }

    #[test]
    fn cpu_quantity_variants_to_millicores() {
        assert_eq!(cpu_to_millicores("250m"), Some(250.0));
        assert_eq!(cpu_to_millicores("2"), Some(2000.0));
        // 1.5e9 nanocores = 1.5 cores = 1500 millicores.
        assert_eq!(cpu_to_millicores("1500000000n"), Some(1500.0));
        assert_eq!(cpu_to_millicores("junk"), None);
    }

    #[test]
    fn mem_quantity_variants_to_bytes() {
        assert_eq!(mem_to_bytes("1024Ki"), Some(1024 * 1024));
        assert_eq!(mem_to_bytes("1927Mi"), Some(1927 * 1024 * 1024));
        assert_eq!(mem_to_bytes("2Gi"), Some(2 * 1024 * 1024 * 1024));
        assert_eq!(mem_to_bytes("512"), Some(512));
        assert_eq!(mem_to_bytes("junk"), None);
    }

    #[test]
    fn parse_nodes_reads_ready_roles_and_capacity() {
        let v = json!({
            "items": [{
                "metadata": {
                    "name": "demo-control-plane",
                    "creationTimestamp": "2025-10-19T07:00:00Z",
                    "labels": { "node-role.kubernetes.io/control-plane": "" }
                },
                "status": {
                    "addresses": [{ "type": "InternalIP", "address": "172.18.0.2" }],
                    "conditions": [
                        { "type": "Ready", "status": "True", "reason": "KubeletReady" }
                    ],
                    "nodeInfo": {
                        "kubeletVersion": "v1.34.0",
                        "osImage": "Ubuntu 24.04",
                        "containerRuntimeVersion": "containerd://2.0.0",
                        "cpuCapacity": "8",
                        "memoryCapacity": "8036204Ki",
                        "podsCapacity": "110"
                    }
                }
            }]
        });
        let nodes = parse_nodes(&v);
        assert_eq!(nodes.len(), 1);
        let n = &nodes[0];
        assert!(n.ready);
        assert_eq!(n.status, "Ready");
        assert_eq!(n.roles, vec!["control-plane"]);
        assert_eq!(n.cpu_capacity_m, 8000.0);
        assert_eq!(n.mem_capacity_bytes, 8036204 * 1024);
        assert_eq!(n.pods_capacity, 110);
        assert_eq!(n.internal_ip, "172.18.0.2");
        assert_eq!(n.created, Some(1760857200)); // 2025-10-19T07:00:00Z
    }

    #[test]
    fn parse_pods_counts_ready_restarts_and_images() {
        let v = json!({
            "items": [{
                "metadata": { "name": "coredns-abc", "namespace": "kube-system",
                              "creationTimestamp": "2025-10-19T07:01:00Z" },
                "spec": { "nodeName": "demo-control-plane", "containers": [{ "image": "registry.k8s.io/coredns:v1.12" }] },
                "status": {
                    "phase": "Running",
                    "containerStatuses": [
                        { "ready": true, "restartCount": 2, "image": "registry.k8s.io/coredns:v1.12" }
                    ]
                }
            }, {
                "metadata": { "name": "stuck", "namespace": "default" },
                "spec": { "containers": [{ "image": "nginx:1.27" }] },
                "status": { "phase": "Pending", "reason": "Unschedulable" }
            }]
        });
        let pods = parse_pods(&v);
        assert_eq!(pods.len(), 2);
        assert_eq!(pods[0].phase, "Running");
        assert_eq!(pods[0].ready_containers, 1);
        assert_eq!(pods[0].restarts, 2);
        assert_eq!(pods[0].node, "demo-control-plane");
        assert_eq!(pods[1].phase, "Pending");
        assert_eq!(pods[1].reason.as_deref(), Some("Unschedulable"));
        assert_eq!(pods[1].total_containers, 1);
    }

    #[test]
    fn kind_output_lines_are_cleaned() {
        assert_eq!(
            clean_kind_line(" \u{1b}[32m✓\u{1b}[0m Ensuring node image 🖼").as_deref(),
            Some(" ✓ Ensuring node image 🖼")
        );
        assert_eq!(
            clean_kind_line(" • Preparing nodes ⠈\r • Preparing nodes ⠐\r ✓ Preparing nodes").as_deref(),
            Some(" ✓ Preparing nodes")
        );
        assert_eq!(clean_kind_line("   "), None);
        assert_eq!(clean_kind_line("\u{1b}[2K\r"), None);
    }

    #[test]
    fn k8s_names_reject_flags_and_bad_chars() {
        for ok in ["web", "web-0", "kube-system", "a.b-c", "x1"] {
            assert!(k8s_name_check(ok).is_ok(), "{ok}");
        }
        for bad in ["", "-A", "--kubeconfig=/x", "Web", "a b", " web", "web-", "a/b", "a_b"] {
            assert!(k8s_name_check(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn events_fall_back_when_last_timestamp_is_null() {
        let v = serde_json::json!({"items": [{
            "metadata": {"namespace": "default", "creationTimestamp": "2025-10-19T07:00:00Z"},
            "involvedObject": {"kind": "Pod", "name": "web"},
            "type": "Normal", "reason": "Scheduled", "message": "ok",
            "lastTimestamp": null,
            "eventTime": "2025-10-19T07:05:00.000000Z",
            "series": {"count": 4, "lastObservedTime": "2025-10-19T07:10:00.000000Z"}
        }]});
        let ev = parse_events(&v);
        assert_eq!(ev[0].count, 4);
        assert_eq!(ev[0].last_timestamp, rfc3339_to_epoch("2025-10-19T07:10:00Z"));
    }

    #[test]
    fn parse_events_marks_warnings_and_counts() {
        let v = json!({
            "items": [{
                "type": "Warning",
                "reason": "FailedScheduling",
                "message": "0/1 nodes are available",
                "involvedObject": { "kind": "Pod", "name": "stuck" },
                "metadata": { "namespace": "default" },
                "count": 5,
                "lastTimestamp": "2025-10-19T07:10:00Z"
            }]
        });
        let events = parse_events(&v);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "Warning");
        assert_eq!(events[0].object, "Pod stuck");
        assert_eq!(events[0].count, 5);
    }

    #[test]
    fn parse_workloads_reads_replica_triplet() {
        let v = json!({
            "items": [{
                "kind": "Deployment",
                "metadata": { "name": "web", "namespace": "prod" },
                "spec": { "replicas": 3 },
                "status": { "readyReplicas": 2, "availableReplicas": 2 }
            }, {
                "kind": "DaemonSet",
                "metadata": { "name": "agent", "namespace": "kube-system" },
                "spec": {},
                "status": { "readyReplicas": 1 }
            }]
        });
        let w = parse_workloads(&v);
        assert_eq!(w.len(), 2);
        assert_eq!((w[0].ready, w[0].desired, w[0].available), (2, 3, 2));
        assert_eq!((w[1].ready, w[1].desired), (1, 0));
    }

    #[test]
    fn parse_services_config_and_pvcs() {
        let svcs = serde_json::json!({
            "items": [{
                "metadata": { "name": "web", "namespace": "prod",
                              "creationTimestamp": "2025-10-19T07:00:00Z" },
                "spec": {
                    "type": "NodePort",
                    "clusterIP": "10.96.0.10",
                    "ports": [{ "port": 80, "protocol": "TCP", "nodePort": 30080 }]
                }
            }]
        });
        let s = parse_services(&svcs);
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].kind, "NodePort");
        assert_eq!(s[0].ports, "80:30080/TCP");
        assert_eq!(s[0].cluster_ip, "10.96.0.10");

        let cms = serde_json::json!({
            "items": [{
                "metadata": { "name": "cfg", "namespace": "default" },
                "data": { "KEY_A": "1", "KEY_B": "2" }
            }]
        });
        let c = parse_config_resources(&cms, "ConfigMap");
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].keys.len(), 2);
        assert_eq!(c[0].resource_kind, "ConfigMap");

        let pvcs = serde_json::json!({
            "items": [{
                "metadata": { "name": "data", "namespace": "app" },
                "spec": {
                    "storageClassName": "standard",
                    "accessModes": ["ReadWriteOnce"]
                },
                "status": {
                    "phase": "Bound",
                    "capacity": { "storage": "1Gi" }
                }
            }]
        });
        let p = parse_pvcs(&pvcs);
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].status, "Bound");
        assert_eq!(p[0].capacity, "1Gi");
        assert_eq!(p[0].storage_class, "standard");
    }

    #[test]
    fn parse_metrics_sums_pod_containers() {
        let nodes = json!({
            "items": [{ "metadata": { "name": "n1" },
                        "usage": { "cpu": "120m", "memory": "512Mi" } }]
        });
        let pods = json!({
            "items": [{
                "metadata": { "name": "p1", "namespace": "ns" },
                "containers": [
                    { "usage": { "cpu": "50m", "memory": "100Mi" } },
                    { "usage": { "cpu": "70m", "memory": "200Mi" } }
                ]
            }]
        });
        let nm = parse_node_metrics(&nodes);
        assert_eq!(nm[0].cpu_m, 120.0);
        assert_eq!(nm[0].mem_bytes, 512 * 1024 * 1024);
        let pm = parse_pod_metrics(&pods);
        assert_eq!(pm[0].cpu_m, 120.0);
        assert_eq!(pm[0].mem_bytes, 300 * 1024 * 1024);
    }
}

/// Debug: exec_capture against the live engine + cluster (opt-in via
/// `cargo test -- --ignored`). Not part of the suite — needs a running cluster.
#[tokio::test]
#[ignore]
async fn exec_capture_real_cluster_roundtrip() {
    let sock = std::path::Path::new("/run/user/1000/hsx2dock/docker.sock");
    if !sock.exists() {
        eprintln!("engine socket absent, skipping");
        return;
    }
    let client = crate::docker::client::DockerClient::connect(Some(sock)).unwrap();
    async fn kjson(
        client: &crate::docker::client::DockerClient,
        args: &[&str],
    ) -> serde_json::Value {
        let mut cmd = vec![
            "kubectl".to_string(),
            "--kubeconfig=/etc/kubernetes/admin.conf".to_string(),
        ];
        cmd.extend(args.iter().map(|s| s.to_string()));
        let out = client
            .exec_capture("cluster-control-plane", cmd)
            .await
            .expect("exec");
        serde_json::from_str(out.trim()).expect("json")
    }
    let nodes_v = kjson(&client, &["get", "nodes", "-o", "json"]).await;
    let nodes = parse_nodes(&nodes_v);
    eprintln!(
        "parsed nodes: {} (ready flags: {:?})",
        nodes.len(),
        nodes
            .iter()
            .map(|n| (n.name.clone(), n.ready))
            .collect::<Vec<_>>()
    );
    let pods_v = kjson(&client, &["get", "pods", "--all-namespaces", "-o", "json"]).await;
    let pods = parse_pods(&pods_v);
    eprintln!(
        "parsed pods: {} (phases: {:?})",
        pods.len(),
        pods.iter()
            .map(|p| format!("{}/{}", p.namespace, p.phase))
            .collect::<Vec<_>>()
    );
    let ns_v = kjson(&client, &["get", "namespaces", "-o", "json"]).await;
    let active = ns_v["items"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter(|n| n["status"]["phase"] == "Active")
                .count()
        })
        .unwrap_or(0);
    eprintln!("parsed active namespaces: {active}");
    let out = client
        .exec_capture(
            "cluster-control-plane",
            vec![
                "kubectl".to_string(),
                "--kubeconfig=/etc/kubernetes/admin.conf".to_string(),
                "get".into(),
                "--raw".into(),
                "/readyz?verbose".into(),
            ],
        )
        .await
        .expect("readyz");
    eprintln!(
        "readyz starts_with_ok={} contains_failed={} first_line={:?}",
        out.trim_start().starts_with("ok"),
        out.contains("failed"),
        out.trim().lines().next().unwrap_or("")
    );

    // Hammer: 10 back-to-back poll rounds like the UI does (summary-ish
    // burst: 5 execs per round, overlapping rounds allowed) to catch
    // intermittent failures under load.
    let mut fails = 0;
    for round in 0..10 {
        for args in [
            vec!["version", "-o", "json"],
            vec!["get", "nodes", "-o", "json"],
            vec!["get", "pods", "--all-namespaces", "-o", "json"],
            vec!["get", "namespaces", "-o", "json"],
            vec![
                "get",
                "events",
                "--all-namespaces",
                "--sort-by=.lastTimestamp",
                "-o",
                "json",
            ],
        ] {
            let mut cmd = vec![
                "kubectl".to_string(),
                "--kubeconfig=/etc/kubernetes/admin.conf".to_string(),
            ];
            cmd.extend(args.iter().map(|s| s.to_string()));
            if let Err(e) = client.exec_capture("cluster-control-plane", cmd).await {
                fails += 1;
                eprintln!("round {round} FAIL {:?} -> {e:#}", args.first());
            }
        }
    }
    eprintln!("hammer: {fails} failures / 50 execs");
}

#[cfg(test)]
mod listing_parsers_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn namespaces_default_phase_and_parse_age() {
        let v = json!({
            "items": [
                {
                    "metadata": { "name": "default", "creationTimestamp": "2026-01-02T03:04:05Z" },
                    "status": { "phase": "Terminating" }
                },
                { "metadata": { "name": "kube-system" } }
            ]
        });
        let out = parse_namespaces(&v);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].name, "default");
        assert_eq!(out[0].status, "Terminating");
        assert!(out[0].created.is_some(), "a timestamp must become an epoch");
        // A namespace whose status has not been reported yet is Active.
        assert_eq!(out[1].name, "kube-system");
        assert_eq!(out[1].status, "Active");
        assert_eq!(out[1].created, None);
    }

    #[test]
    fn ingresses_collect_hosts_address_tls() {
        let v = json!({
            "items": [{
                "metadata": {
                    "name": "web",
                    "namespace": "shop",
                    "creationTimestamp": "2026-01-02T03:04:05Z"
                },
                "spec": {
                    "ingressClassName": "nginx",
                    "rules": [
                        { "host": "a.example.com" },
                        { "host": "" },
                        { "host": "a.example.com" }
                    ],
                    "tls": [{ "secretName": "tls" }]
                },
                "status": { "loadBalancer": { "ingress": [{ "ip": "10.0.0.9" }] } }
            }]
        });
        let out = parse_ingresses(&v);
        assert_eq!(out.len(), 1);
        let ing = &out[0];
        assert_eq!(ing.name, "web");
        assert_eq!(ing.namespace, "shop");
        assert_eq!(ing.class_name, "nginx");
        // A host-less rule is "*"; repeats collapse but order is kept.
        assert_eq!(ing.hosts, "a.example.com, *");
        assert_eq!(ing.address, "10.0.0.9");
        assert!(ing.tls);
        assert!(ing.created.is_some());
    }

    #[test]
    fn pvs_join_claim_and_read_capacity() {
        let v = json!({
            "items": [
                {
                    "metadata": { "name": "pv-a" },
                    "spec": {
                        "capacity": { "storage": "10Gi" },
                        "accessModes": ["ReadWriteOnce", "ReadOnlyMany"],
                        "persistentVolumeReclaimPolicy": "Delete",
                        "storageClassName": "standard",
                        "claimRef": { "namespace": "app", "name": "data" }
                    },
                    "status": { "phase": "Bound" }
                },
                {
                    "metadata": { "name": "pv-b" },
                    "spec": {
                        "capacity": { "storage": "5Gi" },
                        "accessModes": ["ReadWriteOnce"],
                        "persistentVolumeReclaimPolicy": "Retain"
                    },
                    "status": { "phase": "Available" }
                }
            ]
        });
        let out = parse_pvs(&v);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].name, "pv-a");
        assert_eq!(out[0].claim, "app/data");
        assert_eq!(out[0].capacity, "10Gi");
        assert_eq!(out[0].access_modes, "ReadWriteOnce, ReadOnlyMany");
        assert_eq!(out[0].reclaim_policy, "Delete");
        assert_eq!(out[0].storage_class, "standard");
        assert_eq!(out[0].status, "Bound");
        // An unbound volume has no claim and no storage class.
        assert_eq!(out[1].claim, "");
        assert_eq!(out[1].status, "Available");
        assert_eq!(out[1].storage_class, "");
    }
}

#[cfg(test)]
mod auto_start_tests {
    use super::*;
    use crate::config::{AppConfig, KindClusterPrefs};

    fn prefs(auto: bool) -> KindClusterPrefs {
        KindClusterPrefs {
            auto_start: auto,
            ..Default::default()
        }
    }

    #[test]
    fn master_switch_gates_every_cluster() {
        let mut cfg = AppConfig::default();
        cfg.kind_cluster_prefs.insert("a".into(), prefs(true));
        cfg.kind_cluster_prefs.insert("b".into(), prefs(false));

        cfg.kind_auto_start = false;
        assert!(auto_start_names(&cfg).is_empty());

        cfg.kind_auto_start = true;
        assert_eq!(auto_start_names(&cfg), vec!["a".to_string()]);
    }

    #[test]
    fn names_are_sorted_and_unmarked_clusters_skipped() {
        let mut cfg = AppConfig {
            kind_auto_start: true,
            ..AppConfig::default()
        };
        cfg.kind_cluster_prefs.insert("zeta".into(), prefs(true));
        cfg.kind_cluster_prefs.insert("alpha".into(), prefs(true));
        cfg.kind_cluster_prefs.insert("mid".into(), prefs(false));

        assert_eq!(
            auto_start_names(&cfg),
            vec!["alpha".to_string(), "zeta".to_string()]
        );
    }

    #[test]
    fn restored_ineligible_cluster_is_stopped_but_preexisting_is_kept() {
        // A real stopped→running transition uses threshold 0: every ineligible
        // running cluster goes, regardless of when it started.
        assert!(should_stop_restored(false, 10, 0));
        // First tick after launch only stops containers started at/after it,
        // so a cluster that was already running is left alone.
        assert!(should_stop_restored(false, 100, 100));
        assert!(!should_stop_restored(false, 99, 100));
        // Marked clusters are never stopped by the reconciler.
        assert!(!should_stop_restored(true, 100, 0));
    }
}
