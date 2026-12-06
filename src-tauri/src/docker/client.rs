use std::path::Path;

use bollard::Docker;
use futures_util::StreamExt;

use super::models::{
    limits_from_host_config, BuildOptions, BuildStep, ContainerDetails, ContainerItem,
    ContainerStats, DfReport, EngineInfo, EnvVar, Healthcheck, ImageHistoryEntry, ImageItem,
    NetworkItem, PortMapping, PortProtocol, PublishedPort, ResourceLimits, RunConfig, VolumeItem,
    VolumeMount,
};

/// A value cached with the moment it was fetched, shared across clones.
type TimedCache<T> = std::sync::Arc<tokio::sync::RwLock<Option<(std::time::Instant, T)>>>;

#[derive(Clone)]
struct CachedNetworks {
    items: Vec<NetworkItem>,
    sets: std::sync::Arc<(
        std::collections::HashSet<String>,
        std::collections::HashSet<String>,
    )>,
}

/// How long container RW-layer sizes are reused before a background re-walk.
const CONTAINER_SIZES_TTL: std::time::Duration = std::time::Duration::from_secs(300);
/// Cap on `container_logs_since` capture so chatty containers cannot OOM the app.
const MAX_LOG_BYTES: usize = 16 * 1024 * 1024;

struct ResetFlagOnDrop(std::sync::Arc<std::sync::atomic::AtomicBool>);
impl Drop for ResetFlagOnDrop {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::Release);
    }
}

#[derive(Clone)]
pub struct DockerClient {
    docker: Docker,
    network_cache: TimedCache<CachedNetworks>,
    sizes_cache: TimedCache<std::collections::HashMap<String, u64>>,
    sizes_refreshing: std::sync::Arc<std::sync::atomic::AtomicBool>,
    sizes_cold_flight: std::sync::Arc<tokio::sync::Mutex<()>>,
}

/// Snapshot images committed by `kind_snapshots` must be hidden from the
/// generic Images list and protected from prune/delete.
pub fn is_snapshot_image(tags: &[String]) -> bool {
    tags.iter().any(|t| t.starts_with("hsx2dock-snap/"))
}

/// A stopped container is a prune candidate unless it is a kind node — those
/// carry the cluster and must survive every cleanup pass.
fn pruneable_container(state: &str, kind_cluster: Option<&str>) -> bool {
    kind_cluster.is_none() && matches!(state, "exited" | "dead" | "created")
}

/// kind's network and Docker's built-ins are never prune candidates.
const EXEC_OUTPUT_CAP: usize = 32 * 1024 * 1024;

/// Time allowed for one captured exec (see [`DockerClient::exec_capture`]).
fn exec_budget(cmd: &[String]) -> std::time::Duration {
    use std::time::Duration;
    let mutating = cmd.iter().any(|a| {
        matches!(
            a.as_str(),
            "drain" | "rollout" | "apply" | "wait" | "delete" | "create" | "replace" | "cordon"
                | "uncordon" | "scale" | "patch"
        )
    });
    let asked = cmd.iter().find_map(|a| {
        let v = a.strip_prefix("--timeout=")?;
        let (num, unit) = v.split_at(v.find(|c: char| !c.is_ascii_digit()).unwrap_or(v.len()));
        let n: u64 = num.parse().ok()?;
        Some(match unit {
            "m" => n.saturating_mul(60),
            "h" => n.saturating_mul(3600),
            _ => n,
        })
    });
    let base = if mutating { 180 } else { 30 };
    Duration::from_secs(asked.map_or(base, |t| base.max(t.saturating_add(30))))
}

