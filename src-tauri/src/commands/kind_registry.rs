//! The shared local registry: one `registry:2` container (`kind-registry`)
//! that every kind cluster can pull from, following kind's documented
//! "local registry" recipe:
//!  - published on the host at `localhost:5001` (push from the host/engine);
//!  - attached to the `kind` network so nodes reach it as `kind-registry:5000`;
//!  - each node gets `/etc/containerd/certs.d/localhost:5001/hosts.toml`
//!    redirecting `localhost:5001/…` pulls to `http://kind-registry:5000`;
//!  - the `kube-public/local-registry-hosting` ConfigMap (KEP-1755) tells
//!    tools where the registry is.

use std::collections::HashMap;
use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use super::kind::local_client;
use crate::docker::kind::CLUSTER_LABEL;
use crate::state::AppState;

pub(crate) const REGISTRY_NAME: &str = "kind-registry";
pub(crate) const REGISTRY_IMAGE: &str = "registry:2";
/// Host port; outside the API range and the ephemeral range pasta drops.
pub(crate) const REGISTRY_HOST_PORT: u16 = 5001;
const REGISTRY_VOLUME: &str = "kind-registry-data";
const KIND_NETWORK: &str = "kind";

static REGISTRY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// `localhost:5001`
pub(crate) fn registry_host() -> String {
    format!("localhost:{REGISTRY_HOST_PORT}")
}

/// Whether an image's registry part is the local registry.
pub(crate) fn is_local_registry_host(host: &str) -> bool {
    matches!(
        host,
        h if h == registry_host() || h == format!("127.0.0.1:{REGISTRY_HOST_PORT}")
    )
}

/// What a node's containerd reads for `localhost:5001` pulls.
pub(crate) fn hosts_toml() -> String {
    format!("[host.\"http://{REGISTRY_NAME}:5000\"]\n  capabilities = [\"pull\", \"resolve\"]\n")
}

/// Shell run in each node: writes `hosts.toml` (base64 keeps quoting simple).
pub(crate) fn node_hosts_script() -> String {
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(hosts_toml());
    let dir = format!("{}/{}", super::kind_spec::CERTS_D, registry_host());
    format!("mkdir -p '{dir}' && echo '{b64}' | base64 -d > '{dir}/hosts.toml'")
}

/// KEP-1755 ConfigMap advertising the registry to in-cluster tooling.
pub(crate) fn hosting_configmap() -> String {
    format!(
        "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: local-registry-hosting\n  namespace: kube-public\ndata:\n  localRegistryHosting.v1: |\n    host: \"{}\"\n    help: \"https://kind.sigs.k8s.io/docs/user/local-registry/\"\n",
        registry_host()
    )
}

