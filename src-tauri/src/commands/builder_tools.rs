//! Builder tools that act outside a single build: buildx builder instances,
//! QEMU emulation status, the BuildKit cache, bake plans, and Trivy image
//! scans / SBOMs. Everything here runs only when the user asks for it —
//! `buildx du` and scans are far too costly to poll.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncBufReadExt;

use crate::docker::buildx;
use crate::state::AppState;

// ---------------------------------------------------------------------------
// Running buildx
// ---------------------------------------------------------------------------

async fn host(state: &AppState) -> Result<String, String> {
    state.active_docker_host().await
}

/// Run the bundled buildx with the active Docker host and shared buildx state.
/// Returns stdout; a non-zero exit becomes the last `ERROR:` line (or the
/// stderr tail).
pub(crate) async fn buildx_run(
    state: &AppState,
    args: &[String],
    cwd: Option<&Path>,
    timeout: Duration,
) -> Result<String, String> {
    let docker_host = host(state).await?;
    let paths = state.engine.paths();
    let bin = crate::docker::engine::buildx_plugin(&paths);
    if !bin.is_file() {
        return Err("buildx is not installed — install it under Settings › Updates".to_string());
    }
    let mut cmd = tokio::process::Command::new(&bin);
    cmd.args(args)
        .env("DOCKER_HOST", docker_host)
        .env("DOCKER_CONFIG", paths.current_dir.join("docker-config"))
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    if let Some(d) = cwd {
        cmd.current_dir(d);
    }
    let out = tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| format!("buildx {} timed out", args.first().cloned().unwrap_or_default()))?
        .map_err(|e| format!("{}: {e}", bin.display()))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
    }
    let err = String::from_utf8_lossy(&out.stderr);
    Err(err
        .lines()
        .rev()
        .find_map(|l| l.trim().strip_prefix("ERROR:").map(|e| e.trim().to_string()))
        .unwrap_or_else(|| {
            let tail: Vec<&str> = err.lines().rev().take(4).collect();
            tail.into_iter().rev().collect::<Vec<_>>().join("\n")
        }))
}

fn valid_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 64
        || !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        || name.starts_with(['-', '.'])
    {
        return Err(format!("Invalid builder name '{name}'"));
    }
    Ok(())
}