/// Docker names anonymous volumes with a random 64-hex id.
fn is_anonymous_volume(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn pruneable_network(name: &str, protected: bool) -> bool {
    !protected && !matches!(name, "bridge" | "host" | "none")
}

impl DockerClient {
    pub fn connect(socket: Option<&Path>) -> anyhow::Result<Self> {
        let docker = match socket {
            Some(p) => {
                let host = format!("unix://{}", p.display());
                Docker::connect_with_unix(&host, 120, bollard::API_DEFAULT_VERSION)?
            }
            None => Docker::connect_with_socket_defaults()?,
        };
        let network_cache = std::sync::Arc::new(tokio::sync::RwLock::new(None));
        let sizes_cache = std::sync::Arc::new(tokio::sync::RwLock::new(None));
        let sizes_refreshing = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let sizes_cold_flight = std::sync::Arc::new(tokio::sync::Mutex::new(()));
        Ok(Self {
            docker,
            network_cache,
            sizes_cache,
            sizes_refreshing,
            sizes_cold_flight,
        })
    }

    /// Connects to an explicit endpoint.
    ///
    /// `kind` is `"local"`, `"tcp"` or `"ssh"`; the local kind needs the
    /// engine socket. TLS-terminated daemons are not supported yet, so a
    /// failure here is reported rather than silently retried over plain HTTP.
    pub fn connect_for_endpoint(
        kind: &str,
        uri: &str,
        socket: Option<&Path>,
    ) -> anyhow::Result<Self> {
        let docker = match kind {
            "local" => match socket {
                Some(p) => Docker::connect_with_unix(
                    &format!("unix://{}", p.display()),
                    120,
                    bollard::API_DEFAULT_VERSION,
                )?,
                None => Docker::connect_with_socket_defaults()?,
            },
            "tcp" => {
                let host = normalize_tcp_uri(uri)?;
                Docker::connect_with_http(&host, 120, bollard::API_DEFAULT_VERSION)?
            }
            "ssh" => {
                let host = normalize_ssh_uri(uri)?;
                // No explicit keypair: bollard falls back to the agent and the
                // user's default identity files, exactly like the ssh CLI.
                Docker::connect_with_ssh(&host, 120, bollard::API_DEFAULT_VERSION, None)?
            }
            other => anyhow::bail!("Unsupported endpoint kind: {other}"),
        };
        let network_cache = std::sync::Arc::new(tokio::sync::RwLock::new(None));
        let sizes_cache = std::sync::Arc::new(tokio::sync::RwLock::new(None));
        let sizes_refreshing = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let sizes_cold_flight = std::sync::Arc::new(tokio::sync::Mutex::new(()));
        Ok(Self {
            docker,
            network_cache,
            sizes_cache,
            sizes_refreshing,
            sizes_cold_flight,
        })
    }

    /// The daemon's reported version, used to label a reachable endpoint.
    pub async fn version_string(&self) -> anyhow::Result<String> {
        let v = self.docker.version().await?;
        Ok(v.version.unwrap_or_default())
    }

    /// Real daemon health check: the Engine API must answer.
    /// A present-but-stale socket file alone does not count as healthy.
    pub async fn is_healthy(&self) -> bool {
        // Bounded: a wedged daemon must not hang every command that asks.
        matches!(
            tokio::time::timeout(std::time::Duration::from_secs(3), self.docker.ping()).await,
            Ok(Ok(_))
        )
    }

    pub async fn ping(&self) -> anyhow::Result<()> {
        tokio::time::timeout(std::time::Duration::from_secs(5), self.docker.ping())
            .await
            .map_err(|_| anyhow::anyhow!("docker ping timed out after 5s"))??;
        Ok(())
    }

    pub async fn engine_info(&self) -> anyhow::Result<EngineInfo> {
        let v = self.docker.version().await?;
        let info = self.docker.info().await?;
        Ok(EngineInfo {
            version: v.version.unwrap_or_default(),
            api_version: v.api_version.unwrap_or_default(),
            os: v.os.unwrap_or_default(),
            kernel: v.kernel_version.unwrap_or_default(),
            arch: v.arch.unwrap_or_default(),
            containers_running: info.containers_running.unwrap_or(0),
            containers_stopped: info.containers_stopped.unwrap_or(0),
            containers_paused: info.containers_paused.unwrap_or(0),
            images: info.images.unwrap_or(0),
            storage_driver: info.driver.unwrap_or_default(),
            root_dir: info.docker_root_dir.unwrap_or_default(),
            cgroup_driver: info
                .cgroup_driver
                .map(|d| format!("{:?}", d))
                .unwrap_or_default(),
            n_cpu: info.ncpu.unwrap_or(0),
            mem_total: info.mem_total.unwrap_or(0),
        })
    }

    /// Disk usage per container (bytes written to its RW layer).
    /// `size=true` makes the daemon walk each container's layer: ~12s of
    /// dockerd CPU with ~30 containers on fuse-overlayfs, and RSS jumps by
    /// hundreds of MB. A 60s cache meant that walk ran every minute while the
    /// Containers page was open (20% of a core, idle). RW-layer sizes change
    /// slowly, so the answer is kept for [`CONTAINER_SIZES_TTL`] and served
    /// stale-while-revalidate: only the very first call waits for a walk.
    pub async fn container_sizes(&self) -> anyhow::Result<std::collections::HashMap<String, u64>> {
        use std::sync::atomic::Ordering;
        let cached = self.sizes_cache.read().await.clone();
        if let Some((ts, map)) = cached {
            if ts.elapsed() >= CONTAINER_SIZES_TTL
                && !self.sizes_refreshing.swap(true, Ordering::AcqRel)
            {
                let this = self.clone();
                tokio::spawn(async move {
                    let _reset = ResetFlagOnDrop(this.sizes_refreshing.clone());
                    // Bounded so a wedged daemon cannot leave the flag set.
                    let _ = tokio::time::timeout(std::time::Duration::from_secs(120), this.walk_sizes()).await;
                });
            }
            return Ok(map);
        }
        // Cold cache: one caller walks, concurrent callers wait for it.
        let _turn = self.sizes_cold_flight.lock().await;
        if let Some((_, map)) = self.sizes_cache.read().await.clone() {
            return Ok(map);
        }
        self.walk_sizes().await
    }

    /// The expensive pass itself. The lock is taken only to store the
    /// result, so readers keep getting the previous map during the walk.
    async fn walk_sizes(&self) -> anyhow::Result<std::collections::HashMap<String, u64>> {
        let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
            .all(true)
            .size(true)
            .build();
        let list = self.docker.list_containers(Some(opts)).await?;
        let map: std::collections::HashMap<String, u64> = list
            .into_iter()
            .filter_map(|c| {
                let id = c.id?;
                let bytes = c.size_rw.unwrap_or(0).max(0) as u64;
                Some((id, bytes))
            })
            .collect();
        *self.sizes_cache.write().await = Some((std::time::Instant::now(), map.clone()));
        Ok(map)
    }

    /// One-shot exec: runs `cmd` inside `container`, returns combined stdout+stderr.
    /// Errors on non-zero exit. Used for kubectl queries inside kind nodes.
    pub async fn exec_capture(&self, container: &str, cmd: Vec<String>) -> anyhow::Result<String> {
        // A kubectl against a dead API server can block for minutes, so every
        // exec is bounded. Queries get 30s; mutating kubectl verbs get the
        // time they asked for (`--timeout=`) plus a margin, or 3 minutes — a
        // flat 30s failed a 45s drain while kubectl kept running in the node.
        let limit = exec_budget(&cmd);
        match tokio::time::timeout(limit, self.exec_capture_unbounded(container, cmd)).await {
            Ok(r) => r,
            Err(_) => anyhow::bail!("exec in {container} timed out after {}s", limit.as_secs()),
        }
    }

    async fn exec_capture_unbounded(&self, container: &str, cmd: Vec<String>) -> anyhow::Result<String> {
        use anyhow::Context;
        use bollard::container::LogOutput;
        use bollard::exec::StartExecResults;
        use bollard::models::ExecConfig;

        let exec = self
            .docker
            .create_exec(
                container,
                ExecConfig {
                    attach_stdout: Some(true),
                    attach_stderr: Some(true),
                    cmd: Some(cmd),
                    ..Default::default()
                },
            )
            .await
            .with_context(|| format!("create exec in {container}"))?;
        let id = exec.id;
        let started = self
            .docker
            .start_exec(&id, None)
            .await
            .with_context(|| format!("start exec in {container}"))?;
        let StartExecResults::Attached { mut output, .. } = started else {
            anyhow::bail!("engine started this exec detached");
        };
        let mut out: Vec<u8> = Vec::new();
        let mut truncated = false;
        while let Some(frame) = output.next().await {
            match frame {
                Ok(LogOutput::StdOut { message })
                | Ok(LogOutput::StdErr { message })
                | Ok(LogOutput::Console { message }) => {
                    // Bounded: a runaway command must not grow app memory
                    // without limit. The stream is still drained so the exec
                    // finishes and reports its exit code.
                    if out.len() + message.len() <= EXEC_OUTPUT_CAP {
                        out.extend_from_slice(&message);
                    } else {
                        truncated = true;
                    }
                }
                Ok(_) => {}
                Err(e) => anyhow::bail!("exec stream error: {e}"),
            }
        }
        let inspect = self.docker.inspect_exec(&id).await?;
        if let Some(code) = inspect.exit_code {
            if code != 0 {
                anyhow::bail!(
                    "command exited with {code}: {}",
                    String::from_utf8_lossy(&out).trim()
                );
            }
        }
        // A cut-off payload is not a smaller answer: half a JSON listing fails
        // to parse with no hint why. Say what happened instead.
        if truncated {
            anyhow::bail!(
                "output exceeded the {} MiB capture limit; narrow the command \
                 (a namespace, a selector, --tail)",
                EXEC_OUTPUT_CAP / (1024 * 1024)
            );
        }
        Ok(String::from_utf8_lossy(&out).into_owned())
    }

    /// Applies CPU/memory caps to an existing (running or stopped) container.
    /// `cpu_m` in millicores, `mem_mb` in MiB; `None` leaves the field alone.
    /// Used to cap kind node containers so clusters can't starve the host.
    pub async fn update_container_caps(
        &self,
        id: &str,
        cpu_m: Option<u32>,
        mem_mb: Option<u32>,
    ) -> anyhow::Result<()> {
        use bollard::models::ContainerUpdateBody;

        let mut body = ContainerUpdateBody::default();
        if let Some(m) = cpu_m.filter(|v| *v > 0) {
            // quota = cores × 100_000 µs per 100 ms period; millicores → ×100
            body.cpu_quota = Some((m as i64) * 100);
        }
        if let Some(mb) = mem_mb.filter(|v| *v > 0) {
            let bytes = mb as i64 * 1024 * 1024;
            body.memory = Some(bytes);
            // memory_swap must be >= memory or some daemons reject the update
            body.memory_swap = Some(bytes * 2);
        }
        self.docker.update_container(id, body).await?;
        Ok(())
    }

    /// Rewrites a container's restart policy. kind nodes are created with
    /// `on-failure:1`, which lets Docker bring a cluster back on its own when
    /// the engine starts; the app pins them to `"no"` so only its own
    /// auto-start logic decides what runs.
    pub async fn update_restart_policy(&self, id: &str, policy: &str) -> anyhow::Result<()> {
        use bollard::models::{ContainerUpdateBody, RestartPolicy, RestartPolicyNameEnum as B};
        let name = match policy {
            "always" => B::ALWAYS,
            "unless-stopped" => B::UNLESS_STOPPED,
            "on-failure" => B::ON_FAILURE,
            _ => B::NO,
        };
        let body = ContainerUpdateBody {
            restart_policy: Some(RestartPolicy {
                name: Some(name),
                maximum_retry_count: None,
            }),
            ..Default::default()
        };
        self.docker.update_container(id, body).await?;
        Ok(())
    }

    pub async fn list_containers(&self, all: bool) -> anyhow::Result<Vec<ContainerItem>> {
        let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
            .all(all)
            .build();
        let list = self.docker.list_containers(Some(opts)).await?;
        // When the network list cannot be read, no network is called broken:
        // an empty set flagged every container (bridge included) for repair.
        let (networks_known, live_sets) = match self
            .cached_network_sets(std::time::Duration::from_secs(15))
            .await
        {
            Ok(sets) => (true, Some(sets)),
            Err(_) => (false, None),
        };
        let empty_sets = std::sync::Arc::new((
            std::collections::HashSet::new(),
            std::collections::HashSet::new(),
        ));
        let sets_ref = live_sets.as_deref().unwrap_or(&empty_sets);
        let live_net_ids = &sets_ref.0;
        let live_net_names = &sets_ref.1;

        Ok(list
            .into_iter()
            .map(|c| {
                let labels = c.labels.unwrap_or_default();
                let compose_project = labels
                    .get("com.docker.compose.project")
                    .filter(|s| !s.is_empty())
                    .cloned();
                let compose_service = labels
                    .get("com.docker.compose.service")
                    .filter(|s| !s.is_empty())
                    .cloned();
                let kind_cluster = labels
                    .get("io.x-k8s.kind.cluster")
                    .filter(|s| !s.is_empty())
                    .cloned();
                let id = c.id.clone().unwrap_or_default();
                let names = c.names.unwrap_or_default();
                let name = names
                    .first()
                    .map(|n| n.trim_start_matches('/').to_string())
                    .unwrap_or_default();
                let state = c
                    .state
                    .map(|s| format!("{:?}", s).to_lowercase())
                    .unwrap_or_default();

                let mut networks = Vec::new();
                let mut broken_networks = Vec::new();
                if let Some(ns) = c.network_settings.and_then(|n| n.networks) {
                    for (net_name, net_cfg) in ns {
                        let net_id = net_cfg.network_id.unwrap_or_default();
                        // Broken: its NetworkID is gone from the live networks, or
                        // (no id) its name is. Unknown when the list failed.
                        let builtin = matches!(net_name.as_str(), "bridge" | "host" | "none");
                        let id_gone = !net_id.is_empty() && !live_net_ids.contains(&net_id);
                        let name_gone = !live_net_names.contains(&net_name) && !builtin;
                        if networks_known && (id_gone || name_gone) {
                            broken_networks.push(net_name.clone());
                        }
                        networks.push(net_name);
                    }
                }
                // The engine sends networks as a map; its order changes from
                // one listing to the next, so the cards would reshuffle.
                sort_names(&mut networks);
                sort_names(&mut broken_networks);

                ContainerItem {
                    short_id: id.chars().take(12).collect(),
                    id,
                    name,
                    image: c.image.unwrap_or_default(),
                    running: state == "running",
                    state,
                    status: c.status.unwrap_or_default(),
                    created: c.created.unwrap_or(0),
                    ports: c
                        .ports
                        .as_deref()
                        .map(Self::format_ports_static)
                        .unwrap_or_default(),
                    published_ports: c
                        .ports
                        .as_deref()
                        .map(Self::published_ports_static)
                        .unwrap_or_default(),
                    compose_project,
                    compose_service,
                    kind_cluster,
                    networks,
                    broken_networks,
                }
            })
            .collect())
    }

    /// Format container port bindings the way `docker ps` does, e.g.
    /// `0.0.0.0:8080->80/tcp, 127.0.0.1:5432->5432/tcp`, or `443/tcp` for a
    /// port that is only exposed. The bind address is kept on purpose: the UI
    /// flags mappings that are reachable beyond loopback.
    pub fn format_ports_static(ports: &[bollard::models::PortSummary]) -> String {
        ports
            .iter()
            .map(|p| {
                let proto = p.typ.as_ref().map(|t| t.to_string()).unwrap_or_default();
                let target = if proto.is_empty() {
                    p.private_port.to_string()
                } else {
                    format!("{}/{}", p.private_port, proto)
                };
                match p.public_port {
                    Some(pub_port) => match p.ip.as_deref().filter(|ip| !ip.is_empty()) {
                        Some(ip) => format!("{ip}:{pub_port}->{target}"),
                        None => format!("{pub_port}->{target}"),
                    },
                    None => target,
                }
            })
            .collect::<Vec<_>>()
            .join(", ")
    }

    /// Structured counterpart of [`Self::format_ports_static`]: only bindings
    /// that are actually published on the host, which is what the exposure
    /// check in the UI cares about.
    pub fn published_ports_static(ports: &[bollard::models::PortSummary]) -> Vec<PublishedPort> {
        let mut out: Vec<PublishedPort> = Vec::new();
        let mut seen_wildcard = std::collections::HashSet::new();
        for p in ports {
            let Some(host_port) = p.public_port else { continue };
            let host_ip = p.ip.clone().unwrap_or_default();
            let protocol = p.typ.as_ref().map(|t| t.to_string()).unwrap_or_default();
            if matches!(host_ip.as_str(), "0.0.0.0" | "::" | "[::]" | "")
                && !seen_wildcard.insert((host_port, p.private_port, protocol.clone()))
            {
                continue;
            }
            out.push(PublishedPort {
                host_ip,
                host_port,
                container_port: p.private_port,
                protocol,
            });
        }
        out
    }

    pub async fn start_container(&self, id: &str) -> anyhow::Result<()> {
        self.docker
            .start_container(id, None::<bollard::query_parameters::StartContainerOptions>)
            .await?;
        Ok(())
    }

    pub async fn stop_container(&self, id: &str) -> anyhow::Result<()> {
        self.stop_container_with_timeout(id, None).await
    }

    pub async fn stop_container_with_timeout(
        &self,
        id: &str,
        timeout_secs: Option<i64>,
    ) -> anyhow::Result<()> {
        let opts = timeout_secs.map(|t| {
            bollard::query_parameters::StopContainerOptionsBuilder::default()
                .t(i32::try_from(t).unwrap_or(i32::MAX))
                .build()
        });
        self.docker.stop_container(id, opts).await?;
        Ok(())
    }

    pub async fn restart_container(&self, id: &str) -> anyhow::Result<()> {
        self.docker.restart_container(id, None).await?;
        Ok(())
    }

    pub async fn remove_container(&self, id: &str, force: bool) -> anyhow::Result<()> {
        self.remove_container_with(id, force, true).await
    }

    /// `remove_container` with control over the container's anonymous
    /// volumes (`volumes=false` leaves them on disk).
    pub async fn remove_container_with(&self, id: &str, force: bool, volumes: bool) -> anyhow::Result<()> {
        let opts = bollard::query_parameters::RemoveContainerOptionsBuilder::default()
            .force(force)
            .v(volumes)
            .build();
        self.docker.remove_container(id, Some(opts)).await?;
        Ok(())
    }

    /// Remove stopped containers, never kind cluster nodes.
    ///
    /// The Docker prune API has no reliable negative label filter, and a
    /// stopped kind node is exactly what a "stopped containers" prune would
    /// eat — deleting it destroys the cluster. Selection happens here instead.
    pub async fn prune_containers(&self) -> anyhow::Result<u64> {
        let mut removed = 0u64;
        for container in self.list_containers(true).await? {
            if !pruneable_container(&container.state, container.kind_cluster.as_deref()) {
                continue;
            }
            let opts = bollard::query_parameters::RemoveContainerOptionsBuilder::default()
                .v(true)
                .build();
            if self
                .docker
                .remove_container(&container.id, Some(opts))
                .await
                .is_ok()
            {
                removed += 1;
            }
        }
        Ok(removed)
    }

    /// One stats sample with a correct CPU %: the daemon waits for a second
    /// cycle so `precpu` is a real baseline (~1s). Use for one-off reads.
    pub async fn container_stats(&self, id: &str) -> anyhow::Result<ContainerStats> {
        self.container_stats_opt(id, false).await
    }

    /// Immediate sample without a CPU baseline (`cpu_percent` is 0). The
    /// caller diffs consecutive samples via [`ContainerStats::cpu_percent_since`].
    pub async fn container_stats_one_shot(&self, id: &str) -> anyhow::Result<ContainerStats> {
        self.container_stats_opt(id, true).await
    }

    async fn container_stats_opt(&self, id: &str, one_shot: bool) -> anyhow::Result<ContainerStats> {
        let opts = bollard::query_parameters::StatsOptionsBuilder::default()
            .stream(false)
            .one_shot(one_shot)
            .build();
        let mut stream = self.docker.stats(id, Some(opts));
        if let Some(stat) = stream.next().await {
            let stat = stat?;
            let cpu = stat.cpu_stats.as_ref();
            let pre = stat.precpu_stats.as_ref();
            let mut cpu_percent = 0.0f64;
            if let (Some(c), Some(p)) = (cpu, pre) {
                let cpu_total = c
                    .cpu_usage
                    .as_ref()
                    .and_then(|u| u.total_usage)
                    .unwrap_or(0) as f64;
                let pre_total = p
                    .cpu_usage
                    .as_ref()
                    .and_then(|u| u.total_usage)
                    .unwrap_or(0) as f64;
                let sys = c.system_cpu_usage.unwrap_or(0) as f64;
                let pre_sys = p.system_cpu_usage.unwrap_or(0) as f64;
                let cpu_delta = cpu_total - pre_total;
                let sys_delta = sys - pre_sys;
                let online = c
                    .online_cpus
                    .map(|v| v as u64)
                    .or_else(|| {
                        c.cpu_usage
                            .as_ref()
                            .and_then(|u| u.percpu_usage.as_ref().map(|v| v.len() as u64))
                    })
                    .unwrap_or(1)
                    .max(1) as f64;
                // One-shot samples carry an empty precpu block: a "delta"
                // against zero is the lifetime average, not current load.
                if !one_shot && pre_sys > 0.0 && sys_delta > 0.0 && cpu_delta >= 0.0 {
                    cpu_percent = (cpu_delta / sys_delta) * online * 100.0;
                }
            }
            let cpu_total = cpu
                .and_then(|c| c.cpu_usage.as_ref())
                .and_then(|u| u.total_usage)
                .unwrap_or(0);
            let system_total = cpu.and_then(|c| c.system_cpu_usage).unwrap_or(0);
            let online_cpus = cpu
                .and_then(|c| {
                    c.online_cpus.map(|v| v as u64).or_else(|| {
                        c.cpu_usage
                            .as_ref()
                            .and_then(|u| u.percpu_usage.as_ref().map(|v| v.len() as u64))
                    })
                })
                .unwrap_or(1)
                .max(1);
            let mem_usage = stat
                .memory_stats
                .as_ref()
                .and_then(|m| m.usage)
                .unwrap_or(0);
            let mem_limit = stat
                .memory_stats
                .as_ref()
                .and_then(|m| m.limit)
                .unwrap_or(0);
            return Ok(ContainerStats {
                cpu_percent: (cpu_percent * 100.0).round() / 100.0,
                mem_usage,
                mem_limit,
                net_rx: stat
                    .networks
                    .as_ref()
                    .map(|n| n.values().map(|s| s.rx_bytes.unwrap_or(0)).sum())
                    .unwrap_or(0),
                net_tx: stat
                    .networks
                    .as_ref()
                    .map(|n| n.values().map(|s| s.tx_bytes.unwrap_or(0)).sum())
                    .unwrap_or(0),
                cpu_total,
                system_total,
                online_cpus,
            });
        }
        Ok(ContainerStats::default())
    }

    pub async fn container_logs(&self, id: &str, tail: &str, timestamps: bool) -> anyhow::Result<String> {
        self.container_logs_since(id, tail, timestamps, None).await
    }

    /// [`Self::container_logs`] limited to lines at or after `since` (unix
    /// seconds). Lets a live view poll only what is new instead of re-reading
    /// the whole tail every refresh.
    pub async fn container_logs_since(
        &self,
        id: &str,
        tail: &str,
        timestamps: bool,
        since: Option<i64>,
    ) -> anyhow::Result<String> {
        self.container_logs_capped(id, tail, timestamps, since, MAX_LOG_BYTES)
            .await
    }

    /// [`Self::container_logs_since`] with an explicit byte cap so callers like
    /// MCP can request smaller tails without allocating a 16 MiB buffer.
    pub async fn container_logs_capped(
        &self,
        id: &str,
        tail: &str,
        timestamps: bool,
        since: Option<i64>,
        max_bytes: usize,
    ) -> anyhow::Result<String> {
        let mut builder = bollard::query_parameters::LogsOptionsBuilder::default()
            .stdout(true)
            .stderr(true)
            .tail(tail)
            .timestamps(timestamps);
        if let Some(since) = since.filter(|s| *s > 0) {
            builder = builder.since(i32::try_from(since).unwrap_or(i32::MAX));
        }
        let opts = builder.build();
        let mut raw = Vec::new();
        let mut stream = self.docker.logs(id, Some(opts));
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            let bytes = chunk.into_bytes();
            if max_bytes == 0 {
                continue;
            }
            if bytes.len() >= max_bytes {
                raw.clear();
                raw.extend_from_slice(&bytes[bytes.len() - max_bytes..]);
            } else if raw.len() + bytes.len() > max_bytes {
                let overflow = raw.len() + bytes.len() - max_bytes;
                raw.drain(..overflow);
                raw.extend_from_slice(&bytes);
            } else {
                raw.extend_from_slice(&bytes);
            }
        }
        Ok(String::from_utf8_lossy(&raw).into_owned())
    }

    /// Every image, including kind's node images. Callers that render lists
    /// for the user should use [`Self::list_images_visible`] so core images
    /// stay out of reach.
    pub async fn list_images(&self) -> anyhow::Result<Vec<ImageItem>> {
        let opts = bollard::query_parameters::ListImagesOptionsBuilder::default().build();
        let list = self.docker.list_images(Some(opts)).await?;
        Ok(list
            .into_iter()
            .map(|i| {
                let id = i.id;
                let tags = i.repo_tags;
                ImageItem {
                    short_id: id.chars().take(12).collect(),
                    id,
                    tags,
                    size: i.size,
                    created: i.created,
                }
            })
            .collect())
    }

    /// Summaries of kind node containers — every one carries
    /// `io.x-k8s.kind.cluster`, whatever image it was created from.
    async fn kind_node_containers(&self) -> anyhow::Result<Vec<bollard::models::ContainerSummary>> {
        // Filtered by the daemon: listing every container to keep a handful of
        // nodes cost a full list on each image list/remove/prune.
        let filters: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::from([(
            "label".to_string(),
            vec![crate::docker::kind::CLUSTER_LABEL.to_string()],
        )]);
        let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
            .all(true)
            .filters(&filters)
            .build();
        Ok(self
            .docker
            .list_containers(Some(opts))
            .await?
            .into_iter()
            .filter(|c| {
                c.labels
                    .as_ref()
                    .map(|l| l.contains_key(crate::docker::kind::CLUSTER_LABEL))
                    .unwrap_or(false)
            })
            .collect())
    }

    /// Image IDs (without the `sha256:` prefix) that kind node containers were
    /// created from. A node image may be retagged or referenced only by digest,
    /// so the tag list alone cannot identify it — the nodes themselves are the
    /// proof that the image is load-bearing.
    pub async fn kind_node_image_ids(&self) -> anyhow::Result<std::collections::HashSet<String>> {
        Ok(self
            .kind_node_containers()
            .await?
            .into_iter()
            .filter_map(|c| c.image_id)
            .map(|id| id.trim_start_matches("sha256:").to_string())
            .collect())
    }

    /// Images the user may see and delete: kind node images are hidden because
    /// removing one breaks every cluster that uses it.
    pub async fn list_images_visible(
        &self,
        configured_kind_image: Option<&str>,
    ) -> anyhow::Result<Vec<ImageItem>> {
        // Container-derived IDs catch retagged / digest-only node images that
        // the tag check cannot see. A failure here only degrades to the tag
        // check rather than taking the whole image list down.
        let kind_images = self.kind_node_image_ids().await.unwrap_or_default();
        Ok(self
            .list_images()
            .await?
            .into_iter()
            .filter(|i| {
                !crate::docker::kind::is_kind_image(&i.tags, configured_kind_image)
                    && !is_snapshot_image(&i.tags)
                    && !kind_images.contains(i.id.trim_start_matches("sha256:"))
            })
            .collect())
    }

    /// Tags (repo:tag) currently attached to an image, used to decide whether
    /// removing it would take a kind node image with it.
    pub async fn image_repo_tags(&self, id: &str) -> anyhow::Result<Vec<String>> {
        let info = self.docker.inspect_image(id).await?;
        Ok(info.repo_tags.unwrap_or_default())
    }

    /// Size in bytes of one image, `None` when it cannot be inspected.
    pub async fn image_size(&self, id: &str) -> Option<u64> {
        let info = self.docker.inspect_image(id).await.ok()?;
        info.size.map(|s| s.max(0) as u64)
    }

    pub async fn remove_image(&self, id: &str, force: bool) -> anyhow::Result<()> {
        let opts = bollard::query_parameters::RemoveImageOptionsBuilder::default()
            .force(force)
            .build();
        self.docker.remove_image(id, Some(opts), None).await?;
        Ok(())
    }

    pub async fn prune_images(&self) -> anyhow::Result<(u64, u64)> {
        self.prune_images_mode(true, None).await
    }

    /// Prunes images with mode selection:
    /// - `dangling_only: true`: removes only untagged/dangling images (`dangling=true`), used by background auto-clean.
    /// - `dangling_only: false`: removes all unreferenced/unused images not used by any container,
    ///   while strictly protecting Kubernetes / Kind cluster node images.
    ///
    /// `configured_kind_image` is the node image set in Settings; a custom one
    /// (a mirror, a pinned digest) has no `kindest/` tag, so without it the
    /// image the next cluster create needs was removed as "unused".
    pub async fn prune_images_mode(
        &self,
        dangling_only: bool,
        configured_kind_image: Option<&str>,
    ) -> anyhow::Result<(u64, u64)> {
        if dangling_only {
            let filters = std::collections::HashMap::from([("dangling".to_string(), vec!["true".to_string()])]);
            let opts = bollard::query_parameters::PruneImagesOptionsBuilder::default()
                .filters(&filters)
                .build();
            let res = self.docker.prune_images(Some(opts)).await?;
            return Ok((
                res.images_deleted.map(|v| v.len() as u64).unwrap_or(0),
                res.space_reclaimed.unwrap_or(0).max(0) as u64,
            ));
        }

        // For manual "Prune All Unused Images", identify all images not currently in use by any container,
        // and delete them safely while ensuring kind cluster images are never touched.
        // Fail closed: without the node list, a kind image in use only by a
        // stopped node could be taken as unused, so the prune is refused.
        let protected_kind_ids = self.kind_node_image_ids().await?;

        // Collect all image IDs and tags currently referenced by existing containers (running or stopped)
        let containers_opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
            .all(true)
            .build();
        let containers = self.docker.list_containers(Some(containers_opts)).await?;
        let mut used_image_refs: std::collections::HashSet<String> = std::collections::HashSet::new();
        for c in containers {
            if let Some(img_id) = c.image_id {
                let clean_id = img_id.trim_start_matches("sha256:").to_string();
                used_image_refs.insert(clean_id.clone());
                if clean_id.len() >= 12 {
                    used_image_refs.insert(clean_id[..12].to_string());
                }
            }
            if let Some(img_name) = c.image {
                used_image_refs.insert(img_name);
            }
        }

        let all_images = self.list_images().await?;
        let mut removed_count = 0u64;
        let mut reclaimed_space = 0u64;

        for img in all_images {
            let clean_id = img.id.trim_start_matches("sha256:");
            let short_id = &img.short_id;

            // Protect kind images (by tag or node container reference) and
            // cluster snapshot images (`hsx2dock-snap/*`).
            if crate::docker::kind::is_kind_image(&img.tags, configured_kind_image)
                || is_snapshot_image(&img.tags)
                || protected_kind_ids.contains(clean_id)
            {
                continue;
            }

            // Check if this image is referenced by any container
            let is_used = used_image_refs.contains(clean_id)
                || used_image_refs.contains(short_id)
                || img.tags.iter().any(|t| used_image_refs.contains(t));

            if is_used {
                continue;
            }

            // Attempt to remove the unused image
            let remove_opts = bollard::query_parameters::RemoveImageOptionsBuilder::default()
                .force(false)
                .build();

            // Try removing by ID or tags
            if self.docker.remove_image(&img.id, Some(remove_opts), None).await.is_ok() {
                removed_count += 1;
                reclaimed_space += img.size.max(0) as u64;
            }
        }

        // Also clean up any lingering untagged layers
        let dangling_filters = std::collections::HashMap::from([("dangling".to_string(), vec!["true".to_string()])]);
        let dangling_opts = bollard::query_parameters::PruneImagesOptionsBuilder::default()
            .filters(&dangling_filters)
            .build();
        if let Ok(res) = self.docker.prune_images(Some(dangling_opts)).await {
            let dangling_count = res.images_deleted.map(|v| v.len() as u64).unwrap_or(0);
            let dangling_space = res.space_reclaimed.unwrap_or(0).max(0) as u64;
            removed_count += dangling_count;
            reclaimed_space += dangling_space;
        }

        Ok((removed_count, reclaimed_space))
    }

    pub async fn pull_image<F>(&self, image: &str, mut on_progress: F) -> anyhow::Result<()>
    where
        F: FnMut(String) + Send,
    {
        let opts = bollard::query_parameters::CreateImageOptionsBuilder::default()
            .from_image(image)
            .build();
        let mut stream = self.docker.create_image(Some(opts), None, None);
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            if let Some(status) = chunk.status {
                let detail = chunk
                    .progress_detail
                    .as_ref()
                    .and_then(|p| p.current)
                    .map(|c| format!(" ({c})"))
                    .unwrap_or_default();
                on_progress(format!("{status}{detail}"));
            } else if let Some(err) = chunk.error_detail {
                let msg = err
                    .message
                    .unwrap_or_else(|| "image pull failed".to_string());
                anyhow::bail!("{msg}");
            }
        }
        Ok(())
    }

    pub async fn list_volumes(&self) -> anyhow::Result<Vec<VolumeItem>> {
        let opts = bollard::query_parameters::ListVolumesOptionsBuilder::default().build();
        let res = self.docker.list_volumes(Some(opts)).await?;

        // Discover all volumes currently mounted by containers to compute `in_use`,
        // and identify kind node volumes to mark them protected.
        let mut kind_volume_names = std::collections::HashSet::new();
        let mut used_volume_names = std::collections::HashSet::new();

        let all_containers_opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
            .all(true)
            .build();
        let containers = self.docker.list_containers(Some(all_containers_opts)).await?;
        for c in containers {
            let is_kind = c
                .labels
                .as_ref()
                .map(|l| l.contains_key(crate::docker::kind::CLUSTER_LABEL))
                .unwrap_or(false);
            for m in c.mounts.into_iter().flatten() {
                if let Some(name) = m.name.filter(|n| !n.is_empty()) {
                    used_volume_names.insert(name.clone());
                    if is_kind {
                        kind_volume_names.insert(name);
                    }
                }
            }
        }

        Ok(res
            .volumes
            .unwrap_or_default()
            .into_iter()
            .map(|v| {
                let is_kind_labelled = v.labels.keys().any(|k| k.starts_with("io.x-k8s.kind"));
                let is_kind_mounted = kind_volume_names.contains(&v.name);
                let in_use = used_volume_names.contains(&v.name);
                VolumeItem {
                    protected: is_kind_labelled || is_kind_mounted,
                    name: v.name,
                    driver: v.driver,
                    mountpoint: v.mountpoint,
                    created: v.created_at.map(|c| c.to_string()),
                    // Filled in by the `list_volumes` command after walking the
                    // mountpoint on disk; the raw API list leaves them unknown.
                    size: None,
                    restricted_dirs: 0,
                    in_use,
                }
            })
            .collect())
    }

    pub async fn create_volume(
        &self,
        name: &str,
        driver: &str,
        driver_opts: std::collections::HashMap<String, String>,
        labels: std::collections::HashMap<String, String>,
    ) -> anyhow::Result<()> {
        let body = bollard::models::VolumeCreateRequest {
            name: Some(name.to_string()),
            driver: Some(if driver.is_empty() {
                "local".to_string()
            } else {
                driver.to_string()
            }),
            driver_opts: if driver_opts.is_empty() {
                None
            } else {
                Some(driver_opts)
            },
            labels: if labels.is_empty() {
                None
            } else {
                Some(labels)
            },
            ..Default::default()
        };
        self.docker.create_volume(body).await?;
        Ok(())
    }

    pub async fn remove_volume(&self, name: &str, force: bool) -> anyhow::Result<()> {
        let opts = bollard::query_parameters::RemoveVolumeOptionsBuilder::default()
            .force(force)
            .build();
        self.docker.remove_volume(name, Some(opts)).await?;
        Ok(())
    }

    pub async fn prune_volumes(&self) -> anyhow::Result<u64> {
        // Hand-rolled rather than the API call so protected (kind-managed)
        // volumes can never be selected. In-use volumes fail to remove and are
        // skipped. Like `docker volume prune`, only anonymous volumes go: a
        // named volume (a stopped database's data) is never "unused" junk.
        use futures_util::StreamExt;
        let candidates: Vec<String> = self
            .list_volumes()
            .await?
            .into_iter()
            .filter(|v| !v.protected && is_anonymous_volume(&v.name))
            .map(|v| v.name)
            .collect();
        // A few removes in flight instead of one round-trip per volume.
        let removed = futures_util::stream::iter(candidates)
            .map(|name| async move { self.remove_volume(&name, false).await.is_ok() })
            .buffer_unordered(6)
            .filter(|ok| std::future::ready(*ok))
            .count()
            .await;
        Ok(removed as u64)
    }

    pub async fn list_networks(&self) -> anyhow::Result<Vec<NetworkItem>> {
        let opts = bollard::query_parameters::ListNetworksOptionsBuilder::default().build();
        let list = self.docker.list_networks(Some(opts)).await?;
        let items: Vec<NetworkItem> = list
            .into_iter()
            .map(|n| {
                let id = n.id.unwrap_or_default();
                let name = n.name.unwrap_or_default();
                let protected = name == crate::docker::kind::NETWORK_NAME
                    || n.labels
                        .as_ref()
                        .map(|labels| labels.keys().any(|k| k.starts_with("io.x-k8s.kind")))
                        .unwrap_or(false);
                let mut subnet = String::new();
                let mut gateway = String::new();
                if let Some(ipam) = n.ipam {
                    if let Some(cfgs) = ipam.config {
                        if let Some(cfg) = cfgs.first() {
                            subnet = cfg.subnet.clone().unwrap_or_default();
                            gateway = cfg.gateway.clone().unwrap_or_default();
                        }
                    }
                }
                NetworkItem {
                    name,
                    driver: n.driver.unwrap_or_default(),
                    id,
                    subnet,
                    gateway,
                    protected,
                }
            })
            .collect();
        let ids: std::collections::HashSet<String> = items.iter().map(|n| n.id.clone()).collect();
        let names: std::collections::HashSet<String> =
            items.iter().map(|n| n.name.clone()).collect();
        *self.network_cache.write().await = Some((
            std::time::Instant::now(),
            CachedNetworks {
                items: items.clone(),
                sets: std::sync::Arc::new((ids, names)),
            },
        ));
        Ok(items)
    }

    pub async fn cached_networks(&self, ttl: std::time::Duration) -> anyhow::Result<Vec<NetworkItem>> {
        {
            let guard = self.network_cache.read().await;
            if let Some((ts, ref cached)) = *guard {
                if ts.elapsed() < ttl {
                    return Ok(cached.items.clone());
                }
            }
        }
        self.list_networks().await
    }

    async fn cached_network_sets(
        &self,
        ttl: std::time::Duration,
    ) -> anyhow::Result<
        std::sync::Arc<(
            std::collections::HashSet<String>,
            std::collections::HashSet<String>,
        )>,
    > {
        {
            let guard = self.network_cache.read().await;
            if let Some((ts, ref cached)) = *guard {
                if ts.elapsed() < ttl {
                    return Ok(cached.sets.clone());
                }
            }
        }
        let _ = self.list_networks().await?;
        let guard = self.network_cache.read().await;
        if let Some((_, ref cached)) = *guard {
            return Ok(cached.sets.clone());
        }
        Ok(std::sync::Arc::new((
            std::collections::HashSet::new(),
            std::collections::HashSet::new(),
        )))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_network(
        &self,
        name: &str,
        driver: &str,
        subnet: &str,
        gateway: &str,
        internal: bool,
        attachable: bool,
        labels: std::collections::HashMap<String, String>,
    ) -> anyhow::Result<()> {
        let ipam = if !subnet.trim().is_empty() || !gateway.trim().is_empty() {
            Some(bollard::models::Ipam {
                driver: Some("default".to_string()),
                config: Some(vec![bollard::models::IpamConfig {
                    subnet: if subnet.trim().is_empty() {
                        None
                    } else {
                        Some(subnet.trim().to_string())
                    },
                    gateway: if gateway.trim().is_empty() {
                        None
                    } else {
                        Some(gateway.trim().to_string())
                    },
                    ..Default::default()
                }]),
                options: None,
            })
        } else {
            None
        };

        let body = bollard::models::NetworkCreateRequest {
            name: name.to_string(),
            driver: Some(if driver.is_empty() {
                "bridge".to_string()
            } else {
                driver.to_string()
            }),
            internal: Some(internal),
            attachable: Some(attachable),
            ipam,
            labels: if labels.is_empty() {
                None
            } else {
                Some(labels)
            },
            ..Default::default()
        };
        self.docker.create_network(body).await?;
        *self.network_cache.write().await = None;
        Ok(())
    }

    pub async fn remove_network(&self, name: &str) -> anyhow::Result<()> {
        self.docker.remove_network(name).await?;
        *self.network_cache.write().await = None;
        Ok(())
    }

    pub async fn connect_container_network(
        &self,
        network: &str,
        container: &str,
    ) -> anyhow::Result<()> {
        let config = bollard::models::NetworkConnectRequest {
            container: container.to_string(),
            endpoint_config: None,
        };
        self.docker.connect_network(network, config).await?;
        Ok(())
    }

    pub async fn disconnect_container_network(
        &self,
        network: &str,
        container: &str,
        force: bool,
    ) -> anyhow::Result<()> {
        let config = bollard::models::NetworkDisconnectRequest {
            container: container.to_string(),
            force: Some(force),
        };
        self.docker.disconnect_network(network, config).await?;
        Ok(())
    }

    pub async fn repair_container_network(
        &self,
        container_id: &str,
        old_network: &str,
        target_network: &str,
        recreate_if_missing: bool,
    ) -> anyhow::Result<()> {
        // 1. If target network does not exist and recreate_if_missing is true, create it
        let current_networks = self.list_networks().await?;
        let target_exists = current_networks.iter().any(|n| n.name == target_network || n.id == target_network);
        if !target_exists {
            if recreate_if_missing {
                self.create_network(
                    target_network,
                    "bridge",
                    "",
                    "",
                    false,
                    true,
                    std::collections::HashMap::new(),
                )
                .await?;
            } else {
                anyhow::bail!("Target network '{target_network}' does not exist");
            }
        }

        // 2. Disconnect container from old broken network (with force=true)
        if !old_network.is_empty() {
            let _ = self.disconnect_container_network(old_network, container_id, true).await;
        }

        // Also attempt disconnect target_network with force in case stale endpoint left behind
        let _ = self.disconnect_container_network(target_network, container_id, true).await;

        // 3. Connect container to target network
        self.connect_container_network(target_network, container_id).await?;

        Ok(())
    }

    pub async fn prune_networks(&self) -> anyhow::Result<u64> {
        // Collect networks referenced by ANY container (running or stopped) so
        // stopped containers don't have their networks pulled out from under them.
        // Fail closed if listing containers errors.
        let mut referenced_network_names = std::collections::HashSet::new();
        let mut referenced_network_ids = std::collections::HashSet::new();
        let raw_containers = self
            .docker
            .list_containers(Some(
                bollard::query_parameters::ListContainersOptionsBuilder::default()
                    .all(true)
                    .build(),
            ))
            .await?;
        for rc in raw_containers {
            if let Some(mode) = rc.host_config.and_then(|h| h.network_mode) {
                if !mode.is_empty() {
                    referenced_network_names.insert(mode);
                }
            }
            if let Some(ns) = rc.network_settings.and_then(|n| n.networks) {
                for (k, v) in ns {
                    referenced_network_names.insert(k);
                    if let Some(id) = v.network_id {
                        if !id.is_empty() {
                            referenced_network_ids.insert(id);
                        }
                    }
                }
            }
        }

        // Skip kind's network, Docker's built-ins, and any network referenced by containers;
        // attempt the rest and ignore "network is in use" failures.
        let mut removed = 0u64;
        for network in self.list_networks().await? {
            if !pruneable_network(&network.name, network.protected) {
                continue;
            }
            if referenced_network_names.contains(&network.name) || referenced_network_ids.contains(&network.id) {
                continue;
            }
            if self.docker.remove_network(&network.id).await.is_ok() {
                removed += 1;
            }
        }
        *self.network_cache.write().await = None;
        Ok(removed)
    }

    pub async fn tag_image(&self, id: &str, repo: &str, tag: &str) -> anyhow::Result<()> {
        let opts = bollard::query_parameters::TagImageOptionsBuilder::default()
            .repo(repo)
            .tag(tag)
            .build();
        self.docker.tag_image(id, Some(opts)).await?;
        Ok(())
    }

    pub async fn push_image<F>(&self, name: &str, mut on_progress: F) -> anyhow::Result<()>
    where
        F: FnMut(String) + Send,
    {
        let mut stream = self.docker.push_image(
            name,
            None::<bollard::query_parameters::PushImageOptions>,
            None,
        );
        while let Some(chunk) = stream.next().await {
            match chunk {
                Ok(info) => {
                    let status = info.status.unwrap_or_default();
                    if !status.is_empty() {
                        on_progress(status);
                    } else if let Some(err) = info.error_detail.and_then(|e| e.message) {
                        anyhow::bail!("{err}");
                    }
                }
                Err(e) => anyhow::bail!("{e}"),
            }
        }
        Ok(())
    }

    pub async fn image_history(&self, name: &str) -> anyhow::Result<Vec<ImageHistoryEntry>> {
        let list = self.docker.image_history(name).await?;
        Ok(list
            .into_iter()
            .map(|h| {
                let id = h.id.clone();
                ImageHistoryEntry {
                    short_id: id.chars().take(12).collect(),
                    id,
                    created: h.created,
                    created_by: h.created_by,
                    comment: h.comment,
                    tags: h.tags,
                    size: h.size,
                }
            })
            .collect())
    }

    pub async fn search_images(&self, term: &str) -> anyhow::Result<Vec<(String, String, u64)>> {
        let opts = bollard::query_parameters::SearchImagesOptionsBuilder::default()
            .term(term)
            .build();
        let list = self.docker.search_images(opts).await?;
        Ok(list
            .into_iter()
            .map(|r| {
                (
                    r.name.unwrap_or_default(),
                    r.description.unwrap_or_default(),
                    r.star_count.unwrap_or(0) as u64,
                )
            })
            .collect())
    }

    /// Builds an image from a local context and streams every build step.
    ///
    /// `cancel` is polled on each stream item; flipping it drops the stream,
    /// which aborts the build on the daemon. Returns the built image id when
    /// the daemon reports one (`BuildInfo::aux`).
    pub async fn build_image<F>(
        &self,
        options: &BuildOptions,
        cancel: &std::sync::Arc<std::sync::atomic::AtomicBool>,
        registry_auth: Option<std::collections::HashMap<String, bollard::auth::DockerCredentials>>,
        mut on_step: F,
    ) -> anyhow::Result<Option<String>>
    where
        F: FnMut(BuildStep) + Send,
    {
        let (context, dockerfile) = options.validate().map_err(anyhow::Error::msg)?;
        // Walking and gzipping a big context is blocking work; on the async
        // runtime it stalled every other command until it finished.
        let tarball = {
            let context = context.clone();
            let dockerfile = dockerfile.clone();
            tokio::task::spawn_blocking(move || build_context_tarball(&context, &dockerfile))
                .await
                .map_err(|e| anyhow::anyhow!("packing the build context failed: {e}"))??
        };
        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Ok(None);
        }

        let mut builder = bollard::query_parameters::BuildImageOptionsBuilder::default()
            .dockerfile(&dockerfile)
            .rm(true)
            .forcerm(true);
        let tag = options.tag.trim();
        if !tag.is_empty() {
            builder = builder.t(tag);
        }
        if let Some(target) = options
            .target
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
        {
            builder = builder.target(target);
        }
        if options.no_cache {
            builder = builder.nocache(true);
        }
        if options.pull {
            builder = builder.pull("true");
        }
        let args = options.build_arg_pairs();
        if !args.is_empty() {
            builder = builder.buildargs(
                &args
                    .into_iter()
                    .collect::<std::collections::HashMap<_, _>>(),
            );
        }

        let opts = builder.build();
        let body = bollard::body_full(bytes::Bytes::from(tarball));
        let mut stream = self.docker.build_image(opts, registry_auth, Some(body));
        let mut image_id: Option<String> = None;

        // Cancel was only seen when the daemon sent output, so a long silent
        // step (a quiet RUN, a big layer export) could not be stopped. Dropping
        // the stream closes the connection, which makes the daemon abort.
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(250));
        loop {
            let chunk = tokio::select! {
                c = stream.next() => match c {
                    Some(c) => c,
                    None => break,
                },
                _ = tick.tick() => {
                    if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                        return Ok(image_id);
                    }
                    continue;
                }
            };
            if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                return Ok(image_id);
            }
            let info = chunk.map_err(|e| anyhow::anyhow!("{e}"))?;

            if let Some(err) = info.error_detail.and_then(|e| e.message) {
                let err = err.trim().to_string();
                if !err.is_empty() {
                    anyhow::bail!("{err}");
                }
            }
            if let Some(id) = info.aux.and_then(|aux| aux.id) {
                image_id = Some(id);
            }

            let (current, total) = info
                .progress_detail
                .as_ref()
                .map(|d| {
                    (
                        d.current.map(|v| v.max(0) as u64),
                        d.total.map(|v| v.max(0) as u64),
                    )
                })
                .unwrap_or((None, None));

            if let Some(line) = info.stream {
                let line = line.trim_end().to_string();
                if !line.trim().is_empty() {
                    on_step(BuildStep {
                        status: line.clone(),
                        log: Some(line),
                        current,
                        total,
                        is_error: false,
                    });
                }
            } else if let Some(status) = info.status {
                if !status.trim().is_empty() {
                    on_step(BuildStep {
                        status,
                        log: None,
                        current,
                        total,
                        is_error: false,
                    });
                }
            }
        }
        Ok(image_id)
    }

    pub async fn system_df(&self) -> anyhow::Result<DfReport> {
        let df = self
            .docker
            .df(None::<bollard::query_parameters::DataUsageOptions>)
            .await?;

        let images_size = df
            .image_usage
            .as_ref()
            .and_then(|u| u.total_size)
            .unwrap_or(0)
            .max(0) as u64;

        let containers_size = df
            .container_usage
            .as_ref()
            .and_then(|u| u.total_size)
            .unwrap_or(0)
            .max(0) as u64;

        let volumes_size = df
            .volume_usage
            .as_ref()
            .and_then(|u| u.total_size)
            .unwrap_or(0)
            .max(0) as u64;

        let build_cache_size = df
            .build_cache_usage
            .as_ref()
            .and_then(|u| u.total_size)
            .unwrap_or(0)
            .max(0) as u64;

        let img_reclaimable = df
            .image_usage
            .as_ref()
            .and_then(|u| u.reclaimable)
            .unwrap_or(0)
            .max(0) as u64;

        let cnt_reclaimable = df
            .container_usage
            .as_ref()
            .and_then(|u| u.reclaimable)
            .unwrap_or(0)
            .max(0) as u64;

        let vol_reclaimable = df
            .volume_usage
            .as_ref()
            .and_then(|u| u.reclaimable)
            .unwrap_or(0)
            .max(0) as u64;

        let cache_reclaimable = df
            .build_cache_usage
            .as_ref()
            .and_then(|u| u.reclaimable)
            .unwrap_or(0)
            .max(0) as u64;

        let total_reclaimable =
            img_reclaimable + cnt_reclaimable + vol_reclaimable + cache_reclaimable;

        Ok(DfReport {
            images_count: df
                .image_usage
                .as_ref()
                .and_then(|u| u.total_count)
                .unwrap_or(0)
                .max(0) as usize,
            images_size,
            containers_count: df
                .container_usage
                .as_ref()
                .and_then(|u| u.total_count)
                .unwrap_or(0)
                .max(0) as usize,
            containers_size,
            volumes_count: df
                .volume_usage
                .as_ref()
                .and_then(|u| u.total_count)
                .unwrap_or(0)
                .max(0) as usize,
            volumes_size,
            build_cache_size,
            total_reclaimable,
        })
    }

    pub async fn system_prune(&self) -> anyhow::Result<u64> {
        let (mut reclaimed, _) = self.prune_images().await.unwrap_or((0, 0));
        // Container/network/volume pruning is hand-rolled so kind's node
        // containers, its network and any protected volumes survive.
        let _ = self.prune_containers().await.unwrap_or(0);
        let _ = self.prune_networks().await.unwrap_or(0);
        reclaimed += self.prune_volumes().await.unwrap_or(0);
        let _ = reclaimed;
        // Recompute via df for an accurate total.
        let df = self.system_df().await.unwrap_or_default();
        Ok(df.images_size + df.containers_size + df.volumes_size)
    }

    pub async fn pause_container(&self, id: &str) -> anyhow::Result<()> {
        self.docker.pause_container(id).await?;
        Ok(())
    }

    pub async fn unpause_container(&self, id: &str) -> anyhow::Result<()> {
        self.docker.unpause_container(id).await?;
        Ok(())
    }

    pub async fn rename_container(&self, id: &str, name: &str) -> anyhow::Result<()> {
        let opts = bollard::query_parameters::RenameContainerOptionsBuilder::default()
            .name(name)
            .build();
        self.docker.rename_container(id, opts).await?;
        Ok(())
    }

    pub async fn inspect_container(&self, id: &str) -> anyhow::Result<ContainerDetails> {
        self.inspect_container_with_raw(id, false).await
    }

    pub async fn inspect_container_with_raw(
        &self,
        id: &str,
        include_raw: bool,
    ) -> anyhow::Result<ContainerDetails> {
        let info = self
            .docker
            .inspect_container(
                id,
                None::<bollard::query_parameters::InspectContainerOptions>,
            )
            .await?;
        Ok(container_details_from_inspect(&info, include_raw))
    }

    /// Unix seconds when the container was (last) started, if it ever was.
    /// Used to tell containers Docker restored on engine start apart from the
    /// ones that were already running when the app launched.
    pub async fn container_started_at(&self, id: &str) -> Option<i64> {
        let info = self
            .docker
            .inspect_container(
                id,
                None::<bollard::query_parameters::InspectContainerOptions>,
            )
            .await
            .ok()?;
        let started = info.state.and_then(|s| s.started_at)?;
        chrono::DateTime::parse_from_rfc3339(&started)
            .ok()
            .map(|d| d.timestamp())
    }

    /// Create (and optionally start) a container from a [`RunConfig`].
    /// Returns the new container id.
    pub async fn create_container(&self, cfg: &RunConfig, start: bool) -> anyhow::Result<String> {
        cfg.validate()
            .map_err(|e| anyhow::anyhow!("Invalid container configuration: {e}"))?;

        let port_bindings = cfg.port_bindings();
        let exposed_ports = cfg.exposed_ports();
        let binds: Vec<String> = cfg.volumes.iter().map(|v| v.to_spec()).collect();

        let mut labels_map = std::collections::HashMap::new();
        for l in &cfg.labels {
            labels_map.insert(l.key.clone(), l.value.clone());
        }

        let host_config = bollard::models::HostConfig {
            binds: if binds.is_empty() { None } else { Some(binds) },
            port_bindings: if port_bindings.is_empty() {
                None
            } else {
                Some(port_bindings)
            },
            restart_policy: Some(cfg.restart_policy_body()),
            memory: cfg
                .resources
                .memory_bytes()
                .map_err(|e| anyhow::anyhow!("Invalid memory limit: {e}"))?,
            nano_cpus: cfg
                .resources
                .nano_cpus()
                .map_err(|e| anyhow::anyhow!("Invalid CPU limit: {e}"))?,
            cpu_shares: cfg
                .resources
                .cpu_shares_value()
                .map_err(|e| anyhow::anyhow!("Invalid CPU shares: {e}"))?,
            cpuset_cpus: if cfg.resources.cpuset_cpus.trim().is_empty() {
                None
            } else {
                Some(cfg.resources.cpuset_cpus.trim().to_string())
            },
            pids_limit: cfg
                .resources
                .pids_limit_value()
                .map_err(|e| anyhow::anyhow!("Invalid PIDs limit: {e}"))?,
            cap_add: if cfg.cap_add.is_empty() {
                None
            } else {
                Some(cfg.cap_add.clone())
            },
            cap_drop: if cfg.cap_drop.is_empty() {
                None
            } else {
                Some(cfg.cap_drop.clone())
            },
            extra_hosts: if cfg.extra_hosts.is_empty() {
                None
            } else {
                Some(cfg.extra_hosts.clone())
            },
            network_mode: if cfg.network.trim().is_empty() {
                None
            } else {
                Some(cfg.network.trim().to_string())
            },
            privileged: Some(cfg.privileged),
            readonly_rootfs: Some(cfg.read_only_rootfs),
            auto_remove: Some(cfg.auto_remove),
            ..Default::default()
        };
        let body = bollard::models::ContainerCreateBody {
            image: Some(cfg.image.trim().to_string()),
            hostname: if cfg.hostname.trim().is_empty() {
                None
            } else {
                Some(cfg.hostname.trim().to_string())
            },
            working_dir: if cfg.workdir.trim().is_empty() {
                None
            } else {
                Some(cfg.workdir.trim().to_string())
            },
            user: if cfg.user.trim().is_empty() {
                None
            } else {
                Some(cfg.user.trim().to_string())
            },
            cmd: if cfg.command.is_empty() {
                None
            } else {
                Some(cfg.command.clone())
            },
            entrypoint: if cfg.entrypoint.is_empty() {
                None
            } else {
                Some(cfg.entrypoint.clone())
            },
            env: if cfg.env_list().is_empty() {
                None
            } else {
                Some(cfg.env_list())
            },
            labels: if labels_map.is_empty() {
                None
            } else {
                Some(labels_map)
            },
            tty: Some(cfg.tty),
            open_stdin: Some(cfg.stdin_open),
            attach_stdin: Some(cfg.stdin_open && !cfg.detach),
            attach_stdout: Some(true),
            attach_stderr: Some(true),
            healthcheck: cfg.healthcheck_body(),
            exposed_ports: if exposed_ports.is_empty() {
                None
            } else {
                Some(exposed_ports)
            },
            host_config: Some(host_config),
            ..Default::default()
        };
        let opts = if cfg.name.trim().is_empty() {
            None
        } else {
            Some(
                bollard::query_parameters::CreateContainerOptionsBuilder::default()
                    .name(cfg.name.trim())
                    .build(),
            )
        };
        let res = self.docker.create_container(opts, body).await?;
        if start || cfg.detach {
            // A failed start (port already taken, bad mount) used to be
            // dropped, so the UI said "launched" for a container stuck in
            // `created`.
            if let Err(e) = self
                .docker
                .start_container(
                    &res.id,
                    None::<bollard::query_parameters::StartContainerOptions>,
                )
                .await
            {
                anyhow::bail!("Container was created but failed to start: {e}");
            }
        }
        Ok(res.id)
    }

    /// Fetch the last `tail` lines of a container's logs (decoded text),
    /// optionally only those at or after `since` (unix seconds).
    pub async fn logs_tail(
        &self,
        id: &str,
        tail: &str,
        timestamps: bool,
        since: Option<i64>,
    ) -> anyhow::Result<String> {
        self.container_logs_since(id, tail, timestamps, since).await
    }

    /// Stream container logs line-by-line; `follow=true` keeps the
    /// stream open. Decoded lines (multiplex framing already stripped
    /// by bollard) are split on newlines before invoking the callback.
    pub async fn logs_stream<F>(
        &self,
        id: &str,
        tail: &str,
        follow: bool,
        mut on_line: F,
    ) -> anyhow::Result<()>
    where
        F: FnMut(String) + Send,
    {
        let opts = bollard::query_parameters::LogsOptionsBuilder::default()
            .stdout(true)
            .stderr(true)
            .tail(tail)
            .follow(follow)
            .timestamps(false)
            .build();
        let mut stream = self.docker.logs(id, Some(opts));
        let mut carry: Vec<u8> = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            carry.extend_from_slice(&chunk.into_bytes());
            let valid_up_to = match std::str::from_utf8(&carry) {
                Ok(_) => carry.len(),
                Err(e) => e.valid_up_to(),
            };
            if valid_up_to > 0 {
                let text = String::from_utf8_lossy(&carry[..valid_up_to]).into_owned();
                for line in text.split_inclusive('\n') {
                    if !line.is_empty() {
                        on_line(line.to_string());
                    }
                }
                carry.drain(..valid_up_to);
            }
            // If there is an invalid UTF-8 byte sequence (not merely an
            // incomplete trailing scalar), flush lossily up to the error.
            if let Err(e) = std::str::from_utf8(&carry) {
                if let Some(err_len) = e.error_len() {
                    let drop_to = e.valid_up_to() + err_len;
                    let text = String::from_utf8_lossy(&carry[..drop_to]).into_owned();
                    for line in text.split_inclusive('\n') {
                        if !line.is_empty() {
                            on_line(line.to_string());
                        }
                    }
                    carry.drain(..drop_to);
                }
            }
        }
        if !carry.is_empty() {
            let text = String::from_utf8_lossy(&carry).into_owned();
            for line in text.split_inclusive('\n') {
                if !line.is_empty() {
                    on_line(line.to_string());
                }
            }
        }
        Ok(())
    }

    pub fn docker(&self) -> &Docker {
        &self.docker
    }

    /// Applies new resource limits to an existing container via the engine's
    /// update endpoint. Limits can be changed but not removed — the engine
    /// treats zero/absent values as "leave unchanged".
    pub async fn update_container_limits(
        &self,
        id: &str,
        limits: &ResourceLimits,
    ) -> anyhow::Result<()> {
        let body = crate::docker::models::update_body_from_limits(limits)
            .map_err(|e| anyhow::anyhow!(e))?;
        self.docker.update_container(id, body).await?;
        Ok(())
    }
}