/// `nginx:1.27` → `localhost:5001/nginx:1.27`; `ghcr.io/a/b:t` → `localhost:5001/a/b:t`;
/// `nginx@sha256:…` → `localhost:5001/nginx@sha256:…`.
pub(crate) fn local_registry_ref(image: &str) -> Result<String, String> {
    let image = image.trim();
    if image.is_empty() || image.contains(char::is_whitespace) {
        return Err("Image name is required".into());
    }
    let (name_part, digest_part) = match image.split_once('@') {
        Some((n, d)) => {
            if n.is_empty() || d.is_empty() || !d.contains(':') {
                return Err(format!("invalid image digest reference '{image}'"));
            }
            (n, Some(d))
        }
        None => (image, None),
    };
    let (first, rest) = name_part.split_once('/').unwrap_or(("", name_part));
    let path = if first.contains('.') || first.contains(':') || first == "localhost" {
        if rest.is_empty() {
            return Err("Image name is required".into());
        }
        rest.to_string()
    } else {
        name_part.to_string()
    };
    let path = path.strip_prefix("library/").unwrap_or(&path).to_string();
    if path.is_empty() || path.starts_with(':') {
        return Err("Image name is required".into());
    }
    let last = path.rsplit('/').next().unwrap_or(&path);
    let out = match digest_part {
        Some(d) => format!("{path}@{d}"),
        None => {
            if last.contains(':') {
                path
            } else {
                format!("{path}:latest")
            }
        }
    };
    Ok(format!("{}/{out}", registry_host()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryStatus {
    pub exists: bool,
    pub running: bool,
    pub host: String,
    pub image: String,
    /// Clusters whose nodes are on the `kind` network with the registry.
    pub connected_clusters: Vec<String>,
    /// Repositories in the registry's catalog (when it answers).
    pub repositories: Vec<String>,
}

#[tauri::command]
pub async fn registry_status(state: State<'_, Arc<AppState>>) -> Result<RegistryStatus, String> {
    registry_status_core(&state).await
}

pub(crate) async fn registry_status_core(state: &AppState) -> Result<RegistryStatus, String> {
    let client = local_client(state).await?;
    let info = client.docker().inspect_container(REGISTRY_NAME, None).await.ok();
    let running = info
        .as_ref()
        .and_then(|i| i.state.as_ref())
        .and_then(|s| s.running)
        .unwrap_or(false);
    let on_kind = info
        .as_ref()
        .and_then(|i| i.network_settings.as_ref())
        .and_then(|n| n.networks.as_ref())
        .is_some_and(|n| n.contains_key(KIND_NETWORK));
    let mut connected = Vec::new();
    if on_kind {
        let running_clusters: Vec<String> = super::kind::list_kind_clusters_summary(state)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|c| c.running)
            .map(|c| c.name)
            .collect();
        let checks = futures_util::future::join_all(running_clusters.into_iter().map(|name| {
            let client = &client;
            async move {
                let wired = node_wired(client, &super::kind::control_plane_node(&name)).await;
                (name, wired)
            }
        }))
        .await;
        for (name, wired) in checks {
            if wired {
                connected.push(name);
            }
        }
    }
    let repositories = if running { catalog().await.unwrap_or_default() } else { Vec::new() };
    Ok(RegistryStatus {
        exists: info.is_some(),
        running,
        host: registry_host(),
        image: REGISTRY_IMAGE.into(),
        connected_clusters: connected,
        repositories,
    })
}

async fn catalog() -> Option<Vec<String>> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .ok()?;
    let v: serde_json::Value = client
        .get(format!("http://127.0.0.1:{REGISTRY_HOST_PORT}/v2/_catalog?n=500"))
        .send()
        .await
        .ok()?
        .bytes()
        .await
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())?;
    Some(
        v["repositories"]
            .as_array()?
            .iter()
            .filter_map(|r| r.as_str().map(str::to_string))
            .collect(),
    )
}

fn registry_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

fn check_repo_name(repo: &str) -> Result<&str, String> {
    let repo = repo.trim().trim_matches('/');
    if repo.is_empty()
        || repo.contains("..")
        || repo.chars().any(|c| c.is_whitespace() || c.is_control() || c == '?' || c == '#')
    {
        return Err(format!("invalid repository name '{repo}'"));
    }
    Ok(repo)
}

/// Lists tags for a repository in the local registry (`/v2/<repo>/tags/list`).
#[allow(dead_code)]
pub(crate) async fn list_registry_tags(repo: &str) -> Result<Vec<String>, String> {
    let repo = check_repo_name(repo)?;
    let url = format!("http://127.0.0.1:{REGISTRY_HOST_PORT}/v2/{repo}/tags/list");
    let resp = registry_http_client()?
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("list tags for {repo}: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("list tags for {repo}: HTTP {}", resp.status()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("read tags for {repo}: {e}"))?;
    let v: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|e| format!("parse tags for {repo}: {e}"))?;
    Ok(v["tags"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default())
}

/// Resolves the manifest digest for `repo:reference` and deletes it from the
/// local registry. Returns the deleted digest.
#[allow(dead_code)]
pub(crate) async fn delete_registry_manifest(repo: &str, reference: &str) -> Result<String, String> {
    let repo = check_repo_name(repo)?;
    let reference = reference.trim();
    if reference.is_empty()
        || reference.contains('/')
        || reference.contains("..")
        || reference.chars().any(|c| c.is_whitespace() || c.is_control() || c == '?' || c == '#')
    {
        return Err(format!("invalid tag or digest '{reference}'"));
    }
    let http = registry_http_client()?;
    let manifest_url = format!("http://127.0.0.1:{REGISTRY_HOST_PORT}/v2/{repo}/manifests/{reference}");
    let accept = "application/vnd.docker.distribution.manifest.v2+json, \
                  application/vnd.docker.distribution.manifest.list.v2+json, \
                  application/vnd.oci.image.manifest.v1+json, \
                  application/vnd.oci.image.index.v1+json";
    let head = http
        .head(&manifest_url)
        .header(reqwest::header::ACCEPT, accept)
        .send()
        .await
        .map_err(|e| format!("lookup {repo}:{reference}: {e}"))?;
    if !head.status().is_success() {
        return Err(format!("lookup {repo}:{reference}: HTTP {}", head.status()));
    }
    let digest = head
        .headers()
        .get("Docker-Content-Digest")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("registry did not return Docker-Content-Digest for {repo}:{reference}"))?
        .to_string();

    let del_url = format!("http://127.0.0.1:{REGISTRY_HOST_PORT}/v2/{repo}/manifests/{digest}");
    let del = http
        .delete(&del_url)
        .send()
        .await
        .map_err(|e| format!("delete {repo}@{digest}: {e}"))?;
    if del.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
        return Err("registry delete is disabled; remove and recreate the local registry to enable deletion".into());
    }
    if !del.status().is_success() {
        return Err(format!("delete {repo}@{digest}: HTTP {}", del.status()));
    }
    Ok(digest)
}