fn builder_args(builder: &Option<String>, args: &mut Vec<String>) -> Result<(), String> {
    if let Some(b) = builder.as_deref().map(str::trim).filter(|b| !b.is_empty()) {
        valid_name(b)?;
        args.push("--builder".into());
        args.push(b.to_string());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Builder instances
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn builder_instances(state: State<'_, Arc<AppState>>) -> Result<Vec<buildx::BuilderInstance>, String> {
    instances_core(&state).await
}

pub(crate) async fn instances_core(state: &AppState) -> Result<Vec<buildx::BuilderInstance>, String> {
    let out = buildx_run(state, &["ls".into(), "--format".into(), "json".into()], None, Duration::from_secs(30)).await?;
    Ok(buildx::parse_builder_ls(&out))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct CreateInstance {
    pub name: String,
    /// `docker-container` (default) or `docker`.
    pub driver: String,
    pub platforms: Vec<String>,
    /// `key=value` driver options (e.g. `image=moby/buildkit:v0.18.0`).
    pub driver_opts: Vec<String>,
    /// Make it the current builder.
    pub use_it: bool,
    /// Start it now (pulls the BuildKit image for docker-container).
    pub bootstrap: bool,
}

#[tauri::command]
pub async fn builder_instance_create(
    state: State<'_, Arc<AppState>>,
    options: CreateInstance,
) -> Result<Vec<buildx::BuilderInstance>, String> {
    instance_create_core(&state, options).await
}

pub(crate) async fn instance_create_core(state: &AppState, o: CreateInstance) -> Result<Vec<buildx::BuilderInstance>, String> {
    valid_name(o.name.trim())?;
    let driver = if o.driver.trim().is_empty() { "docker-container" } else { o.driver.trim() };
    if !matches!(driver, "docker-container" | "docker") {
        return Err(format!("Driver '{driver}' is not supported here (use docker-container)"));
    }
    let mut args: Vec<String> = vec!["create".into(), "--name".into(), o.name.trim().into(), "--driver".into(), driver.into()];
    let platforms: Vec<&str> = o.platforms.iter().map(|p| p.trim()).filter(|p| !p.is_empty()).collect();
    for p in &platforms {
        buildx::validate_platform(p)?;
    }
    if !platforms.is_empty() {
        args.push("--platform".into());
        args.push(platforms.join(","));
    }
    for d in o.driver_opts.iter().map(|d| d.trim()).filter(|d| !d.is_empty()) {
        if !d.contains('=') || d.contains(char::is_whitespace) {
            return Err(format!("Driver option '{d}' must look like key=value"));
        }
        args.push("--driver-opt".into());
        args.push(d.to_string());
    }
    if o.use_it {
        args.push("--use".into());
    }
    if o.bootstrap {
        args.push("--bootstrap".into());
    }
    buildx_run(state, &args, None, Duration::from_secs(900)).await?;
    instances_core(state).await
}

async fn instance_driver(state: &AppState, name: &str) -> Result<String, String> {
    instances_core(state)
        .await?
        .into_iter()
        .find(|i| i.name == name)
        .map(|i| i.driver)
        .ok_or_else(|| format!("Builder '{name}' not found"))
}

/// `rm`, `use`, `stop` or `bootstrap` one builder.
#[tauri::command]
pub async fn builder_instance_action(
    state: State<'_, Arc<AppState>>,
    name: String,
    action: String,
) -> Result<Vec<buildx::BuilderInstance>, String> {
    instance_action_core(&state, &name, &action).await
}

pub(crate) async fn instance_action_core(state: &AppState, name: &str, action: &str) -> Result<Vec<buildx::BuilderInstance>, String> {
    let name = name.trim().to_string();
    valid_name(&name)?;
    let args: Vec<String> = match action {
        "rm" => {
            if instance_driver(state, &name).await? == "docker" {
                return Err("Builders of the docker driver belong to the engine and cannot be removed".to_string());
            }
            vec!["rm".into(), name]
        }
        "use" => vec!["use".into(), name],
        "stop" => vec!["stop".into(), name],
        "bootstrap" => vec!["inspect".into(), "--bootstrap".into(), name],
        other => return Err(format!("Unknown builder action '{other}'")),
    };
    buildx_run(state, &args, None, Duration::from_secs(900)).await?;
    instances_core(state).await
}

// ---------------------------------------------------------------------------
// QEMU emulation (binfmt_misc)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Emulator {
    pub name: String,
    pub enabled: bool,
    pub interpreter: String,
    /// Docker platform this emulator serves, when known.
    pub platform: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BinfmtStatus {
    pub native: String,
    pub emulators: Vec<Emulator>,
    /// Platforms the host can build for: native plus enabled emulators.
    pub platforms: Vec<String>,
}

fn qemu_platform(name: &str) -> Option<&'static str> {
    let arch = name.strip_prefix("qemu-").unwrap_or(name);
    Some(match arch {
        "aarch64" => "linux/arm64",
        "arm" => "linux/arm/v7",
        "armeb" => return None,
        "riscv64" => "linux/riscv64",
        "ppc64le" => "linux/ppc64le",
        "s390x" => "linux/s390x",
        "x86_64" => "linux/amd64",
        "i386" => "linux/386",
        "mips64el" => "linux/mips64le",
        "mips64" => "linux/mips64",
        "loongarch64" => "linux/loong64",
        _ => return None,
    })
}

pub(crate) fn binfmt_status_from(dir: &Path) -> BinfmtStatus {
    let native = match std::env::consts::ARCH {
        "x86_64" => "linux/amd64",
        "aarch64" => "linux/arm64",
        other => other,
    }
    .to_string();
    let mut emulators = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if matches!(name.as_str(), "register" | "status") {
                continue;
            }
            let text = std::fs::read_to_string(e.path()).unwrap_or_default();
            let enabled = text.lines().next().is_some_and(|l| l.trim() == "enabled");
            let interpreter = text
                .lines()
                .find_map(|l| l.strip_prefix("interpreter "))
                .unwrap_or_default()
                .to_string();
            emulators.push(Emulator { platform: qemu_platform(&name).map(str::to_string), name, enabled, interpreter });
        }
    }
    emulators.sort_by(|a, b| a.name.cmp(&b.name));
    let mut platforms = vec![native.clone()];
    if native == "linux/amd64" {
        platforms.push("linux/386".into());
    }
    for e in emulators.iter().filter(|e| e.enabled) {
        if let Some(p) = &e.platform {
            if !platforms.contains(p) {
                platforms.push(p.clone());
            }
        }
    }
    BinfmtStatus { native, emulators, platforms }
}