fn container_details_from_inspect(
    info: &bollard::models::ContainerInspectResponse,
    include_raw: bool,
) -> ContainerDetails {
    let id = info.id.clone().unwrap_or_default();
    let name = info
        .name
        .clone()
        .unwrap_or_default()
        .trim_start_matches('/')
        .to_string();
    let state = info
        .state
        .as_ref()
        .and_then(|s| s.status)
        .map(|s| format!("{s:?}").to_lowercase())
        .unwrap_or_default();
    let config = info.config.as_ref();
    let command = info
        .path
        .clone()
        .into_iter()
        .chain(info.args.clone().unwrap_or_default())
        .collect::<Vec<_>>()
        .join(" ");
    let mounts = info
        .mounts
        .as_ref()
        .map(|ms| {
            ms.iter()
                .map(|m| {
                    format!(
                        "{}:{}",
                        m.source.clone().unwrap_or_default(),
                        m.destination.clone().unwrap_or_default()
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let networks = info
        .network_settings
        .as_ref()
        .and_then(|n| n.networks.clone())
        .map(|nets| {
            let mut names: Vec<String> = nets.keys().cloned().collect();
            sort_names(&mut names);
            names
        })
        .unwrap_or_default();
    let ip_address = info
        .network_settings
        .as_ref()
        .and_then(|ns| ns.networks.as_ref())
        .and_then(|nets| {
            nets.values()
                .filter_map(|e| e.ip_address.as_deref())
                .find(|ip| !ip.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_default();
    let created = info.created.clone().unwrap_or_default();
    let status = state.clone();
    let ports = port_mappings_from_inspect(info)
        .iter()
        .map(|p| {
            let host = if p.host_ip.is_empty() {
                "0.0.0.0"
            } else {
                p.host_ip.as_str()
            };
            format!("{host}:{}:{}", p.host_port, p.container_port)
        })
        .collect::<Vec<_>>()
        .join(", ");
    let raw_json = if include_raw {
        serde_json::to_string_pretty(info).unwrap_or_default()
    } else {
        String::new()
    };
    let mut volume_mounts: Vec<VolumeMount> = info
        .host_config
        .as_ref()
        .and_then(|h| h.binds.clone())
        .unwrap_or_default()
        .iter()
        .filter_map(|b| VolumeMount::parse(b).ok())
        .collect();
    if let Some(hc_mounts) = info.host_config.as_ref().and_then(|h| h.mounts.as_ref()) {
        for m in hc_mounts {
            let (Some(src), Some(dst)) = (m.source.as_deref(), m.target.as_deref()) else {
                continue;
            };
            if src.is_empty() || dst.is_empty() {
                continue;
            }
            let kind = match m.typ {
                Some(bollard::models::MountType::VOLUME) => crate::docker::models::MountKind::Volume,
                _ => crate::docker::models::MountKind::Bind,
            };
            let read_only = m.read_only.unwrap_or(false);
            if !volume_mounts.iter().any(|v| v.source == src && v.target == dst) {
                volume_mounts.push(VolumeMount {
                    kind,
                    source: src.to_string(),
                    target: dst.to_string(),
                    read_only,
                });
            }
        }
    }
    ContainerDetails {
        short_id: id.chars().take(12).collect(),
        id,
        name,
        image: config
            .and_then(|c| c.image.clone())
            .or_else(|| info.image.clone())
            .unwrap_or_default(),
        state,
        status,
        created,
        command,
        env: config.and_then(|c| c.env.clone()).unwrap_or_default(),
        mounts,
        networks,
        ports,
        restart_policy: info
            .host_config
            .as_ref()
            .and_then(|h| h.restart_policy.clone())
            .and_then(|r| r.name)
            .map(|n| crate::docker::models::RestartPolicy::from_bollard_name(&n).to_string())
            .unwrap_or_default(),
        command_vec: config.and_then(|c| c.cmd.clone()).unwrap_or_default(),
        entrypoint: config
            .and_then(|c| c.entrypoint.clone())
            .unwrap_or_default(),
        port_mappings: port_mappings_from_inspect(info),
        env_pairs: config
            .and_then(|c| c.env.clone())
            .unwrap_or_default()
            .iter()
            .map(|e| {
                EnvVar::parse(e).unwrap_or_else(|_| EnvVar {
                    key: e.clone(),
                    value: String::new(),
                })
            })
            .collect(),
        volume_mounts,
        labels: config
            .and_then(|c| c.labels.clone())
            .unwrap_or_default()
            .iter()
            .map(|(k, v)| EnvVar::new(k, v))
            .collect(),
        hostname: config.and_then(|c| c.hostname.clone()).unwrap_or_default(),
        workdir: config
            .and_then(|c| c.working_dir.clone())
            .unwrap_or_default(),
        user: config.and_then(|c| c.user.clone()).unwrap_or_default(),
        network: info
            .host_config
            .as_ref()
            .and_then(|h| h.network_mode.clone())
            .unwrap_or_default(),
        resources: ResourceLimits {
            memory_mb: info
                .host_config
                .as_ref()
                .and_then(|h| h.memory)
                .filter(|m| *m > 0)
                .map(|m| (m / (1024 * 1024)).to_string())
                .unwrap_or_default(),
            cpus: info
                .host_config
                .as_ref()
                .and_then(|h| h.nano_cpus)
                .filter(|c| *c > 0)
                .map(|c| {
                    let cores = c as f64 / 1_000_000_000.0;
                    if (cores.fract()).abs() < f64::EPSILON {
                        format!("{}", cores as i64)
                    } else {
                        format!("{cores}")
                    }
                })
                .unwrap_or_default(),
            cpuset_cpus: info
                .host_config
                .as_ref()
                .and_then(|h| h.cpuset_cpus.clone())
                .unwrap_or_default(),
            cpu_shares: info
                .host_config
                .as_ref()
                .and_then(|h| h.cpu_shares)
                .filter(|v| *v > 0)
                .map(|v| v.to_string())
                .unwrap_or_default(),
            pids_limit: info
                .host_config
                .as_ref()
                .and_then(|h| h.pids_limit)
                .filter(|v| *v > 0)
                .map(|v| v.to_string())
                .unwrap_or_default(),
            restart_policy: info
                .host_config
                .as_ref()
                .and_then(|h| h.restart_policy.clone())
                .and_then(|r| r.name)
                .map(|n| crate::docker::models::RestartPolicy::from_bollard_name(&n).to_string())
                .unwrap_or_default(),
            restart_max_retries: info
                .host_config
                .as_ref()
                .and_then(|h| h.restart_policy.clone())
                .and_then(|r| r.maximum_retry_count)
                .filter(|v| *v > 0)
                .map(|v| v.to_string())
                .unwrap_or_default(),
        },
        restart_max_retries: info
            .host_config
            .as_ref()
            .and_then(|h| h.restart_policy.clone())
            .and_then(|r| r.maximum_retry_count)
            .filter(|v| *v > 0)
            .map(|v| v.to_string())
            .unwrap_or_default(),
        healthcheck: healthcheck_from_inspect(config),
        privileged: info
            .host_config
            .as_ref()
            .and_then(|h| h.privileged)
            .unwrap_or(false),
        tty: config.and_then(|c| c.tty).unwrap_or(false),
        stdin_open: config.and_then(|c| c.open_stdin).unwrap_or(false),
        auto_remove: info
            .host_config
            .as_ref()
            .and_then(|h| h.auto_remove)
            .unwrap_or(false),
        read_only_rootfs: info
            .host_config
            .as_ref()
            .and_then(|h| h.readonly_rootfs)
            .unwrap_or(false),
        ip_address,
        raw_json,
        limits: limits_from_host_config(info.host_config.as_ref()),
    }
}

/// Published ports from `inspect`, rendered back into structured mappings.
fn port_mappings_from_inspect(
    info: &bollard::models::ContainerInspectResponse,
) -> Vec<PortMapping> {
    // The configured bindings live in HostConfig and survive a stop;
    // NetworkSettings.Ports is empty for a stopped container (an edit then
    // recreated it with no published ports) and lists each binding twice
    // (IPv4 and IPv6) for a running one. It is only the fallback.
    let configured = info
        .host_config
        .as_ref()
        .and_then(|h| h.port_bindings.clone())
        .filter(|m| !m.is_empty());
    let ports = match configured {
        Some(m) => m,
        None => match info.network_settings.as_ref().and_then(|n| n.ports.clone()) {
            Some(m) => m,
            None => return Vec::new(),
        },
    };
    let mut out = Vec::new();
    for (spec, binding) in ports.iter() {
        // `spec` is `"80/tcp"`.
        let (container_port, proto) = spec
            .split_once('/')
            .map(|(p, pr)| (p.to_string(), pr.to_string()))
            .unwrap_or_else(|| (spec.clone(), "tcp".to_string()));
        let protocol = PortProtocol::parse(&proto).unwrap_or_default();
        match binding {
            Some(bindings) if !bindings.is_empty() => {
                for b in bindings {
                    out.push(PortMapping {
                        host_ip: b.host_ip.clone().unwrap_or_default(),
                        host_port: b.host_port.clone().unwrap_or_default(),
                        container_port: container_port.clone(),
                        protocol,
                    });
                }
            }
            _ => out.push(PortMapping {
                host_ip: String::new(),
                host_port: String::new(),
                container_port,
                protocol,
            }),
        }
    }
    out.sort_by(|a, b| {
        a.container_port
            .cmp(&b.container_port)
            .then(a.host_port.cmp(&b.host_port))
    });
    out
}

/// Health check from `inspect`, mapped back into the form's shape.
fn healthcheck_from_inspect(config: Option<&bollard::models::ContainerConfig>) -> Healthcheck {
    let Some(hc) = config.and_then(|c| c.healthcheck.clone()) else {
        return Healthcheck::default();
    };
    let test = hc.test.clone().unwrap_or_default();
    if test.is_empty() || test == ["NONE"] {
        return Healthcheck::default();
    }
    Healthcheck {
        test,
        interval_s: hc
            .interval
            .filter(|v| *v > 0)
            .map(ns_to_duration)
            .unwrap_or_default(),
        timeout_s: hc
            .timeout
            .filter(|v| *v > 0)
            .map(ns_to_duration)
            .unwrap_or_default(),
        retries: hc
            .retries
            .filter(|v| *v > 0)
            .map(|v| v.to_string())
            .unwrap_or_default(),
        start_period_s: hc
            .start_period
            .filter(|v| *v > 0)
            .map(ns_to_duration)
            .unwrap_or_default(),
    }
}

/// Render nanoseconds back into a compact Go-style duration string.
fn ns_to_duration(ns: i64) -> String {
    const S: i64 = 1_000_000_000;
    const MS: i64 = 1_000_000;
    if ns >= S && ns % S == 0 {
        format!("{}s", ns / S)
    } else {
        format!("{}ms", ns / MS)
    }
}

/// Pack `dir` (recursively) into a gzipped tarball for the `/build` endpoint.
///
/// Honours `.dockerignore` like the docker CLI: without it every
/// `node_modules`, `.git` and `target` dir was uploaded, which made builds of
/// ordinary projects send gigabytes and could exhaust memory. The Dockerfile
/// and `.dockerignore` are always sent. Symlinks are skipped.
fn build_context_tarball(dir: &std::path::Path, dockerfile: &str) -> anyhow::Result<Vec<u8>> {
    if !dir.is_dir() {
        anyhow::bail!("build context is not a directory: {}", dir.display());
    }
    let ignore = std::fs::read_to_string(dir.join(".dockerignore"))
        .map(|t| DockerIgnore::parse(&t))
        .unwrap_or_default();
    let keep: Vec<String> = vec![
        dockerfile.trim_start_matches("./").replace('\\', "/"),
        ".dockerignore".to_string(),
    ];
    let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    let mut builder = tar::Builder::new(gz);
    append_dir_all(&mut builder, dir, dir, &ignore, &keep)?;
    Ok(builder.into_inner()?.finish()?)
}

const MAX_BUILD_CONTEXT_BYTES: u64 = 512 * 1024 * 1024;

fn append_dir_all<W: std::io::Write>(
    builder: &mut tar::Builder<W>,
    root: &std::path::Path,
    start_dir: &std::path::Path,
    ignore: &DockerIgnore,
    keep: &[String],
) -> anyhow::Result<()> {
    let mut stack = vec![start_dir.to_path_buf()];
    let mut total_bytes: u64 = 0;
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let path = entry.path();
            let rel = path.strip_prefix(root).unwrap_or(&path);
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            let ft = entry.file_type()?;
            if ft.is_symlink() {
                continue;
            }
            let excluded = ignore.excludes(&rel_str) && !keep.iter().any(|k| k == &rel_str);
            if ft.is_dir() {
                let prefix = format!("{rel_str}/");
                let holds_kept = keep.iter().any(|k| k.starts_with(&prefix));
                if excluded && !holds_kept && !ignore.may_reinclude_under(&rel_str) {
                    continue;
                }
                if !excluded {
                    builder.append_dir(rel, &path)?;
                }
                stack.push(path);
            } else if ft.is_file() && !excluded {
                let len = entry.metadata()?.len();
                total_bytes = total_bytes.saturating_add(len);
                if total_bytes > MAX_BUILD_CONTEXT_BYTES {
                    anyhow::bail!(
                        "build context exceeds {} MiB limit (add entries to .dockerignore)",
                        MAX_BUILD_CONTEXT_BYTES / (1024 * 1024)
                    );
                }
                builder.append_path_with_name(&path, rel)?;
            }
        }
    }
    Ok(())
}

/// `.dockerignore` rules: Go-style globs (`*`, `?`, `**`), `!` re-includes,
/// last matching rule wins, and a rule matching a directory covers
/// everything beneath it.
#[derive(Default, Debug)]
pub(crate) struct DockerIgnore {
    rules: Vec<(bool, Vec<String>)>,
}

impl DockerIgnore {
    pub(crate) fn parse(text: &str) -> Self {
        let rules = text
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
            .filter_map(|l| {
                let (negate, pat) = match l.strip_prefix('!') {
                    Some(rest) => (true, rest.trim()),
                    None => (false, l),
                };
                let pat = pat
                    .trim_start_matches("./")
                    .trim_start_matches('/')
                    .trim_end_matches('/');
                if pat.is_empty() || pat == "." {
                    return None;
                }
                let segs = pat
                    .split('/')
                    .filter(|s| !s.is_empty() && *s != ".")
                    .map(str::to_string)
                    .collect::<Vec<_>>();
                (!segs.is_empty()).then_some((negate, segs))
            })
            .collect();
        Self { rules }
    }

    pub(crate) fn excludes(&self, rel: &str) -> bool {
        let segs: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
        let mut excluded = false;
        for (negate, pat) in &self.rules {
            // The path itself or any parent directory matching counts.
            let hit = (1..=segs.len()).any(|n| match_segs(pat, &segs[..n]));
            if hit {
                excluded = !negate;
            }
        }
        excluded
    }

    /// True when some `!` rule could re-include a path below `dir`, so an
    /// excluded directory still has to be walked.
    pub(crate) fn may_reinclude_under(&self, dir: &str) -> bool {
        let dir_segs: Vec<&str> = dir.split('/').filter(|s| !s.is_empty()).collect();
        self.rules.iter().any(|(negate, pat)| {
            if !*negate {
                return false;
            }
            if pat.len() <= dir_segs.len() && !pat.iter().any(|s| s == "**") {
                return false;
            }
            // Only descend if `pat`'s leading segments can actually match `dir_segs`
            // (or hit `**` before diverging).
            for (i, seg) in dir_segs.iter().enumerate() {
                match pat.get(i) {
                    Some(p) if p == "**" => return true,
                    Some(p) if glob_seg(p.as_bytes(), seg.as_bytes()) => {}
                    _ => return false,
                }
            }
            true
        })
    }
}

fn match_segs(pat: &[String], path: &[&str]) -> bool {
    let (mut p, mut t) = (0usize, 0usize);
    let (mut star, mut mark) = (None, 0usize);
    while t < path.len() {
        if p < pat.len() && pat[p] == "**" {
            star = Some(p);
            mark = t;
            p += 1;
        } else if p < pat.len() && glob_seg(pat[p].as_bytes(), path[t].as_bytes()) {
            p += 1;
            t += 1;
        } else if let Some(s) = star {
            p = s + 1;
            mark += 1;
            t = mark;
        } else {
            return false;
        }
    }
    while p < pat.len() && pat[p] == "**" {
        p += 1;
    }
    p == pat.len()
}

/// One path segment against `*` / `?` wildcards (no `/` crossing).
fn glob_seg(pat: &[u8], text: &[u8]) -> bool {
    let (mut p, mut t) = (0, 0);
    let (mut star, mut mark) = (None, 0);
    while t < text.len() {
        if p < pat.len() && (pat[p] == b'?' || pat[p] == text[t]) {
            p += 1;
            t += 1;
        } else if p < pat.len() && pat[p] == b'*' {
            star = Some(p);
            mark = t;
            p += 1;
        } else if let Some(s) = star {
            p = s + 1;
            mark += 1;
            t = mark;
        } else {
            return false;
        }
    }
    while p < pat.len() && pat[p] == b'*' {
        p += 1;
    }
    p == pat.len()
}

#[cfg(test)]
mod dockerignore_tests {
    use super::DockerIgnore;

    #[test]
    fn excludes_dirs_globs_and_reincludes() {
        let ig = DockerIgnore::parse(
            "# deps\nnode_modules\n.git/\n*.log\n**/target\ndocs/*\n!docs/keep.md\n",
        );
        assert!(ig.excludes("node_modules"));
        assert!(ig.excludes("node_modules/a/b.js"));
        assert!(ig.excludes(".git/HEAD"));
        assert!(ig.excludes("app.log"));
        assert!(!ig.excludes("logs/app.log"), "*.log is anchored at the root");
        assert!(ig.excludes("crates/x/target/debug/bin"));
        assert!(ig.excludes("docs/a.md"));
        assert!(!ig.excludes("docs/keep.md"));
        assert!(!ig.excludes("src/main.rs"));
        assert!(!ig.excludes("Dockerfile"));
    }

    #[test]
    fn empty_ignore_keeps_everything() {
        let ig = DockerIgnore::parse("");
        assert!(!ig.excludes("anything/at/all"));
    }
}

fn normalize_tcp_uri(uri: &str) -> anyhow::Result<String> {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        anyhow::bail!("TCP URI cannot be empty");
    }
    if trimmed.starts_with("tcp://")
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
    {
        return Ok(trimmed.to_string());
    }
    if trimmed.contains("://") {
        anyhow::bail!("Unsupported scheme for TCP endpoint: {trimmed}");
    }
    if trimmed.contains(":") {
        return Ok(format!("tcp://{trimmed}"));
    }
    Ok(format!("tcp://{trimmed}:2375"))
}

fn normalize_ssh_uri(uri: &str) -> anyhow::Result<String> {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        anyhow::bail!("SSH URI cannot be empty");
    }
    if trimmed.starts_with("ssh://") {
        return Ok(trimmed.to_string());
    }
    if trimmed.contains("://") {
        anyhow::bail!("Unsupported scheme for SSH endpoint: {trimmed}");
    }
    Ok(format!("ssh://{trimmed}"))
}

/// A-Z, ignoring case (ties by exact bytes so the order is total).
pub(crate) fn sort_names(names: &mut [String]) {
    names.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b)));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sort_names_is_case_insensitive_a_to_z() {
        let mut v: Vec<String> = ["hsc-net", "Bridge", "hsc-mocknet", "kind", "hsc-Net"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        sort_names(&mut v);
        assert_eq!(v, ["Bridge", "hsc-mocknet", "hsc-Net", "hsc-net", "kind"]);
    }
    use crate::docker::models::{EnvVar, PortMapping};

    #[test]
    fn kind_resources_are_never_prune_candidates() {
        // Stopped containers are candidates, except kind nodes.
        assert!(pruneable_container("exited", None));
        assert!(pruneable_container("created", None));
        assert!(!pruneable_container("exited", Some("dev")));
        assert!(!pruneable_container("running", None));
        // Networks: kind and the built-ins stay.
        assert!(!pruneable_network("kind", true));
        assert!(!pruneable_network("bridge", false));
        assert!(!pruneable_network("host", false));
        assert!(!pruneable_network("none", false));
        assert!(pruneable_network("my-app_net", false));
    }

    #[test]
    fn run_config_validation() {
        let mut cfg = RunConfig::default();
        assert!(cfg.validate().is_err(), "image is required");
        cfg.image = "nginx:latest".to_string();
        assert!(cfg.validate().is_ok());
        cfg.ports
            .push(PortMapping::parse("bad").unwrap_or_default());
        assert!(cfg.validate().is_err());
        cfg.ports.clear();
        cfg.ports.push(PortMapping::parse("8080:80").unwrap());
        assert!(cfg.validate().is_ok());
        cfg.env.push(EnvVar::parse("a=1").unwrap());
        cfg.env.push(EnvVar::parse("b=2").unwrap());
        assert!(cfg.validate().is_ok());
    }

    #[test]
    fn run_config_accepts_a_partial_wizard_payload() {
        // The Run wizard posts only the fields it edits. Everything else must
        // fall back to Default instead of failing the whole invocation with
        // "missing field ..." — that made the port-forwarding form unusable.
        let cfg: RunConfig = serde_json::from_value(serde_json::json!({
            "image": "nginx:latest",
            "ports": [{ "container_port": "80" }]
        }))
        .expect("partial payload deserializes");

        assert_eq!(cfg.ports.len(), 1);
        assert_eq!(cfg.ports[0].container_port, "80");
        // Omitted knobs keep the engine's own defaults.
        assert_eq!(cfg.ports[0].host_ip, "");
        assert_eq!(cfg.ports[0].host_port, "");
        assert_eq!(cfg.ports[0].protocol, PortProtocol::Tcp);
        assert!(cfg.command.is_empty());
        assert!(!cfg.auto_remove);
        assert!(cfg.validate().is_ok());
    }

    #[test]
    fn parse_lines_trims_and_skips_empty() {
        let out = RunConfig::parse_lines("  a=1\n\n  \n b=2\n");
        assert_eq!(out, vec!["a=1".to_string(), "b=2".to_string()]);
    }

    #[test]
    fn format_ports_joins_like_docker_ps() {
        let ports = vec![
            bollard::models::PortSummary {
                ip: Some("0.0.0.0".to_string()),
                private_port: 80,
                public_port: Some(8080),
                typ: Some(bollard::models::PortSummaryTypeEnum::TCP),
            },
            bollard::models::PortSummary {
                ip: Some("127.0.0.1".to_string()),
                private_port: 5432,
                public_port: Some(5432),
                typ: Some(bollard::models::PortSummaryTypeEnum::TCP),
            },
            bollard::models::PortSummary {
                private_port: 443,
                public_port: None,
                typ: Some(bollard::models::PortSummaryTypeEnum::TCP),
                ..Default::default()
            },
        ];
        assert_eq!(
            DockerClient::format_ports_static(&ports),
            "0.0.0.0:8080->80/tcp, 127.0.0.1:5432->5432/tcp, 443/tcp"
        );
    }

    #[test]
    fn published_ports_keep_only_host_bindings() {
        let ports = vec![
            bollard::models::PortSummary {
                ip: Some(String::new()),
                private_port: 80,
                public_port: Some(8080),
                typ: Some(bollard::models::PortSummaryTypeEnum::TCP),
            },
            bollard::models::PortSummary {
                private_port: 443,
                public_port: None,
                ..Default::default()
            },
            bollard::models::PortSummary {
                ip: Some("127.0.0.1".to_string()),
                private_port: 5353,
                public_port: Some(5353),
                typ: Some(bollard::models::PortSummaryTypeEnum::UDP),
            },
        ];

        let published = DockerClient::published_ports_static(&ports);
        // Exposed-only ports are not published, so they carry no exposure risk.
        assert_eq!(published.len(), 2);
        // An empty bind address is preserved: the UI treats it as "every
        // interface", which is what the engine means by it.
        assert_eq!(published[0].host_ip, "");
        assert_eq!(published[0].host_port, 8080);
        assert_eq!(published[1].host_ip, "127.0.0.1");
        assert_eq!(published[1].protocol, "udp");
    }

    #[test]
    fn tcp_uri_normalization_adds_scheme_and_default_port() {
        assert_eq!(
            normalize_tcp_uri("localhost:2375").unwrap(),
            "tcp://localhost:2375"
        );
        assert_eq!(
            normalize_tcp_uri(" 10.0.0.5:2376 ").unwrap(),
            "tcp://10.0.0.5:2376"
        );
        assert_eq!(
            normalize_tcp_uri("docker.example.com").unwrap(),
            "tcp://docker.example.com:2375"
        );
        // An explicit scheme is passed through untouched.
        assert_eq!(
            normalize_tcp_uri("tcp://host:2375").unwrap(),
            "tcp://host:2375"
        );
        assert_eq!(
            normalize_tcp_uri("http://host:9000").unwrap(),
            "http://host:9000"
        );
    }

    #[test]
    fn tcp_uri_normalization_rejects_an_empty_or_foreign_value() {
        assert!(normalize_tcp_uri("   ").is_err());
        assert!(normalize_tcp_uri("unix:///var/run/docker.sock").is_err());
        assert!(normalize_tcp_uri("ssh://user@host").is_err());
    }

    #[test]
    fn ssh_uri_normalization_adds_the_scheme() {
        assert_eq!(normalize_ssh_uri("user@host").unwrap(), "ssh://user@host");
        assert_eq!(
            normalize_ssh_uri("ssh://user@host:22").unwrap(),
            "ssh://user@host:22"
        );
        assert!(normalize_ssh_uri("").is_err());
        assert!(normalize_ssh_uri("tcp://host:2375").is_err());
    }
}
