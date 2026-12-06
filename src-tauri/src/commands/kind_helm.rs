//! Helm on kind clusters through the app-managed helm binary. Repos and the
//! cache live under the app's tools dir, never the user's ~/.config/helm.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::State;

use super::k8s_tools::{helm_scratch_dir, run_tool, run_tool_with, Tool};
use crate::state::AppState;

const QUICK: Duration = Duration::from_secs(60);
const LONG: Duration = Duration::from_secs(660);
const MAX_VALUES_BYTES: usize = 1024 * 1024;

fn check_release_name(kind: &str, n: &str) -> Result<(), String> {
    let ok = !n.is_empty()
        && n.len() <= 53
        && n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !n.starts_with('-')
        && !n.ends_with('-');
    if ok { Ok(()) } else { Err(format!("invalid {kind} '{n}'")) }
}

fn check_namespace_name(n: &str) -> Result<(), String> {
    super::kind::k8s_name_check(n)?;
    if n.len() > 63 || n.contains('.') {
        return Err(format!("invalid namespace '{n}'"));
    }
    Ok(())
}

fn is_blocked_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            let cgnat = a == 100 && (b & 0xC0) == 64;
            v4.is_loopback()
                || v4.is_link_local()
                || v4.is_private()
                || v4.is_unspecified()
                || v4.is_multicast()
                || v4.is_broadcast()
                || cgnat
        }
        std::net::IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_ip(std::net::IpAddr::V4(mapped));
            }
            let s0 = v6.segments()[0];
            let link_local = (s0 & 0xffc0) == 0xfe80;
            let unique_local = (s0 & 0xfe00) == 0xfc00;
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || link_local
                || unique_local
        }
    }
}

fn validate_remote_url(url: &str) -> Result<(), String> {
    let rest = if let Some(r) = url.strip_prefix("https://") {
        r
    } else if let Some(r) = url.strip_prefix("oci://") {
        r
    } else if url.starts_with("http://") {
        return Err("cleartext http:// chart URLs are not allowed; use https:// or oci://".into());
    } else {
        return Err("URL must use https:// or oci://".into());
    };
    let (authority, path_and_rest) = match rest.find(['/', '?', '#']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.is_empty() || authority.contains('@') {
        return Err("invalid URL authority".into());
    }
    let host = if let Some(after_open) = authority.strip_prefix('[') {
        let Some((h, tail)) = after_open.split_once(']') else {
            return Err("invalid IPv6 host in URL".into());
        };
        if let Some(port_s) = tail.strip_prefix(':') {
            let p: u16 = port_s.parse().map_err(|_| "invalid port in URL".to_string())?;
            if p == 0 {
                return Err("invalid port in URL".into());
            }
        } else if !tail.is_empty() {
            return Err("invalid host in URL".into());
        }
        h
    } else if let Some((h, port_s)) = authority.rsplit_once(':') {
        let p: u16 = port_s.parse().map_err(|_| "invalid port in URL".to_string())?;
        if p == 0 {
            return Err("invalid port in URL".into());
        }
        h
    } else {
        authority
    };
    if host.is_empty() {
        return Err("URL host is required".into());
    }
    let host_lower = host.trim_end_matches('.').to_ascii_lowercase();
    if host_lower == "localhost"
        || host_lower.ends_with(".localhost")
        || host_lower == "metadata"
        || host_lower == "metadata.google.internal"
        || host_lower.ends_with(".internal")
    {
        return Err(format!("refusing local or metadata host '{host}'"));
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if is_blocked_ip(ip) {
            return Err(format!("refusing non-public IP address '{host}'"));
        }
    }
    let path_only = path_and_rest.split(['?', '#']).next().unwrap_or("");
    if path_only.len() <= 1 || !path_only.starts_with('/') {
        return Err("chart URL must include a path".into());
    }
    if path_only.split('/').any(|seg| seg == "..") {
        return Err("chart URL must not contain '..'".into());
    }
    Ok(())
}

/// Chart reference: `<repo>/<chart>`, `oci://…`, `https://…tgz`. Never a flag or local path.
pub(crate) fn check_chart(c: &str) -> Result<(), String> {
    if c.is_empty()
        || c.starts_with('-')
        || c.len() > 512
        || c.chars().any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
    {
        return Err(format!("invalid chart reference '{c}' (use repo/chart, oci://… or https://…)"));
    }
    if c.starts_with("oci://") || c.starts_with("https://") || c.starts_with("http://") {
        return validate_remote_url(c);
    }
    let Some((repo, chart)) = c.split_once('/') else {
        return Err(format!("invalid chart reference '{c}' (use repo/chart, oci://… or https://…)"));
    };
    let repo_ok = !repo.is_empty()
        && !repo.starts_with('-')
        && !repo.ends_with('-')
        && repo
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-');
    let chart_ok = !chart.is_empty()
        && !chart.contains('/')
        && !chart.contains("..")
        && chart != "."
        && chart
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || "._-".contains(ch));
    if repo_ok && chart_ok {
        Ok(())
    } else {
        Err(format!("invalid chart reference '{c}' (use repo/chart, oci://… or https://…)"))
    }
}