pub(crate) async fn binfmt_status_core(state: &AppState) -> Result<BinfmtStatus, String> {
    if state.remote_endpoint_active().await {
        return Err("Host QEMU/binfmt_misc emulation status is only available for the local engine".to_string());
    }
    tokio::task::spawn_blocking(|| binfmt_status_from(Path::new("/proc/sys/fs/binfmt_misc")))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn builder_binfmt_status(state: State<'_, Arc<AppState>>) -> Result<BinfmtStatus, String> {
    binfmt_status_core(&state).await
}

// ---------------------------------------------------------------------------
// Build cache
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn builder_cache_usage(
    state: State<'_, Arc<AppState>>,
    builder: Option<String>,
) -> Result<buildx::CacheUsage, String> {
    cache_usage_core(&state, builder).await
}

pub(crate) async fn cache_usage_core(state: &AppState, builder: Option<String>) -> Result<buildx::CacheUsage, String> {
    let mut args: Vec<String> = vec!["du".into(), "--format".into(), "json".into()];
    builder_args(&builder, &mut args)?;
    let out = buildx_run(state, &args, None, Duration::from_secs(120)).await?;
    Ok(buildx::parse_du(&out))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct PruneOptions {
    pub builder: Option<String>,
    /// Also remove internal/frontend images and shared records.
    pub all: bool,
    /// Only records unused for this long, e.g. `24h`.
    pub until: String,
    /// Keep at most this much cache, e.g. `5GB`.
    pub max_used_space: String,
    /// Extra `--filter` values, e.g. `type=exec.cachemount`.
    pub filters: Vec<String>,
}

/// Returns the bytes reclaimed.
#[tauri::command]
pub async fn builder_cache_prune(state: State<'_, Arc<AppState>>, options: PruneOptions) -> Result<u64, String> {
    cache_prune_core(&state, options).await
}

pub(crate) async fn cache_prune_core(state: &AppState, o: PruneOptions) -> Result<u64, String> {
    let mut args: Vec<String> = vec!["prune".into(), "--force".into()];
    builder_args(&o.builder, &mut args)?;
    if o.all {
        args.push("--all".into());
    }
    let until = o.until.trim();
    if !until.is_empty() {
        if !until.chars().all(|c| c.is_ascii_alphanumeric() || c == '.') {
            return Err(format!("Invalid age '{until}' (e.g. 24h)"));
        }
        args.push("--filter".into());
        args.push(format!("until={until}"));
    }
    for f in o.filters.iter().map(|f| f.trim()).filter(|f| !f.is_empty()) {
        if f.contains(char::is_whitespace) {
            return Err(format!("Invalid filter '{f}'"));
        }
        args.push("--filter".into());
        args.push(f.to_string());
    }
    let keep: String = o.max_used_space.chars().filter(|c| !c.is_whitespace()).collect();
    if !keep.is_empty() {
        if !keep.chars().all(|c| c.is_ascii_alphanumeric() || c == '.') {
            return Err(format!("Invalid size '{keep}' (e.g. 5GB)"));
        }
        args.push("--max-used-space".into());
        args.push(keep);
    }
    let out = buildx_run(state, &args, None, Duration::from_secs(900)).await?;
    Ok(buildx::parse_prune_total(&out))
}

// ---------------------------------------------------------------------------
// Bake
// ---------------------------------------------------------------------------

/// Targets a bake definition offers, with their tags and platforms.
#[tauri::command]
pub async fn builder_bake_plan(
    state: State<'_, Arc<AppState>>,
    context_dir: String,
    files: Vec<String>,
) -> Result<buildx::BakePlan, String> {
    bake_plan_core(&state, context_dir, files).await
}

pub(crate) async fn bake_plan_core(
    state: &AppState,
    context_dir: String,
    files: Vec<String>,
) -> Result<buildx::BakePlan, String> {
    let dir = PathBuf::from(context_dir.trim());
    if !dir.is_absolute() || !dir.is_dir() {
        return Err(format!("'{context_dir}' is not a directory"));
    }
    let canon_dir = dir.canonicalize().map_err(|e| format!("'{context_dir}': {e}"))?;
    let mut file_args = Vec::new();
    for f in files.iter().map(|f| f.trim()).filter(|f| !f.is_empty()) {
        let fp = Path::new(f);
        if fp.is_absolute()
            || fp
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir | std::path::Component::Prefix(_)))
        {
            return Err(format!("Bake file '{f}' must be inside the directory"));
        }
        let candidate = dir.join(fp);
        if candidate.exists() || candidate.is_symlink() {
            let canon_file = candidate
                .canonicalize()
                .map_err(|e| format!("Bake file '{f}': {e}"))?;
            if !canon_file.starts_with(&canon_dir) {
                return Err(format!("Bake file '{f}' escapes the directory"));
            }
        }
        file_args.push("--file".to_string());
        file_args.push(f.to_string());
    }
    let mut list_args: Vec<String> = vec!["bake".into(), "--list=type=targets,format=json".into()];
    list_args.extend(file_args.iter().cloned());
    let listed = buildx_run(&state, &list_args, Some(&dir), Duration::from_secs(60)).await?;
    let names: Vec<String> = serde_json::from_str::<Vec<serde_json::Value>>(listed.trim())
        .map_err(|e| format!("bake --list: {e}"))?
        .into_iter()
        .filter(|v| !v.get("group").and_then(|g| g.as_bool()).unwrap_or(false))
        .filter_map(|v| v.get("name").and_then(|n| n.as_str()).map(str::to_string))
        .collect();
    for n in &names {
        buildx::validate_bake_target(n)?;
    }
    let mut print_args: Vec<String> = vec!["bake".into(), "--print".into()];
    print_args.extend(file_args.iter().cloned());
    if !names.is_empty() {
        print_args.push("--".into());
        print_args.extend(names);
    }
    let printed = buildx_run(&state, &print_args, Some(&dir), Duration::from_secs(60)).await?;
    let mut plan = buildx::parse_bake_print(&printed)?;
    // `--print` with explicit targets reports them as the default group;
    // ask for the real default group separately.
    if let Ok(def) = buildx_run(
        &state,
        &[vec!["bake".to_string(), "--print".into()], file_args].concat(),
        Some(&dir),
        Duration::from_secs(60),
    )
    .await
    {
        if let Ok(d) = buildx::parse_bake_print(&def) {
            plan.default_targets = d.default_targets;
        }
    }
    Ok(plan)
}