/// Runs `registry garbage-collect --delete-untagged` inside `kind-registry`
/// to reclaim disk space from deleted manifests.
#[allow(dead_code)]
pub(crate) async fn gc_registry_core(state: &AppState) -> Result<String, String> {
    let client = local_client(state).await?;
    client
        .exec_capture(
            REGISTRY_NAME,
            vec![
                "registry".into(),
                "garbage-collect".into(),
                "/etc/docker/registry/config.yml".into(),
                "--delete-untagged".into(),
            ],
        )
        .await
        .map_err(|e| format!("registry garbage-collect: {e}"))
}

#[tauri::command]
pub async fn ensure_registry(state: State<'_, Arc<AppState>>) -> Result<RegistryStatus, String> {
    ensure_registry_core(&state).await?;
    registry_status_core(&state).await
}

async fn ensure_kind_network_if_exists(docker: &bollard::Docker) -> Result<(), String> {
    if docker
        .inspect_network(KIND_NETWORK, None::<bollard::query_parameters::InspectNetworkOptions>)
        .await
        .is_err()
    {
        return Ok(());
    }
    let attached = docker
        .inspect_container(REGISTRY_NAME, None)
        .await
        .ok()
        .and_then(|i| i.network_settings)
        .and_then(|n| n.networks)
        .is_some_and(|n| n.contains_key(KIND_NETWORK));
    if !attached {
        docker
            .connect_network(
                KIND_NETWORK,
                bollard::models::NetworkConnectRequest {
                    container: REGISTRY_NAME.into(),
                    ..Default::default()
                },
            )
            .await
            .map_err(|e| format!("connect {REGISTRY_NAME} to the kind network: {e}"))?;
    }
    Ok(())
}