fn check_version(v: &str) -> Result<(), String> {
    let ok = !v.starts_with('-')
        && v.len() <= 64
        && v.chars().all(|c| c.is_ascii_alphanumeric() || ".-+~^<>=*, ".contains(c));
    if ok { Ok(()) } else { Err(format!("invalid version '{v}'")) }
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

fn sweep_stale_scratch(dir: &std::path::Path) {
    static SWEPT: std::sync::Once = std::sync::Once::new();
    SWEPT.call_once(|| {
        let own_prefix = format!("values-{}-", std::process::id());
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.starts_with("values-") && name.ends_with(".yaml") && !name.starts_with(&own_prefix) {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
    });
}

/// A private values file that is removed when dropped.
struct ValuesFile(PathBuf);
impl ValuesFile {
    fn new(yaml: &str) -> Result<Self, String> {
        if yaml.len() > MAX_VALUES_BYTES {
            return Err(format!(
                "values file is {} KiB; the limit is {} KiB",
                yaml.len() / 1024,
                MAX_VALUES_BYTES / 1024
            ));
        }
        // Reject non-YAML or non-mapping / multi-document values early.
        let docs = yaml_rust2::YamlLoader::load_from_str(yaml)
            .map_err(|e| format!("values are not valid YAML: {e}"))?;
        if docs.len() != 1 || !matches!(docs.first(), Some(yaml_rust2::Yaml::Hash(_))) {
            return Err("values must be a single YAML mapping (key: value)".into());
        }
        let dir = helm_scratch_dir();
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&dir)
                .map_err(|e| e.to_string())?;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        }
        #[cfg(not(unix))]
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        sweep_stale_scratch(&dir);
        static VALUES_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let seq = VALUES_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = dir.join(format!("values-{}-{nanos}-{seq}.yaml", std::process::id()));
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
                .map_err(|e| e.to_string())?;
            if let Err(e) = f.write_all(yaml.as_bytes()).and_then(|_| f.sync_all()) {
                let _ = std::fs::remove_file(&path);
                return Err(e.to_string());
            }
        }
        #[cfg(not(unix))]
        std::fs::write(&path, yaml).map_err(|e| e.to_string())?;
        Ok(Self(path))
    }
}
impl Drop for ValuesFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn parse_json(out: &str) -> Result<serde_json::Value, String> {
    let t = out.trim();
    if t.is_empty() {
        return Ok(serde_json::Value::Array(vec![]));
    }
    serde_json::from_str(t).map_err(|e| format!("unexpected helm output: {e}"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HelmRelease {
    pub name: String,
    pub namespace: String,
    pub revision: String,
    pub updated: String,
    pub status: String,
    pub chart: String,
    pub app_version: String,
}

#[tauri::command]
pub async fn helm_list_releases(state: State<'_, Arc<AppState>>, cluster: String) -> Result<Vec<HelmRelease>, String> {
    helm_list_releases_core(&state, &cluster).await
}

pub(crate) async fn helm_list_releases_core(state: &AppState, cluster: &str) -> Result<Vec<HelmRelease>, String> {
    super::kind::check_cluster_name(cluster)?;
    let out = run_tool(state, Tool::Helm, cluster, &s(&["list", "-A", "-a", "-o", "json"]), QUICK).await?;
    serde_json::from_value(parse_json(&out)?).map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HelmReleaseDetail {
    pub values: String,
    pub all_values: String,
    pub manifest: String,
    pub notes: String,
    pub history: serde_json::Value,
}

#[tauri::command]
pub async fn helm_release_detail(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    namespace: String,
    name: String,
) -> Result<HelmReleaseDetail, String> {
    helm_release_detail_core(&state, &cluster, &namespace, &name).await
}

pub(crate) async fn helm_release_detail_core(
    state: &AppState,
    cluster: &str,
    namespace: &str,
    name: &str,
) -> Result<HelmReleaseDetail, String> {
    super::kind::check_cluster_name(cluster)?;
    check_namespace_name(namespace)?;
    check_release_name("release name", name)?;
    let kc = super::k8s_tools::cluster_kubeconfig_file(state, cluster).await?;
    let get = |what: &'static str, extra: &'static [&'static str]| {
        let mut a = s(&["get", what, name, "-n", namespace]);
        a.extend(s(extra));
        let kc = &kc;
        async move { run_tool_with(Tool::Helm, Some(kc), &a, QUICK).await }
    };
    let hist_args = s(&["history", name, "-n", namespace, "-o", "json"]);
    let (values, all_values, manifest, notes, history) = tokio::join!(
        get("values", &["-o", "yaml"]),
        get("values", &["-a", "-o", "yaml"]),
        get("manifest", &[]),
        get("notes", &[]),
        run_tool_with(Tool::Helm, Some(&kc), &hist_args, QUICK),
    );
    Ok(HelmReleaseDetail {
        values: values?,
        all_values: all_values?,
        manifest: manifest?,
        notes: notes.unwrap_or_default(),
        history: parse_json(&history?)?,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelmInstallRequest {
    pub cluster: String,
    pub namespace: String,
    pub name: String,
    pub chart: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub values: Option<String>,
    /// Upgrade an existing release (`helm upgrade --install`) instead of a fresh install.
    #[serde(default)]
    pub upgrade: bool,
    /// Keep the release's current values and merge `values` on top.
    #[serde(default)]
    pub reuse_values: bool,
}

pub(crate) fn install_args(req: &HelmInstallRequest, values_file: Option<&str>) -> Result<Vec<String>, String> {
    check_namespace_name(&req.namespace)?;
    check_release_name("release name", &req.name)?;
    check_chart(&req.chart)?;
    let mut a = if req.upgrade {
        s(&["upgrade", "--install", &req.name, &req.chart])
    } else {
        s(&["install", &req.name, &req.chart])
    };
    a.extend(s(&["-n", &req.namespace, "--create-namespace", "--wait", "--timeout", "10m", "-o", "json"]));
    if let Some(v) = req.version.as_deref().filter(|v| !v.trim().is_empty()) {
        check_version(v.trim())?;
        a.extend(s(&["--version", v.trim()]));
    }
    if req.upgrade && req.reuse_values {
        a.push("--reuse-values".into());
    }
    if let Some(f) = values_file {
        a.extend(s(&["-f", f]));
    }
    Ok(a)
}

#[tauri::command]
pub async fn helm_install(state: State<'_, Arc<AppState>>, req: HelmInstallRequest) -> Result<String, String> {
    helm_install_core(&state, req).await
}

pub(crate) async fn helm_install_core(state: &AppState, req: HelmInstallRequest) -> Result<String, String> {
    super::kind::check_cluster_name(&req.cluster)?;
    let vf = match req.values.as_deref().filter(|v| !v.trim().is_empty()) {
        Some(v) => Some(ValuesFile::new(v)?),
        None => None,
    };
    let args = install_args(&req, vf.as_ref().map(|f| f.0.to_str().unwrap_or_default()))?;
    let out = run_tool(state, Tool::Helm, &req.cluster, &args, LONG).await?;
    let v = parse_json(&out)?;
    Ok(format!(
        "{} {} revision {} ({})",
        req.name,
        if req.upgrade { "upgraded" } else { "installed" },
        v["version"],
        v["info"]["status"].as_str().unwrap_or("unknown")
    ))
}

#[tauri::command]
pub async fn helm_rollback(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    namespace: String,
    name: String,
    revision: u32,
) -> Result<(), String> {
    helm_rollback_core(&state, &cluster, &namespace, &name, revision).await
}

pub(crate) async fn helm_rollback_core(
    state: &AppState,
    cluster: &str,
    namespace: &str,
    name: &str,
    revision: u32,
) -> Result<(), String> {
    super::kind::check_cluster_name(cluster)?;
    check_namespace_name(namespace)?;
    check_release_name("release name", name)?;
    let rev = revision.to_string();
    run_tool(state, Tool::Helm, cluster, &s(&["rollback", name, &rev, "-n", namespace, "--wait", "--timeout", "10m"]), LONG)
        .await
        .map(|_| ())
}

#[tauri::command]
pub async fn helm_uninstall(
    state: State<'_, Arc<AppState>>,
    cluster: String,
    namespace: String,
    name: String,
) -> Result<(), String> {
    helm_uninstall_core(&state, &cluster, &namespace, &name).await
}

pub(crate) async fn helm_uninstall_core(state: &AppState, cluster: &str, namespace: &str, name: &str) -> Result<(), String> {
    super::kind::check_cluster_name(cluster)?;
    check_namespace_name(namespace)?;
    check_release_name("release name", name)?;
    run_tool(state, Tool::Helm, cluster, &s(&["uninstall", name, "-n", namespace, "--wait", "--timeout", "5m"]), LONG)
        .await
        .map(|_| ())
}

// ------------------------------------------------------------------ repos

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HelmRepo {
    pub name: String,
    pub url: String,
}

#[tauri::command]
pub async fn helm_repo_list() -> Result<Vec<HelmRepo>, String> {
    match run_tool_with(Tool::Helm, None, &s(&["repo", "list", "-o", "json"]), QUICK).await {
        Ok(out) => serde_json::from_value(parse_json(&out)?).map_err(|e| e.to_string()),
        // `helm repo list` fails when no repositories exist yet.
        Err(e) if e.contains("no repositories") => Ok(vec![]),
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub async fn helm_repo_add(name: String, url: String) -> Result<(), String> {
    helm_repo_add_core(&name, &url).await
}

pub(crate) async fn helm_repo_add_core(name: &str, url: &str) -> Result<(), String> {
    check_release_name("repository name", name)?;
    if !(url.starts_with("https://") || url.starts_with("http://"))
        || url.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("Repository URL must be http(s)".into());
    }
    // Reject cloud metadata endpoints even if someone uses http:// for a local repo.
    let after_scheme = url.split_once("://").map(|(_, r)| r).unwrap_or("");
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.split('@').next_back().unwrap_or("");
    let host_no_port = if let Some(h) = host.strip_prefix('[') {
        h.split(']').next().unwrap_or("")
    } else {
        host.split(':').next().unwrap_or("")
    };
    let lower = host_no_port.trim_end_matches('.').to_ascii_lowercase();
    if lower == "metadata" || lower == "metadata.google.internal" {
        return Err(format!("refusing metadata host '{host_no_port}'"));
    }
    if let Ok(ip) = host_no_port.parse::<std::net::IpAddr>() {
        let is_link_local = match ip {
            std::net::IpAddr::V4(v4) => v4.is_link_local(),
            std::net::IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) == 0xfe80,
        };
        if is_link_local {
            return Err(format!("refusing link-local IP '{host_no_port}'"));
        }
    }
    run_tool_with(Tool::Helm, None, &s(&["repo", "add", name, url, "--force-update"]), QUICK).await?;
    Ok(())
}

#[tauri::command]
pub async fn helm_repo_remove(name: String) -> Result<(), String> {
    check_release_name("repository name", &name)?;
    run_tool_with(Tool::Helm, None, &s(&["repo", "remove", &name]), QUICK).await.map(|_| ())
}

#[tauri::command]
pub async fn helm_repo_update() -> Result<String, String> {
    run_tool_with(Tool::Helm, None, &s(&["repo", "update"]), Duration::from_secs(180)).await
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HelmChart {
    pub name: String,
    pub version: String,
    pub app_version: String,
    pub description: String,
}

#[tauri::command]
pub async fn helm_search(query: String, versions: Option<bool>) -> Result<Vec<HelmChart>, String> {
    helm_search_core(&query, versions.unwrap_or(false)).await
}

pub(crate) async fn helm_search_core(query: &str, versions: bool) -> Result<Vec<HelmChart>, String> {
    let q = query.trim();
    if q.starts_with('-') || q.len() > 200 || q.chars().any(|c| c.is_control()) {
        return Err("invalid search query".into());
    }
    let mut a = s(&["search", "repo"]);
    if versions {
        a.push("--versions".into());
    }
    a.extend(s(&["-o", "json"]));
    if !q.is_empty() {
        a.push("--".into());
        a.push(q.to_string());
    }
    let out = run_tool_with(Tool::Helm, None, &a, QUICK).await?;
    serde_json::from_value(parse_json(&out)?).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn helm_show_values(chart: String, version: Option<String>) -> Result<String, String> {
    check_chart(&chart)?;
    let mut a = s(&["show", "values", &chart]);
    if let Some(v) = version.as_deref().filter(|v| !v.trim().is_empty()) {
        check_version(v.trim())?;
        a.extend(s(&["--version", v.trim()]));
    }
    run_tool_with(Tool::Helm, None, &a, Duration::from_secs(120)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req() -> HelmInstallRequest {
        HelmInstallRequest {
            cluster: "dev".into(),
            namespace: "web".into(),
            name: "nginx".into(),
            chart: "bitnami/nginx".into(),
            version: Some("18.1.0".into()),
            values: None,
            upgrade: false,
            reuse_values: true,
        }
    }

    #[test]
    fn install_args_are_built_safely() {
        let a = install_args(&req(), Some("/x/v.yaml")).unwrap();
        assert_eq!(&a[..3], &["install", "nginx", "bitnami/nginx"]);
        assert!(a.windows(2).any(|w| w == ["--version", "18.1.0"]));
        assert!(a.windows(2).any(|w| w == ["-f", "/x/v.yaml"]));
        assert!(!a.contains(&"--reuse-values".to_string()), "reuse only applies to upgrades");

        let mut r = req();
        r.upgrade = true;
        let a = install_args(&r, None).unwrap();
        assert_eq!(&a[..4], &["upgrade", "--install", "nginx", "bitnami/nginx"]);
        assert!(a.contains(&"--reuse-values".to_string()));
    }

    #[test]
    fn injection_is_rejected() {
        let mut r = req();
        r.chart = "--post-renderer=/bin/sh".into();
        assert!(install_args(&r, None).is_err());
        let mut r = req();
        r.version = Some("--set=x".into());
        assert!(install_args(&r, None).is_err());
        let mut r = req();
        r.name = "Bad Name".into();
        assert!(install_args(&r, None).is_err());
        assert!(check_chart("oci://registry-1.docker.io/bitnamicharts/nginx").is_ok());
        assert!(check_chart("nginx").is_err());
        assert!(check_version(">=1.2.0 <2").is_ok());
    }

    #[test]
    fn values_file_is_validated_and_cleaned_up() {
        assert!(ValuesFile::new("a: [").is_err());
        let p = {
            let f = ValuesFile::new("replicaCount: 2\n").unwrap();
            assert!(f.0.is_file());
            f.0.clone()
        };
        assert!(!p.exists());
    }
}