// ---------------------------------------------------------------------------
// Trivy
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Vulnerability {
    pub id: String,
    pub package: String,
    pub installed: String,
    pub fixed: String,
    pub severity: String,
    pub title: String,
    pub url: String,
    /// What was scanned (OS packages, a lockfile, …).
    pub target: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SeverityCounts {
    pub critical: u32,
    pub high: u32,
    pub medium: u32,
    pub low: u32,
    pub unknown: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ScanReport {
    pub image: String,
    pub scanned_at: i64,
    pub os: Option<String>,
    pub counts: SeverityCounts,
    /// Vulnerabilities with a fixed version available.
    pub fixable: u32,
    /// Most severe first; capped at [`MAX_VULNS`].
    pub vulnerabilities: Vec<Vulnerability>,
    pub truncated: bool,
}

const MAX_VULNS: usize = 2000;

fn severity_rank(s: &str) -> u8 {
    match s {
        "CRITICAL" => 0,
        "HIGH" => 1,
        "MEDIUM" => 2,
        "LOW" => 3,
        _ => 4,
    }
}

pub(crate) fn parse_trivy_report(image: &str, json: &str, now: i64) -> Result<ScanReport, String> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(|e| format!("Trivy output: {e}"))?;
    let s = |x: &serde_json::Value, k: &str| x.get(k).and_then(|y| y.as_str()).unwrap_or_default().to_string();
    let mut r = ScanReport { image: image.to_string(), scanned_at: now, ..Default::default() };
    if let Some(os) = v.get("Metadata").and_then(|m| m.get("OS")) {
        let fam = s(os, "Family");
        if !fam.is_empty() {
            r.os = Some(format!("{fam} {}", s(os, "Name")).trim().to_string());
        }
    }
    let mut all = Vec::new();
    for res in v.get("Results").and_then(|x| x.as_array()).into_iter().flatten() {
        let target = s(res, "Target");
        for vu in res.get("Vulnerabilities").and_then(|x| x.as_array()).into_iter().flatten() {
            let sev = s(vu, "Severity").to_uppercase();
            match sev.as_str() {
                "CRITICAL" => r.counts.critical += 1,
                "HIGH" => r.counts.high += 1,
                "MEDIUM" => r.counts.medium += 1,
                "LOW" => r.counts.low += 1,
                _ => r.counts.unknown += 1,
            }
            let fixed = s(vu, "FixedVersion");
            if !fixed.is_empty() {
                r.fixable += 1;
            }
            all.push(Vulnerability {
                id: s(vu, "VulnerabilityID"),
                package: s(vu, "PkgName"),
                installed: s(vu, "InstalledVersion"),
                fixed,
                severity: sev,
                title: s(vu, "Title"),
                url: s(vu, "PrimaryURL"),
                target: target.clone(),
            });
        }
    }
    all.sort_by(|a, b| severity_rank(&a.severity).cmp(&severity_rank(&b.severity)).then(a.id.cmp(&b.id)));
    r.truncated = all.len() > MAX_VULNS;
    all.truncate(MAX_VULNS);
    r.vulnerabilities = all;
    Ok(r)
}

fn scans_dir() -> PathBuf {
    dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("/tmp"))
        .join(crate::migrate::APP_DIR)
        .join("builder")
        .join("scans")
}