/// Creates (pulling `registry:2` if needed) and starts the registry. Safe to
/// call repeatedly.
pub(crate) async fn ensure_registry_core(state: &AppState) -> Result<(), String> {
    use futures_util::StreamExt;
    let _guard = REGISTRY_LOCK.lock().await;
    let client = local_client(state).await?;
    let docker = client.docker();
    if let Ok(info) = docker.inspect_container(REGISTRY_NAME, None).await {
        let running = info.state.and_then(|s| s.running).unwrap_or(false);
        if !running {
            docker
                .start_container(REGISTRY_NAME, None::<bollard::query_parameters::StartContainerOptions>)
                .await
                .map_err(|e| format!("start {REGISTRY_NAME}: {e}"))?;
        }
        ensure_kind_network_if_exists(docker).await?;
        return Ok(());
    }
    if docker.inspect_image(REGISTRY_IMAGE).await.is_err() {
        let opts = bollard::query_parameters::CreateImageOptionsBuilder::default()
            .from_image("registry")
            .tag("2")
            .build();
        let mut pull = docker.create_image(Some(opts), None, None);
        while let Some(item) = pull.next().await {
            if let Err(e) = item {
                return Err(format!("pull {REGISTRY_IMAGE}: {e}"));
            }
        }
    }
    let mut ports = HashMap::new();
    ports.insert(
        "5000/tcp".to_string(),
        Some(vec![bollard::models::PortBinding {
            host_ip: Some("127.0.0.1".into()),
            host_port: Some(REGISTRY_HOST_PORT.to_string()),
        }]),
    );
    let mut labels = HashMap::new();
    labels.insert("app.hsx2dock.role".to_string(), "kind-registry".to_string());
    let body = bollard::models::ContainerCreateBody {
        image: Some(REGISTRY_IMAGE.into()),
        env: Some(vec!["REGISTRY_STORAGE_DELETE_ENABLED=true".into()]),
        labels: Some(labels),
        exposed_ports: Some(vec!["5000/tcp".to_string()]),
        host_config: Some(bollard::models::HostConfig {
            port_bindings: Some(ports),
            binds: Some(vec![format!("{REGISTRY_VOLUME}:/var/lib/registry")]),
            restart_policy: Some(bollard::models::RestartPolicy {
                name: Some(bollard::models::RestartPolicyNameEnum::UNLESS_STOPPED),
                maximum_retry_count: None,
            }),
            ..Default::default()
        }),
        ..Default::default()
    };
    let opts = bollard::query_parameters::CreateContainerOptionsBuilder::default()
        .name(REGISTRY_NAME)
        .build();
    docker
        .create_container(Some(opts), body)
        .await
        .map_err(|e| format!("create {REGISTRY_NAME}: {e}"))?;
    docker
        .start_container(REGISTRY_NAME, None::<bollard::query_parameters::StartContainerOptions>)
        .await
        .map_err(|e| format!("start {REGISTRY_NAME}: {e}"))?;
    ensure_kind_network_if_exists(docker).await?;
    Ok(())
}

#[tauri::command]
pub async fn remove_registry(state: State<'_, Arc<AppState>>, delete_data: bool) -> Result<(), String> {
    remove_registry_core(&state, delete_data).await
}

pub(crate) async fn remove_registry_core(state: &AppState, delete_data: bool) -> Result<(), String> {
    let _guard = REGISTRY_LOCK.lock().await;
    let client = local_client(state).await?;
    let docker = client.docker();
    let opts = bollard::query_parameters::RemoveContainerOptionsBuilder::default().force(true).build();
    match docker.remove_container(REGISTRY_NAME, Some(opts)).await {
        Ok(()) => {}
        Err(bollard::errors::Error::DockerResponseServerError { status_code: 404, .. }) => {}
        Err(e) => return Err(format!("remove {REGISTRY_NAME}: {e}")),
    }
    if delete_data {
        let _ = docker
            .remove_volume(REGISTRY_VOLUME, None::<bollard::query_parameters::RemoveVolumeOptions>)
            .await;
    }
    Ok(())
}

#[tauri::command]
pub async fn connect_registry_to_cluster(
    state: State<'_, Arc<AppState>>,
    cluster: String,
) -> Result<(), String> {
    ensure_registry_core(&state).await?;
    wire_cluster_core(&state, &cluster).await
}

/// Idempotently ensures `/etc/containerd/config.toml` sets `config_path` to
/// `/etc/containerd/certs.d` so containerd reads `hosts.toml` files.
pub(crate) fn patch_containerd_config(toml_text: &str) -> (String, bool) {
    let already = toml_text.lines().any(|l| {
        let t = l.trim();
        !t.starts_with('#') && t.starts_with("config_path") && t.contains(super::kind_spec::CERTS_D)
    });
    if already {
        return (toml_text.to_string(), false);
    }

    let headers = [
        "[plugins.\"io.containerd.grpc.v1.cri\".registry]",
        "[plugins.'io.containerd.grpc.v1.cri'.registry]",
        "[plugins.\"io.containerd.cri.v1.images\".registry]",
        "[plugins.'io.containerd.cri.v1.images'.registry]",
    ];

    let mut lines: Vec<String> = toml_text.lines().map(str::to_string).collect();
    if let Some(sec_idx) = lines.iter().position(|l| headers.contains(&l.trim())) {
        let next_sec = lines[sec_idx + 1..]
            .iter()
            .position(|l| l.trim().starts_with('['))
            .map(|rel| sec_idx + 1 + rel)
            .unwrap_or(lines.len());
        let existing_key = (sec_idx + 1..next_sec).find(|&i| {
            let t = lines[i].trim();
            !t.starts_with('#') && t.starts_with("config_path")
        });
        let config_line = format!("  config_path = \"{}\"", super::kind_spec::CERTS_D);
        if let Some(k) = existing_key {
            lines[k] = config_line;
        } else {
            lines.insert(sec_idx + 1, config_line);
        }
        let mut out = lines.join("\n");
        if toml_text.ends_with('\n') || !out.is_empty() {
            out.push('\n');
        }
        return (out, true);
    }

    let mut out = toml_text.to_string();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    out.push_str(super::kind_spec::REGISTRY_CONTAINERD_PATCH);
    (out, true)
}