fn scan_file(image: &str) -> PathBuf {
    let safe: String = image.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '.' { c } else { '_' }).collect();
    // `a/b:1` and `a_b:1` clean to the same text; the hash of the real name
    // keeps their reports apart (FNV-1a, stable across runs unlike DefaultHasher).
    let hash = image
        .bytes()
        .fold(0xcbf29ce484222325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100000001b3));
    let safe: String = safe.chars().take(80).collect();
    scans_dir().join(format!("{safe}-{hash:016x}.json"))
}

/// Images being scanned right now (one scan per image at a time).
static SCANNING: LazyLock<Mutex<HashMap<String, ()>>> = LazyLock::new(Default::default);

async fn trivy_cmd(state: &AppState) -> Result<(tokio::process::Command, String), String> {
    let docker_host = host(state).await?;
    let paths = state.engine.paths();
    let bin = crate::docker::engine::trivy_bin(&paths);
    if !bin.is_file() {
        return Err("Trivy is not installed — install it under Settings › Updates".to_string());
    }
    let mut cmd = tokio::process::Command::new(bin);
    cmd.env("DOCKER_HOST", &docker_host)
        .env("TRIVY_CACHE_DIR", crate::docker::engine::trivy_cache_dir(&paths))
        .env("TRIVY_NO_PROGRESS", "true")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    Ok((cmd, docker_host))
}

fn check_image(image: &str) -> Result<String, String> {
    let i = image.trim();
    if i.is_empty() || i.starts_with('-') || i.contains(char::is_whitespace) {
        return Err(format!("Invalid image '{image}'"));
    }
    Ok(i.to_string())
}

/// Scan a local image for vulnerabilities. The first scan downloads Trivy's
/// database (tens of MB). Progress lines go out on `builder-scan-progress`.
#[tauri::command]
pub async fn builder_scan_image(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    image: String,
    severities: Option<Vec<String>>,
) -> Result<ScanReport, String> {
    scan_core(Some(&app), &state, &image, severities.unwrap_or_default()).await
}

pub(crate) async fn scan_core(
    app: Option<&AppHandle>,
    state: &AppState,
    image: &str,
    severities: Vec<String>,
) -> Result<ScanReport, String> {
    let image = check_image(image)?;
    {
        let mut g = SCANNING.lock().unwrap_or_else(|e| e.into_inner());
        if g.contains_key(&image) {
            return Err(format!("{image} is already being scanned"));
        }
        g.insert(image.clone(), ());
    }
    struct Done(String);
    impl Drop for Done {
        fn drop(&mut self) {
            SCANNING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
        }
    }
    let _done = Done(image.clone());

    let (mut cmd, docker_host) = trivy_cmd(state).await?;
    // Trivy's own 5 min default is too short for the first DB download on a slow link.
    cmd.args(["image", "--timeout", "25m", "--format", "json", "--scanners", "vuln", "--image-src", "docker", "--docker-host"])
        .arg(&docker_host);
    let sev: Vec<String> = severities
        .iter()
        .map(|s| s.trim().to_uppercase())
        .filter(|s| matches!(s.as_str(), "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN"))
        .collect();
    if !sev.is_empty() {
        cmd.arg("--severity").arg(sev.join(","));
    }
    cmd.arg(&image).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("trivy: {e}"))?;
    let stderr = child.stderr.take().expect("stderr piped");
    let app_handle = app.cloned();
    let img = image.clone();
    let err_task = tokio::spawn(async move {
        let mut tail: VecDeque<String> = VecDeque::with_capacity(31);
        let mut lines = tokio::io::BufReader::new(stderr).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            if let Some(a) = &app_handle {
                let _ = a.emit("builder-scan-progress", serde_json::json!({ "image": img, "line": l }));
            }
            tail.push_back(l);
            if tail.len() > 30 {
                tail.pop_front();
            }
        }
        tail
    });
    let mut stdout = child.stdout.take().expect("stdout piped");
    // The JSON report of a big image can reach hundreds of MB; it is held in
    // memory to parse, so it is capped rather than trusted to be small.
    const MAX_REPORT_BYTES: usize = 64 * 1024 * 1024;
    let read = async {
        let mut buf = Vec::new();
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = tokio::io::AsyncReadExt::read(&mut stdout, &mut chunk).await?;
            if n == 0 {
                return Ok(buf);
            }
            if buf.len() + n > MAX_REPORT_BYTES {
                return Err(std::io::Error::other(
                    "The scan report is larger than 64 MiB; scan with a severity filter",
                ));
            }
            buf.extend_from_slice(&chunk[..n]);
        }
    };
    let (out, status) = tokio::time::timeout(Duration::from_secs(1800), async {
        let out: std::io::Result<Vec<u8>> = read.await;
        if out.is_err() {
            // Stop trivy, or it blocks on the full pipe and wait() never ends.
            let _ = child.start_kill();
        }
        (out, child.wait().await)
    })
    .await
    .map_err(|_| "The scan took longer than 30 minutes".to_string())?;
    let tail = err_task.await.unwrap_or_default();
    if let Err(e) = &out {
        return Err(e.to_string());
    }
    let ok = status.as_ref().is_ok_and(|s| s.success());
    if !ok {
        let msg = tail
            .iter()
            .rev()
            .find(|l| l.contains("FATAL") || l.contains("ERROR") || l.contains("error"))
            .cloned()
            .unwrap_or_else(|| tail.back().cloned().unwrap_or_else(|| "Trivy failed".into()));
        return Err(msg);
    }
    let out = out.map_err(|e| e.to_string())?;
    let report = parse_trivy_report(&image, &String::from_utf8_lossy(&out), chrono::Utc::now().timestamp_millis())?;
    let r = report.clone();
    let _ = tokio::task::spawn_blocking(move || {
        let _ = std::fs::create_dir_all(scans_dir());
        if let Ok(b) = serde_json::to_vec(&r) {
            let _ = std::fs::write(scan_file(&r.image), b);
        }
    })
    .await;
    Ok(report)
}

/// The last saved scan of an image, if any.
#[tauri::command]
pub async fn builder_last_scan(image: String) -> Result<Option<ScanReport>, String> {
    let image = check_image(&image)?;
    match tokio::fs::read(scan_file(&image)).await {
        Ok(b) => Ok(serde_json::from_slice(&b).ok()),
        Err(_) => Ok(None),
    }
}

/// Write an SBOM of a local image (`cyclonedx` or `spdx-json`) to `dest`.
#[tauri::command]
pub async fn builder_export_sbom(
    state: State<'_, Arc<AppState>>,
    image: String,
    format: String,
    dest: String,
) -> Result<String, String> {
    sbom_core(&state, &image, &format, &dest).await
}