/// Attaches the registry to the `kind` network, ensures containerd's
/// `config_path` and `hosts.toml` are configured on every node of `cluster`,
/// and applies the hosting ConfigMap.
pub(crate) async fn wire_cluster_core(state: &AppState, cluster: &str) -> Result<(), String> {
    use base64::Engine as _;
    let cluster = cluster.trim();
    super::kind::check_cluster_name(cluster)?;
    let client = local_client(state).await?;
    let docker = client.docker();
    let attached = docker
        .inspect_container(REGISTRY_NAME, None)
        .await
        .map_err(|e| format!("{REGISTRY_NAME} is not created: {e}"))?
        .network_settings
        .and_then(|n| n.networks)
        .is_some_and(|n| n.contains_key(KIND_NETWORK));
    if !attached {
        docker
            .connect_network(
                KIND_NETWORK,
                bollard::models::NetworkConnectRequest {
                    container: REGISTRY_NAME.into(),
                    ..Default::default()
                },
            )
            .await
            .map_err(|e| format!("connect {REGISTRY_NAME} to the kind network: {e}"))?;
    }
    let mut filters = HashMap::new();
    filters.insert("label".to_string(), vec![format!("{CLUSTER_LABEL}={cluster}")]);
    let opts = bollard::query_parameters::ListContainersOptionsBuilder::default()
        .filters(&filters)
        .build();
    let nodes = docker.list_containers(Some(opts)).await.map_err(|e| e.to_string())?;
    if nodes.is_empty() {
        return Err(format!("cluster '{cluster}' has no running nodes"));
    }
    let script = node_hosts_script();
    for n in nodes {
        let Some(id) = n.id else { continue };
        let config_toml = client
            .exec_capture(&id, vec!["cat".into(), "/etc/containerd/config.toml".into()])
            .await
            .unwrap_or_default();
        let (patched, changed) = patch_containerd_config(&config_toml);
        client
            .exec_capture(&id, vec!["sh".into(), "-c".into(), script.clone()])
            .await
            .map_err(|e| format!("configure node registry: {e}"))?;
        if changed {
            let b64 = base64::engine::general_purpose::STANDARD.encode(patched.as_bytes());
            let patch_cmd = format!(
                "echo '{b64}' | base64 -d > /etc/containerd/config.toml.hsx2dock.tmp && \
                 mv /etc/containerd/config.toml.hsx2dock.tmp /etc/containerd/config.toml && \
                 systemctl restart containerd"
            );
            client
                .exec_capture(&id, vec!["sh".into(), "-c".into(), patch_cmd])
                .await
                .map_err(|e| format!("update containerd config.toml: {e}"))?;
        }
    }
    super::kind::apply_yaml_core(state, cluster, &hosting_configmap()).await?;
    super::kind::invalidate_kind_clusters_cache().await;
    Ok(())
}

/// Starts the registry when a cluster wired to it powers on: the engine stops
/// every container when it shuts down, and pushes or pulls through
/// `localhost:5001` would otherwise fail until someone starts it by hand. A
/// removed registry is left removed.
pub(crate) async fn start_for_cluster(state: &AppState, cluster: &str) {
    let Ok(client) = local_client(state).await else { return };
    let running = match client.docker().inspect_container(REGISTRY_NAME, None).await {
        Ok(info) => info.state.and_then(|s| s.running).unwrap_or(false),
        Err(_) => return,
    };
    if running || !node_wired(&client, &super::kind::control_plane_node(cluster)).await {
        return;
    }
    if let Err(e) = ensure_registry_core(state).await {
        tracing::warn!("could not start the local registry for {cluster}: {e}");
    }
}