pub(crate) async fn sbom_core(state: &AppState, image: &str, format: &str, dest: &str) -> Result<String, String> {
    let image = check_image(image)?;
    if !matches!(format, "cyclonedx" | "spdx-json") {
        return Err(format!("Unknown SBOM format '{format}' (cyclonedx or spdx-json)"));
    }
    let dest_path = PathBuf::from(dest.trim());
    if !dest_path.is_absolute() || !dest_path.parent().is_some_and(|p| p.is_dir()) {
        return Err("Pick an absolute path in an existing folder".to_string());
    }
    let (mut cmd, docker_host) = trivy_cmd(state).await?;
    cmd.args(["image", "--timeout", "25m", "--format", format, "--image-src", "docker", "--docker-host"])
        .arg(&docker_host)
        .arg("--output")
        .arg(&dest_path)
        .arg(&image)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    let out = tokio::time::timeout(Duration::from_secs(900), cmd.output())
        .await
        .map_err(|_| "SBOM export timed out".to_string())?
        .map_err(|e| format!("trivy: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("Trivy failed").to_string());
    }
    Ok(dest_path.display().to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn scan_reports_of_similar_image_names_do_not_share_a_file() {
        // Both clean to "a_b_1" but are different images.
        assert_ne!(scan_file("a/b:1"), scan_file("a_b:1"));
        assert_eq!(scan_file("a/b:1"), scan_file("a/b:1"));
        let name = scan_file("registry.io/team/app:v1").file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.ends_with(".json") && !name.contains('/'), "{name}");
    }

    use super::*;

    #[test]
    fn trivy_json_becomes_a_report() {
        let json = r#"{"Metadata":{"OS":{"Family":"alpine","Name":"3.20.3"}},"Results":[
            {"Target":"img (alpine 3.20.3)","Vulnerabilities":[
              {"VulnerabilityID":"CVE-2","PkgName":"libssl3","InstalledVersion":"3.3.2-r0","FixedVersion":"3.3.2-r1","Severity":"HIGH","Title":"t","PrimaryURL":"u"},
              {"VulnerabilityID":"CVE-1","PkgName":"busybox","InstalledVersion":"1.36","Severity":"CRITICAL"},
              {"VulnerabilityID":"CVE-3","PkgName":"zlib","InstalledVersion":"1","Severity":"LOW"}]},
            {"Target":"app/package-lock.json"}]}"#;
        let r = parse_trivy_report("x:1", json, 5).unwrap();
        assert_eq!(r.os.as_deref(), Some("alpine 3.20.3"));
        assert_eq!((r.counts.critical, r.counts.high, r.counts.low), (1, 1, 1));
        assert_eq!(r.fixable, 1);
        assert_eq!(r.vulnerabilities[0].id, "CVE-1");
        assert_eq!(r.vulnerabilities[1].target, "img (alpine 3.20.3)");
        assert!(parse_trivy_report("x", "{}", 0).unwrap().vulnerabilities.is_empty());
    }

    #[test]
    fn binfmt_entries_map_to_platforms() {
        let dir = std::env::temp_dir().join(format!("hsx2dock-binfmt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("register"), "").unwrap();
        std::fs::write(dir.join("qemu-aarch64"), "enabled\ninterpreter /usr/bin/qemu-aarch64-static\n").unwrap();
        std::fs::write(dir.join("qemu-riscv64"), "disabled\ninterpreter /x\n").unwrap();
        std::fs::write(dir.join("DOSWin"), "enabled\ninterpreter /usr/bin/wine\n").unwrap();
        let s = binfmt_status_from(&dir);
        assert_eq!(s.emulators.len(), 3);
        assert!(s.platforms.contains(&"linux/arm64".to_string()));
        assert!(!s.platforms.contains(&"linux/riscv64".to_string()));
        assert_eq!(s.emulators.iter().find(|e| e.name == "DOSWin").and_then(|e| e.platform.clone()), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn names_and_images_are_checked() {
        assert!(valid_name("multi-arch").is_ok());
        assert!(valid_name("-x").is_err());
        assert!(valid_name("a b").is_err());
        assert!(check_image("--help").is_err());
        assert!(check_image(" app:1 ").is_ok());
    }
}