/// Whether a node already has both `hosts.toml` and containerd's `config_path`.
pub(crate) async fn node_wired(
    client: &crate::docker::client::DockerClient,
    node: &str,
) -> bool {
    let path = format!("{}/{}/hosts.toml", super::kind_spec::CERTS_D, registry_host());
    let script = format!(
        "test -f '{path}' && grep -Eq '^[[:space:]]*config_path[[:space:]]*=.*{}' /etc/containerd/config.toml && echo yes",
        super::kind_spec::CERTS_D
    );
    client
        .exec_capture(node, vec!["sh".into(), "-c".into(), script])
        .await
        .map(|o| o.trim() == "yes")
        .unwrap_or(false)
}

#[tauri::command]
pub async fn push_to_local_registry(
    app: tauri::AppHandle,
    state: State<'_, Arc<AppState>>,
    image: String,
) -> Result<String, String> {
    push_to_local_registry_core(&state, Some(&app), &image).await
}

/// Tags `image` as `localhost:5001/…` and pushes it; returns the new ref.
pub(crate) async fn push_to_local_registry_core(
    state: &AppState,
    app: Option<&tauri::AppHandle>,
    image: &str,
) -> Result<String, String> {
    ensure_registry_core(state).await?;
    let target = local_registry_ref(image)?;
    // Docker `tag_image` takes a repo and tag (digests cannot be tagged directly).
    let (base, digest) = match target.split_once('@') {
        Some((b, d)) => (b, Some(d)),
        None => (target.as_str(), None),
    };
    let last_seg = base.rsplit('/').next().unwrap_or(base);
    let (repo, tag): (&str, String) = if last_seg.contains(':') {
        let (r, t) = base.rsplit_once(':').ok_or("bad target ref")?;
        (r, t.to_string())
    } else if let Some(d) = digest {
        (base, short_digest_tag(d))
    } else {
        return Err("bad target ref".into());
    };
    let push_ref = format!("{repo}:{tag}");
    let client = local_client(state).await?;
    let opts = bollard::query_parameters::TagImageOptionsBuilder::default()
        .repo(repo)
        .tag(&tag)
        .build();
    client
        .docker()
        .tag_image(image.trim(), Some(opts))
        .await
        .map_err(|e| format!("tag {image} as {push_ref}: {e}"))?;
    super::images::push_image_core(state, app, push_ref.clone()).await?;
    Ok(push_ref)
}

fn short_digest_tag(digest: &str) -> String {
    let hex = digest.split(':').nth(1).unwrap_or(digest);
    let short: String = hex.chars().take(12).collect();
    format!("sha256-{short}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refs_are_rewritten_into_the_local_registry() {
        assert_eq!(local_registry_ref("nginx:1.27").unwrap(), "localhost:5001/nginx:1.27");
        assert_eq!(local_registry_ref("nginx").unwrap(), "localhost:5001/nginx:latest");
        assert_eq!(local_registry_ref("me/app").unwrap(), "localhost:5001/me/app:latest");
        assert_eq!(local_registry_ref("ghcr.io/a/b:v1").unwrap(), "localhost:5001/a/b:v1");
        assert_eq!(local_registry_ref("docker.io/library/redis:7").unwrap(), "localhost:5001/redis:7");
        assert_eq!(local_registry_ref("localhost:5001/x:1").unwrap(), "localhost:5001/x:1");
        assert_eq!(local_registry_ref("reg:5000/team/app").unwrap(), "localhost:5001/team/app:latest");
        assert!(local_registry_ref(" ").is_err());
    }

    #[test]
    fn node_script_and_configmap_point_at_the_registry() {
        assert!(hosts_toml().contains("http://kind-registry:5000"));
        let s = node_hosts_script();
        assert!(s.contains("/etc/containerd/certs.d/localhost:5001"));
        assert!(s.contains("base64 -d"));
        let cm = hosting_configmap();
        assert!(cm.contains("namespace: kube-public") && cm.contains("host: \"localhost:5001\""));
        assert!(is_local_registry_host("localhost:5001") && !is_local_registry_host("docker.io"));
    }

    #[test]
    fn short_digest_tag_handles_multibyte_utf8_safely() {
        assert_eq!(short_digest_tag("sha256:abcdef0123456789"), "sha256-abcdef012345");
        assert_eq!(short_digest_tag("sha256:ééééééééééééé"), "sha256-éééééééééééé");
    }
}
