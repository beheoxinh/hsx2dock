//! Pure helpers for the Builder: Dockerfile stage discovery, tag templates,
//! the `buildx build` argument list, and a tracker that folds BuildKit's
//! `--progress=rawjson` stream into per-step state.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Dockerfile stages
// ---------------------------------------------------------------------------

/// One `FROM` of a Dockerfile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DockerfileStage {
    pub index: u32,
    /// The `AS name`, when the stage has one.
    pub name: Option<String>,
    pub base: String,
    /// 1-based line of the `FROM`.
    pub line: u32,
}

/// Logical lines of a Dockerfile: comments dropped, `\` continuations joined.
/// Each entry carries the 1-based line it started on.
fn logical_lines(text: &str) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut start = 0u32;
    for (i, raw) in text.lines().enumerate() {
        let line_no = i as u32 + 1;
        let trimmed = raw.trim();
        if current.is_empty() && (trimmed.is_empty() || trimmed.starts_with('#')) {
            continue;
        }
        if !current.is_empty() && trimmed.starts_with('#') {
            // Comments inside a continuation are skipped by the parser too.
            continue;
        }
        if current.is_empty() {
            start = line_no;
        }
        if let Some(body) = trimmed.strip_suffix('\\') {
            current.push_str(body.trim_end());
            current.push(' ');
        } else {
            current.push_str(trimmed);
            out.push((start, std::mem::take(&mut current)));
        }
    }
    if !current.trim().is_empty() {
        out.push((start, current.trim().to_string()));
    }
    out
}

/// Every stage of a Dockerfile, in order.
pub fn parse_stages(text: &str) -> Vec<DockerfileStage> {
    let mut stages = Vec::new();
    for (line, l) in logical_lines(text) {
        let mut words = l.split_whitespace();
        let Some(first) = words.next() else { continue };
        if !first.eq_ignore_ascii_case("FROM") {
            continue;
        }
        // Flags such as `--platform=$BUILDPLATFORM` come before the image.
        let rest: Vec<&str> = words.filter(|w| !w.starts_with("--")).collect();
        let Some(base) = rest.first() else { continue };
        let name = match rest.get(1) {
            Some(kw) if kw.eq_ignore_ascii_case("AS") => rest.get(2).map(|n| n.to_lowercase()),
            _ => None,
        };
        stages.push(DockerfileStage {
            index: stages.len() as u32,
            name,
            base: base.to_string(),
            line,
        });
    }
    stages
}

// ---------------------------------------------------------------------------
// Tag templates
// ---------------------------------------------------------------------------

/// Values the tag tokens expand to.
#[derive(Debug, Clone)]
pub struct TagValues {
    pub git_sha: Option<String>,
    pub git_branch: Option<String>,
    pub project: String,
    /// Local time of the build.
    pub now: chrono::DateTime<chrono::Local>,
}

/// Lowercase, keep `[a-z0-9._-]`, squash the rest to `-`.
pub fn sanitize_component(raw: &str) -> String {
    let mut out = String::new();
    for c in raw.chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_matches(|c| c == '-' || c == '.').to_string()
}

/// Expand the `{token}`s of one tag template and validate the result.
pub fn expand_tag(template: &str, v: &TagValues) -> Result<String, String> {
    let tpl = template.trim();
    if tpl.is_empty() {
        return Err("Empty tag".to_string());
    }
    let mut out = String::new();
    let mut rest = tpl;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let close = after
            .find('}')
            .ok_or_else(|| format!("Unclosed '{{' in tag '{tpl}'"))?;
        let token = &after[..close];
        let value = match token {
            "git-sha" => v.git_sha.clone().unwrap_or_else(|| "nogit".to_string()),
            "git-branch" => v
                .git_branch
                .as_deref()
                .map(sanitize_component)
                .filter(|b| !b.is_empty())
                .unwrap_or_else(|| "nogit".to_string()),
            "date" => v.now.format("%Y%m%d").to_string(),
            "time" => v.now.format("%H%M%S").to_string(),
            "datetime" => v.now.format("%Y%m%d-%H%M%S").to_string(),
            "timestamp" => v.now.timestamp().to_string(),
            "project" => {
                let p = sanitize_component(&v.project);
                if p.is_empty() { "project".to_string() } else { p }
            }
            other => return Err(format!("Unknown tag token '{{{other}}}' in '{tpl}'")),
        };
        out.push_str(&value);
        rest = &after[close + 1..];
    }
    out.push_str(rest);
    validate_image_ref(&out)?;
    Ok(out)
}

/// `[host[:port]/]path[:tag]` with Docker's character rules (no digests:
/// a build names tags, not content).
pub fn validate_image_ref(r: &str) -> Result<(), String> {
    let bad = |why: &str| Err(format!("Invalid tag '{r}': {why}"));
    if r.is_empty() || r.len() > 255 {
        return bad("length must be 1–255");
    }
    if r.contains('@') {
        return bad("digests cannot be used as build tags");
    }
    // The tag is whatever follows the last ':' after the last '/'.
    let slash = r.rfind('/').map(|i| i + 1).unwrap_or(0);
    let (name, tag) = match r[slash..].rfind(':') {
        Some(i) => (&r[..slash + i], Some(&r[slash + i + 1..])),
        None => (r, None),
    };
    if let Some(tag) = tag {
        if tag.is_empty() || tag.len() > 128 {
            return bad("the tag part must be 1–128 characters");
        }
        if tag.starts_with(['.', '-']) || !tag.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')) {
            return bad("the tag part allows letters, digits, '_', '.' and '-' and cannot start with '.' or '-'");
        }
    }
    let parts: Vec<&str> = name.split('/').collect();
    for (i, part) in parts.iter().enumerate() {
        if part.is_empty() {
            return bad("empty path component");
        }
        // The first component may be a registry host (has '.' or ':' or is localhost or [ipv6]).
        let is_host = i == 0
            && parts.len() > 1
            && (part.contains('.') || part.contains(':') || *part == "localhost" || part.starts_with('['));
        if is_host {
            if let Some(after_open) = part.strip_prefix('[') {
                let Some((addr, after_close)) = after_open.split_once(']') else {
                    return bad("invalid IPv6 registry host");
                };
                if addr.parse::<std::net::Ipv6Addr>().is_err() {
                    return bad("invalid IPv6 registry host");
                }
                if !after_close.is_empty() {
                    let Some(port) = after_close.strip_prefix(':') else {
                        return bad("invalid registry host port");
                    };
                    if port.is_empty() || port.parse::<u16>().is_err() {
                        return bad("invalid registry host port");
                    }
                }
                continue;
            }
            if !part.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':')) {
                return bad("invalid registry host");
            }
            continue;
        }
        if !part.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-')) {
            return bad("repository names must be lowercase letters, digits, '.', '_' or '-'");
        }
        if !part.starts_with(|c: char| c.is_ascii_alphanumeric()) || !part.ends_with(|c: char| c.is_ascii_alphanumeric()) {
            return bad("path components must start and end with a letter or digit");
        }
    }
    Ok(())
}

/// Validates a `buildx bake` target name: `[A-Za-z0-9][A-Za-z0-9_.-]*`.
pub fn validate_bake_target(t: &str) -> Result<(), String> {
    let bytes = t.as_bytes();
    if bytes.is_empty()
        || !bytes[0].is_ascii_alphanumeric()
        || !bytes.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    {
        return Err(format!(
            "Invalid bake target '{t}': must start with a letter or digit and only use letters, digits, '_', '.' or '-'"
        ));
    }
    Ok(())
}

/// Validates an OCI platform string (`os/arch` or `os/arch/variant`).
pub fn validate_platform(p: &str) -> Result<(), String> {
    let mut parts = p.split('/');
    let Some(os) = parts.next() else {
        return Err(format!("Invalid platform '{p}'"));
    };
    let Some(arch) = parts.next() else {
        return Err(format!("Invalid platform '{p}'"));
    };
    let variant = parts.next();
    if parts.next().is_some()
        || os.is_empty()
        || !os.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        || arch.is_empty()
        || !arch.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
        || variant.is_some_and(|v| {
            v.is_empty() || !v.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
        })
    {
        return Err(format!("Invalid platform '{p}'"));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// buildx command line
// ---------------------------------------------------------------------------

/// Where a build's result goes.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum OutputMode {
    /// `--load` into the engine's image store.
    #[default]
    Load,
    /// `--push` to the registry the tags name.
    Push,
    /// An OCI layout tarball at this path.
    Oci(String),
    /// A `docker load`-able tarball at this path.
    DockerTar(String),
}

impl OutputMode {
    fn args(&self) -> Vec<String> {
        match self {
            Self::Load => vec!["--load".into()],
            Self::Push => vec!["--push".into()],
            Self::Oci(dest) => vec!["--output".into(), format!("type=oci,dest={dest}")],
            Self::DockerTar(dest) => vec!["--output".into(), format!("type=docker,dest={dest}")],
        }
    }
}

/// Everything one `buildx build` needs, already validated and expanded.
#[derive(Debug, Clone, Default)]
pub struct BuildxRequest {
    pub context: String,
    /// Path relative to the context.
    pub dockerfile: String,
    pub tags: Vec<String>,
    pub build_args: Vec<(String, String)>,
    pub target: Option<String>,
    pub platforms: Vec<String>,
    pub no_cache: bool,
    pub pull: bool,
    pub iidfile: String,
    /// `--builder` instance; `None` uses the current one.
    pub builder: Option<String>,
    /// Ready `--secret` specs (`id=x,src=/path` or `id=x,env=VAR`).
    pub secrets: Vec<String>,
    pub ssh: bool,
    pub network: Option<String>,
    pub add_hosts: Vec<String>,
    pub labels: Vec<(String, String)>,
    pub shm_size: Option<String>,
    pub ulimits: Vec<String>,
    pub cache_from: Vec<String>,
    pub cache_to: Vec<String>,
    pub output: OutputMode,
    /// `--metadata-file`, empty for none.
    pub metadata_file: String,
    /// The context is a Git/HTTP URL: `--file` stays relative to it.
    pub remote: bool,
}

/// `--secret` value for a secret read from a file or an environment variable.
pub fn secret_spec(id: &str, source: &str, value: &str) -> String {
    match source {
        "env" => format!("id={id},env={value}"),
        _ => format!("id={id},src={value}"),
    }
}

/// True for contexts BuildKit fetches itself (Git repositories, tarball URLs).
pub fn is_remote_context(ctx: &str) -> bool {
    let c = ctx.trim();
    c.starts_with("https://")
        || c.starts_with("http://")
        || c.starts_with("git://")
        || c.starts_with("git@")
        || c.starts_with("ssh://")
        || c.starts_with("github.com/")
}

fn push_common(a: &mut Vec<String>, r: &BuildxRequest) {
    if let Some(b) = r.builder.as_deref().filter(|b| !b.is_empty()) {
        a.push("--builder".into());
        a.push(b.to_string());
    }
}

/// Arguments after the binary (`buildx build ...`). Values are passed as
/// separate argv entries, never through a shell.
pub fn build_argv(r: &BuildxRequest) -> Vec<String> {
    let mut a: Vec<String> = vec!["build".into(), "--progress=rawjson".into()];
    push_common(&mut a, r);
    a.push("--file".into());
    if r.remote {
        a.push(r.dockerfile.clone());
    } else {
        a.push(std::path::Path::new(&r.context).join(&r.dockerfile).display().to_string());
    }
    for t in &r.tags {
        a.push("--tag".into());
        a.push(t.clone());
    }
    for (k, v) in &r.build_args {
        a.push("--build-arg".into());
        a.push(format!("{k}={v}"));
    }
    if let Some(t) = r.target.as_deref().filter(|t| !t.is_empty()) {
        a.push("--target".into());
        a.push(t.to_string());
    }
    if !r.platforms.is_empty() {
        a.push("--platform".into());
        a.push(r.platforms.join(","));
    }
    for s in &r.secrets {
        a.push("--secret".into());
        a.push(s.clone());
    }
    if r.ssh {
        a.push("--ssh".into());
        a.push("default".into());
    }
    if let Some(n) = r.network.as_deref().filter(|n| !n.is_empty()) {
        a.push("--network".into());
        a.push(n.to_string());
    }
    for h in &r.add_hosts {
        a.push("--add-host".into());
        a.push(h.clone());
    }
    for (k, v) in &r.labels {
        a.push("--label".into());
        a.push(format!("{k}={v}"));
    }
    if let Some(s) = r.shm_size.as_deref().filter(|s| !s.is_empty()) {
        a.push("--shm-size".into());
        a.push(s.to_string());
    }
    for u in &r.ulimits {
        a.push("--ulimit".into());
        a.push(u.clone());
    }
    for c in &r.cache_from {
        a.push("--cache-from".into());
        a.push(c.clone());
    }
    for c in &r.cache_to {
        a.push("--cache-to".into());
        a.push(c.clone());
    }
    if r.no_cache {
        a.push("--no-cache".into());
    }
    if r.pull {
        a.push("--pull".into());
    }
    a.extend(r.output.args());
    if !r.iidfile.is_empty() {
        a.push("--iidfile".into());
        a.push(r.iidfile.clone());
    }
    if !r.metadata_file.is_empty() {
        a.push("--metadata-file".into());
        a.push(r.metadata_file.clone());
    }
    a.push("--".into());
    a.push(r.context.clone());
    a
}

/// The command as a user would type it, build-arg values hidden.
pub fn command_preview(r: &BuildxRequest) -> String {
    let mut p = vec!["docker buildx build".to_string()];
    if let Some(b) = r.builder.as_deref().filter(|b| !b.is_empty()) {
        p.push(format!("--builder {}", quote(b)));
    }
    p.push(format!("-f {}", quote(&r.dockerfile)));
    for t in &r.tags {
        p.push(format!("-t {}", quote(t)));
    }
    for (k, v) in &r.build_args {
        p.push(format!("--build-arg {}", quote(&format!("{k}={}", if v.is_empty() { "" } else { "***" }))));
    }
    if let Some(t) = r.target.as_deref().filter(|t| !t.is_empty()) {
        p.push(format!("--target {}", quote(t)));
    }
    if !r.platforms.is_empty() {
        p.push(format!("--platform {}", r.platforms.join(",")));
    }
    for s in &r.secrets {
        p.push(format!("--secret {}", quote(s)));
    }
    if r.ssh {
        p.push("--ssh default".into());
    }
    if let Some(n) = r.network.as_deref().filter(|n| !n.is_empty()) {
        p.push(format!("--network {}", quote(n)));
    }
    for h in &r.add_hosts {
        p.push(format!("--add-host {}", quote(h)));
    }
    for (k, v) in &r.labels {
        p.push(format!("--label {}", quote(&format!("{k}={v}"))));
    }
    if let Some(s) = r.shm_size.as_deref().filter(|s| !s.is_empty()) {
        p.push(format!("--shm-size {}", quote(s)));
    }
    for u in &r.ulimits {
        p.push(format!("--ulimit {}", quote(u)));
    }
    for c in &r.cache_from {
        p.push(format!("--cache-from {}", quote(c)));
    }
    for c in &r.cache_to {
        p.push(format!("--cache-to {}", quote(c)));
    }
    if r.no_cache {
        p.push("--no-cache".into());
    }
    if r.pull {
        p.push("--pull".into());
    }
    p.extend(r.output.args().into_iter().map(|a| quote(&a)));
    p.push(quote(&r.context));
    p.join(" ")
}

/// One `buildx bake` invocation (run with the bake file's directory as cwd).
#[derive(Debug, Clone, Default)]
pub struct BakeRequest {
    pub files: Vec<String>,
    pub targets: Vec<String>,
    pub builder: Option<String>,
    pub no_cache: bool,
    pub pull: bool,
    /// Only `Load` and `Push` apply to bake.
    pub output: OutputMode,
    pub metadata_file: String,
    /// `--set` overrides such as `*.platform=linux/arm64`.
    pub set: Vec<String>,
}

pub fn bake_argv(r: &BakeRequest) -> Vec<String> {
    let mut a: Vec<String> = vec!["bake".into(), "--progress=rawjson".into()];
    if let Some(b) = r.builder.as_deref().filter(|b| !b.is_empty()) {
        a.push("--builder".into());
        a.push(b.to_string());
    }
    for f in &r.files {
        a.push("--file".into());
        a.push(f.clone());
    }
    for s in &r.set {
        a.push("--set".into());
        a.push(s.clone());
    }
    if r.no_cache {
        a.push("--no-cache".into());
    }
    if r.pull {
        a.push("--pull".into());
    }
    match r.output {
        OutputMode::Push => a.push("--push".into()),
        _ => a.push("--load".into()),
    }
    if !r.metadata_file.is_empty() {
        a.push("--metadata-file".into());
        a.push(r.metadata_file.clone());
    }
    if !r.targets.is_empty() {
        a.push("--".into());
        a.extend(r.targets.iter().cloned());
    }
    a
}

pub fn bake_preview(r: &BakeRequest) -> String {
    let mut a = bake_argv(r);
    // Drop the machine-only flags.
    if let Some(i) = a.iter().position(|x| x == "--metadata-file") {
        a.drain(i..i + 2);
    }
    a.retain(|x| x != "--progress=rawjson");
    let mut p = vec!["docker buildx".to_string()];
    p.extend(a.iter().map(|x| quote(x)));
    p.join(" ")
}

/// Image config digest from a `--metadata-file` (build: top level; bake: one
/// object per target, the first with a digest wins).
pub fn image_id_from_metadata(json: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let pick = |o: &serde_json::Value| {
        o.get("containerimage.config.digest").and_then(|d| d.as_str()).map(str::to_string)
    };
    pick(&v).or_else(|| v.as_object()?.values().find_map(pick))
}

/// Parsed `buildx bake --print` output.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct BakeTarget {
    pub name: String,
    pub context: String,
    pub dockerfile: String,
    pub tags: Vec<String>,
    pub platforms: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct BakePlan {
    /// Targets of the `default` group (what a bare `bake` builds).
    pub default_targets: Vec<String>,
    pub groups: Vec<String>,
    pub targets: Vec<BakeTarget>,
}

pub fn parse_bake_print(json: &str) -> Result<BakePlan, String> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(|e| format!("bake --print: {e}"))?;
    let strs = |x: Option<&serde_json::Value>| -> Vec<String> {
        x.and_then(|a| a.as_array())
            .map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_string)).collect())
            .unwrap_or_default()
    };
    let mut plan = BakePlan::default();
    if let Some(groups) = v.get("group").and_then(|g| g.as_object()) {
        plan.groups = groups.keys().cloned().collect();
        plan.default_targets = strs(groups.get("default").and_then(|d| d.get("targets")));
    }
    if let Some(targets) = v.get("target").and_then(|t| t.as_object()) {
        for (name, t) in targets {
            plan.targets.push(BakeTarget {
                name: name.clone(),
                context: t.get("context").and_then(|c| c.as_str()).unwrap_or(".").to_string(),
                dockerfile: t.get("dockerfile").and_then(|c| c.as_str()).unwrap_or("Dockerfile").to_string(),
                tags: strs(t.get("tags")),
                platforms: strs(t.get("platforms")),
            });
        }
    }
    plan.targets.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(plan)
}

// ---------------------------------------------------------------------------
// buildx ls / du
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct BuilderNode {
    pub name: String,
    pub endpoint: String,
    pub status: String,
    pub version: String,
    pub platforms: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct BuilderInstance {
    pub name: String,
    pub driver: String,
    pub current: bool,
    pub last_activity: Option<String>,
    pub nodes: Vec<BuilderNode>,
}

/// `buildx ls --format json` prints one JSON object per line.
pub fn parse_builder_ls(text: &str) -> Vec<BuilderInstance> {
    let s = |v: &serde_json::Value, k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or_default().to_string();
    text.lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l.trim()).ok())
        .map(|v| BuilderInstance {
            name: s(&v, "Name"),
            driver: s(&v, "Driver"),
            current: v.get("Current").and_then(|c| c.as_bool()).unwrap_or(false),
            last_activity: Some(s(&v, "LastActivity")).filter(|a| !a.is_empty() && !a.starts_with("0001-")),
            nodes: v
                .get("Nodes")
                .and_then(|n| n.as_array())
                .map(|nodes| {
                    nodes
                        .iter()
                        .map(|n| BuilderNode {
                            name: s(n, "Name"),
                            endpoint: s(n, "Endpoint"),
                            status: s(n, "Status"),
                            version: s(n, "Version"),
                            platforms: n
                                .get("Platforms")
                                .and_then(|p| p.as_array())
                                .map(|p| p.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
                                .unwrap_or_default(),
                        })
                        .collect()
                })
                .unwrap_or_default(),
        })
        .collect()
}

/// `41B`, `1.5kB`, `12.3MB`, `1.2GiB` → bytes (go-units output, decimal or binary).
pub fn parse_human_size(s: &str) -> u64 {
    let s = s.trim();
    let split = s.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(s.len());
    let num: f64 = s[..split].parse().unwrap_or(0.0);
    let mult: f64 = match s[split..].trim().to_ascii_lowercase().as_str() {
        "" | "b" => 1.0,
        "kb" | "k" => 1e3,
        "mb" | "m" => 1e6,
        "gb" | "g" => 1e9,
        "tb" | "t" => 1e12,
        "kib" => 1024.0,
        "mib" => 1024.0 * 1024.0,
        "gib" => 1024.0 * 1024.0 * 1024.0,
        "tib" => 1024.0f64.powi(4),
        _ => 1.0,
    };
    (num * mult).round() as u64
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct CacheRecord {
    pub id: String,
    pub kind: String,
    pub description: String,
    pub size: u64,
    pub reclaimable: bool,
    pub shared: bool,
    pub in_use: bool,
    pub usage_count: u64,
    pub created_at: String,
    pub last_used: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct CacheUsage {
    pub total: u64,
    pub reclaimable: u64,
    pub shared: u64,
    pub records: Vec<CacheRecord>,
    /// Bytes per record type (`regular`, `source.local`, `exec.cachemount`…).
    pub by_type: Vec<(String, u64)>,
}

pub fn parse_du(text: &str) -> CacheUsage {
    let mut u = CacheUsage::default();
    let mut by: HashMap<String, u64> = HashMap::new();
    for l in text.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(l.trim()) else { continue };
        let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or_default().to_string();
        let b = |k: &str| v.get(k).and_then(|x| x.as_bool()).unwrap_or(false);
        let rec = CacheRecord {
            id: s("ID"),
            kind: s("Type"),
            description: s("Description"),
            size: parse_human_size(&s("Size")),
            reclaimable: b("Reclaimable"),
            shared: b("Shared"),
            in_use: b("InUse"),
            usage_count: v.get("UsageCount").and_then(|x| x.as_u64()).unwrap_or(0),
            created_at: s("CreatedAt"),
            last_used: s("LastUsedAt"),
        };
        u.total += rec.size;
        if rec.reclaimable {
            u.reclaimable += rec.size;
        }
        if rec.shared {
            u.shared += rec.size;
        }
        *by.entry(rec.kind.clone()).or_default() += rec.size;
        u.records.push(rec);
    }
    u.records.sort_by_key(|r| std::cmp::Reverse(r.size));
    let mut by: Vec<(String, u64)> = by.into_iter().collect();
    by.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    u.by_type = by;
    u
}

/// `Total:\t1.23GB` from `buildx prune` output.
pub fn parse_prune_total(text: &str) -> u64 {
    text.lines()
        .rev()
        .find_map(|l| l.trim().strip_prefix("Total:"))
        .map(parse_human_size)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Compose: point a service at a built image
// ---------------------------------------------------------------------------

/// Strips any unquoted YAML `# ...` comment from a slice.
fn strip_yaml_comment(s: &str) -> &str {
    let bytes = s.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            }
        } else if in_double {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_double = false;
            }
        } else {
            match b {
                b'\'' => in_single = true,
                b'"' => in_double = true,
                b'#' if i == 0 || bytes[i - 1].is_ascii_whitespace() => return &s[..i],
                _ => {}
            }
        }
        i += 1;
    }
    s
}

/// Net `{`/`[` minus `}`/`]` outside quotes and comments.
fn yaml_flow_delta(s: &str) -> i32 {
    let clean = strip_yaml_comment(s);
    let bytes = clean.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut delta = 0i32;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            }
        } else if in_double {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_double = false;
            }
        } else {
            match b {
                b'\'' => in_single = true,
                b'"' => in_double = true,
                b'{' | b'[' => delta += 1,
                b'}' | b']' => delta -= 1,
                _ => {}
            }
        }
        i += 1;
    }
    delta
}

/// Splits a YAML block mapping line into `(unquoted_key, rest_after_colon)`.
fn yaml_key_and_rest(line: &str) -> Option<(String, &str)> {
    let t = line.trim_start();
    if t.starts_with('-') || t.starts_with('#') {
        return None;
    }
    let bytes = t.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            }
        } else if in_double {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_double = false;
            }
        } else {
            match b {
                b'\'' => in_single = true,
                b'"' => in_double = true,
                b'#' if i == 0 || bytes[i - 1].is_ascii_whitespace() => return None,
                b':' if i + 1 == bytes.len() || bytes[i + 1].is_ascii_whitespace() => {
                    let raw_key = t[..i].trim();
                    let key = if raw_key.len() >= 2
                        && ((raw_key.starts_with('"') && raw_key.ends_with('"'))
                            || (raw_key.starts_with('\'') && raw_key.ends_with('\'')))
                    {
                        raw_key[1..raw_key.len() - 1].to_string()
                    } else {
                        raw_key.to_string()
                    };
                    return Some((key, &t[i + 1..]));
                }
                _ => {}
            }
        }
        i += 1;
    }
    None
}

fn yaml_starts_block_scalar(rest_after_colon: &str) -> bool {
    let v = strip_yaml_comment(rest_after_colon).trim();
    v.starts_with('|') || v.starts_with('>')
}

/// Updates or inserts `image: <image>` inside a single-line flow mapping `{ ... }`.
fn set_image_in_flow_line(line: &str, image: &str) -> Option<String> {
    let clean = strip_yaml_comment(line);
    let comment = &line[clean.len()..];
    let open = clean.find('{')?;
    let close = clean.rfind('}')?;
    if close <= open {
        return None;
    }
    let inner = &clean[open + 1..close];
    let bytes = inner.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut depth = 0usize;
    let mut seg_start = 0usize;
    let mut segments: Vec<(usize, usize)> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            }
        } else if in_double {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_double = false;
            }
        } else {
            match b {
                b'\'' => in_single = true,
                b'"' => in_double = true,
                b'{' | b'[' => depth += 1,
                b'}' | b']' => depth = depth.saturating_sub(1),
                b',' if depth == 0 => {
                    segments.push((seg_start, i));
                    seg_start = i + 1;
                }
                _ => {}
            }
        }
        i += 1;
    }
    segments.push((seg_start, bytes.len()));

    for (s, e) in &segments {
        let seg = &inner[*s..*e];
        if let Some((k, _)) = yaml_key_and_rest(seg) {
            if k == "image" {
                let lead_ws = seg.len() - seg.trim_start().len();
                let new_inner = format!(
                    "{}{}image: {image}{}",
                    &inner[..*s],
                    &seg[..lead_ws],
                    &inner[*e..]
                );
                return Some(format!("{}{{{new_inner}}}{}{comment}", &clean[..open], &clean[close + 1..]));
            }
        }
    }

    let trimmed = inner.trim();
    let new_inner = if trimmed.is_empty() {
        format!(" image: {image} ")
    } else {
        format!(" image: {image}, {} ", trimmed)
    };
    Some(format!("{}{{{new_inner}}}{}{comment}", &clean[..open], &clean[close + 1..]))
}

/// Set `services.<service>.image` in compose YAML by editing text, so
/// comments and layout survive. Adds an `image:` key when the service has
/// none.
pub fn set_service_image(text: &str, service: &str, image: &str) -> Result<String, String> {
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut lines: Vec<String> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l).to_string())
        .collect();
    let indent = |l: &str| l.len() - l.trim_start().len();
    let is_content = |l: &str| !l.trim().is_empty() && !l.trim_start().starts_with('#');

    let mut block_indent: Option<usize> = None;
    let mut flow_depth: i32 = 0;
    let mut services: Option<usize> = None;

    for (i, l) in lines.iter().enumerate() {
        if let Some(bi) = block_indent {
            if l.trim().is_empty() || indent(l) > bi {
                continue;
            }
            block_indent = None;
        }
        if flow_depth > 0 {
            flow_depth = (flow_depth + yaml_flow_delta(l)).max(0);
            continue;
        }
        if !is_content(l) {
            continue;
        }
        let ind = indent(l);
        if let Some((k, rest)) = yaml_key_and_rest(l) {
            if ind == 0 && k == "services" {
                let r = strip_yaml_comment(rest).trim();
                if r.starts_with('{') {
                    return Err("Flow-style 'services: { ... }' mapping cannot be edited in place".to_string());
                }
                services = Some(i);
                break;
            }
            if yaml_starts_block_scalar(rest) {
                block_indent = Some(ind);
            } else {
                let d = yaml_flow_delta(rest);
                if d > 0 {
                    flow_depth = d;
                }
            }
        }
    }
    let services = services.ok_or("The compose file has no top-level 'services:'")?;

    // Find the service key: the first indent level under `services:`.
    let mut svc_indent = None;
    let mut svc_line = None;
    block_indent = None;
    flow_depth = 0;
    for (i, l) in lines.iter().enumerate().skip(services + 1) {
        if let Some(bi) = block_indent {
            if l.trim().is_empty() || indent(l) > bi {
                continue;
            }
            block_indent = None;
        }
        if flow_depth > 0 {
            flow_depth = (flow_depth + yaml_flow_delta(l)).max(0);
            continue;
        }
        if !is_content(l) {
            continue;
        }
        let ind = indent(l);
        if ind == 0 {
            break;
        }
        let level = *svc_indent.get_or_insert(ind);
        if let Some((k, rest)) = yaml_key_and_rest(l) {
            if ind == level && k == service {
                svc_line = Some(i);
                break;
            }
            if yaml_starts_block_scalar(rest) {
                block_indent = Some(ind);
            } else {
                let d = yaml_flow_delta(rest);
                if d > 0 {
                    flow_depth = d;
                }
            }
        }
    }
    let svc_line = svc_line.ok_or_else(|| format!("Service '{service}' not found in the compose file"))?;

    if let Some((_, rest)) = yaml_key_and_rest(&lines[svc_line]) {
        let r = strip_yaml_comment(rest).trim();
        if r.starts_with('{') {
            if yaml_flow_delta(r) != 0 {
                return Err(format!("Service '{service}' uses a multi-line flow mapping that cannot be edited in place"));
            }
            lines[svc_line] = set_image_in_flow_line(&lines[svc_line], image)
                .ok_or_else(|| format!("Could not edit flow mapping for service '{service}'"))?;
            return Ok(lines.join(eol));
        }
    }

    let svc_ind = indent(&lines[svc_line]);
    let mut body_indent = None;
    block_indent = None;
    flow_depth = 0;
    for i in (svc_line + 1)..lines.len() {
        let l = &lines[i];
        if let Some(bi) = block_indent {
            if l.trim().is_empty() || indent(l) > bi {
                continue;
            }
            block_indent = None;
        }
        if flow_depth > 0 {
            flow_depth = (flow_depth + yaml_flow_delta(l)).max(0);
            continue;
        }
        if !is_content(l) {
            continue;
        }
        let ind = indent(l);
        if ind <= svc_ind {
            break;
        }
        let level = *body_indent.get_or_insert(ind);
        if let Some((k, rest)) = yaml_key_and_rest(l) {
            if ind == level && k == "image" {
                lines[i] = format!("{}image: {image}", " ".repeat(ind));
                return Ok(lines.join(eol));
            }
            if yaml_starts_block_scalar(rest) {
                block_indent = Some(ind);
            } else {
                let d = yaml_flow_delta(rest);
                if d > 0 {
                    flow_depth = d;
                }
            }
        }
    }
    let ind = body_indent.unwrap_or(svc_ind + 2);
    lines.insert(svc_line + 1, format!("{}image: {image}", " ".repeat(ind)));
    Ok(lines.join(eol))
}

fn quote(s: &str) -> String {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_./:=@,+".contains(c)) {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

// ---------------------------------------------------------------------------
// rawjson progress
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize, Default)]
struct SolveStatus {
    #[serde(default)]
    vertexes: Vec<Vertex>,
    #[serde(default)]
    statuses: Vec<VertexStatus>,
    #[serde(default)]
    logs: Vec<VertexLog>,
    #[serde(default)]
    warnings: Vec<VertexWarning>,
}

#[derive(Debug, Deserialize)]
struct Vertex {
    digest: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    started: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default)]
    completed: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default)]
    cached: bool,
    #[serde(default)]
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct VertexStatus {
    vertex: String,
    #[serde(default)]
    current: Option<i64>,
    #[serde(default)]
    total: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct VertexLog {
    vertex: String,
    /// base64.
    #[serde(default)]
    data: String,
}

#[derive(Debug, Deserialize)]
struct VertexWarning {
    #[serde(default)]
    vertex: String,
    /// base64.
    #[serde(default)]
    short: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StepStatus {
    Waiting,
    Running,
    Done,
    Cached,
    Error,
}

/// One build step as the UI shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BuildStepState {
    pub id: String,
    pub index: u32,
    pub name: String,
    pub stage: Option<String>,
    pub internal: bool,
    pub status: StepStatus,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub error: Option<String>,
    pub current: Option<u64>,
    pub total: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BuildLogLine {
    pub step: Option<String>,
    pub text: String,
}

/// `[base 2/3] RUN ...` → (Some("base"), false); `[internal] load ...` →
/// (None, true); `[target internal] ...` / `[auth] ...` → (None, true);
/// `[linux/amd64 stage 2/3] RUN ...` → (Some("linux/amd64 stage"), false);
/// `[2/2] RUN ...` → (None, false); `exporting to image` → (None, true).
pub fn classify_step(name: &str) -> (Option<String>, bool) {
    let Some(rest) = name.strip_prefix('[') else {
        return (None, true);
    };
    let Some(close) = rest.find(']') else {
        return (None, true);
    };
    let inside = rest[..close].trim();
    let words: Vec<&str> = inside.split_whitespace().collect();
    if words.is_empty() || matches!(words.last().copied(), Some("internal" | "auth")) {
        return (None, true);
    }
    if words.len() == 1 {
        return (None, false);
    }
    (Some(words[..words.len() - 1].join(" ")), false)
}

/// Folds rawjson lines into step state. `take_changes` drains what changed
/// since the last call, which is what the progress event carries.
///
/// Every buffer is bounded: a chatty or misbehaving build (a progress bar that
/// never prints a newline, a script that logs without end while the consumer
/// is slow) must cost a capped amount of memory, not the whole machine's.
#[derive(Debug, Default)]
pub struct StepTracker {
    steps: HashMap<String, BuildStepState>,
    order: Vec<String>,
    dirty: Vec<String>,
    new_logs: Vec<BuildLogLine>,
    /// Lines refused because `new_logs` was full since the last drain.
    dropped_logs: u64,
    /// Partial log text per vertex (logs arrive in arbitrary chunks).
    partial: HashMap<String, String>,
    pub warnings: Vec<String>,
}

/// Log lines held between two `take_changes` calls.
const MAX_PENDING_LOGS: usize = 20_000;
/// One log line is cut here, and a newline-less tail is flushed at this size.
const MAX_LOG_LINE: usize = 16 * 1024;
/// Warnings kept for the run summary.
const MAX_WARNINGS: usize = 200;

/// `text` cut to `max` bytes on a char boundary, with a marker when it was.
fn clip_line(mut text: String, max: usize) -> String {
    if text.len() <= max {
        return text;
    }
    let mut cut = max;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    text.truncate(cut);
    text.push_str(" …[line truncated]");
    text
}

fn ms(t: Option<chrono::DateTime<chrono::Utc>>) -> Option<i64> {
    t.map(|t| t.timestamp_millis())
}

fn decode_b64(s: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default()
}

impl StepTracker {
    /// Apply one stderr line. Non-JSON lines (buildx's own error summary)
    /// become step-less log lines.
    pub fn feed_line(&mut self, line: &str) {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            return;
        }
        if !line.starts_with('{') {
            self.push_log(None, line.to_string());
            return;
        }
        let Ok(status) = serde_json::from_str::<SolveStatus>(line) else {
            self.push_log(None, line.to_string());
            return;
        };
        for v in status.vertexes {
            self.apply_vertex(v);
        }
        for s in status.statuses {
            if let Some(step) = self.steps.get_mut(&s.vertex) {
                step.current = s.current.map(|c| c.max(0) as u64);
                step.total = s.total.filter(|t| *t > 0).map(|t| t as u64);
                Self::mark(&mut self.dirty, &s.vertex);
            }
        }
        for l in status.logs {
            let text = decode_b64(&l.data);
            let buf = self.partial.entry(l.vertex.clone()).or_default();
            buf.push_str(&text);
            let mut pieces = Vec::new();
            while let Some(nl) = buf.find('\n') {
                let piece: String = buf.drain(..=nl).collect();
                pieces.push(piece.trim_end_matches(['\n', '\r']).to_string());
            }
            // A tail that never sees a newline would otherwise grow for the
            // life of the build: emit it as a line once it is long enough.
            if buf.len() > MAX_LOG_LINE {
                pieces.push(std::mem::take(buf));
            }
            for piece in pieces {
                self.push_log(Some(l.vertex.clone()), piece);
            }
        }
        for w in status.warnings {
            let text = decode_b64(&w.short);
            if !text.is_empty() {
                if self.warnings.len() < MAX_WARNINGS {
                    self.warnings.push(clip_line(text.clone(), MAX_LOG_LINE));
                }
                let step = (!w.vertex.is_empty()).then_some(w.vertex);
                self.push_log(step, format!("WARNING: {text}"));
            }
        }
    }

    /// Queue one log line for the next drain, within the caps.
    fn push_log(&mut self, step: Option<String>, text: String) {
        if self.new_logs.len() >= MAX_PENDING_LOGS {
            self.dropped_logs += 1;
            return;
        }
        self.new_logs.push(BuildLogLine { step, text: clip_line(text, MAX_LOG_LINE) });
    }

    fn mark(dirty: &mut Vec<String>, id: &str) {
        if !dirty.iter().any(|d| d == id) {
            dirty.push(id.to_string());
        }
    }

    fn apply_vertex(&mut self, v: Vertex) {
        let id = v.digest.clone();
        if !self.steps.contains_key(&id) {
            let (stage, internal) = classify_step(&v.name);
            self.order.push(id.clone());
            self.steps.insert(
                id.clone(),
                BuildStepState {
                    id: id.clone(),
                    index: self.order.len() as u32 - 1,
                    name: v.name.clone(),
                    stage,
                    internal,
                    status: StepStatus::Waiting,
                    started_at: None,
                    completed_at: None,
                    error: None,
                    current: None,
                    total: None,
                },
            );
        }
        let step = self.steps.get_mut(&id).expect("inserted above");
        if !v.name.is_empty() {
            if step.name.is_empty() {
                let (stage, internal) = classify_step(&v.name);
                step.stage = stage;
                step.internal = internal;
            }
            step.name = v.name;
        }
        // A restarted vertex reports a new `started` without `completed`.
        if v.started.is_some() {
            step.started_at = step.started_at.or(ms(v.started));
        }
        step.completed_at = ms(v.completed);
        step.status = if v.error.as_deref().is_some_and(|e| !e.is_empty()) {
            step.error = v.error;
            StepStatus::Error
        } else if v.cached {
            StepStatus::Cached
        } else if v.completed.is_some() {
            StepStatus::Done
        } else if v.started.is_some() {
            StepStatus::Running
        } else {
            StepStatus::Waiting
        };
        Self::mark(&mut self.dirty, &id);
    }

    /// Steps and log lines that changed since the previous call.
    pub fn take_changes(&mut self) -> (Vec<BuildStepState>, Vec<BuildLogLine>) {
        let steps = std::mem::take(&mut self.dirty)
            .into_iter()
            .filter_map(|id| self.steps.get(&id).cloned())
            .collect();
        let mut logs = std::mem::take(&mut self.new_logs);
        if self.dropped_logs > 0 {
            logs.push(BuildLogLine {
                step: None,
                text: format!("[{} log lines were dropped: output outpaced the viewer]", self.dropped_logs),
            });
            self.dropped_logs = 0;
        }
        (steps, logs)
    }

    /// Flush partial (newline-less) log tails at the end of a build.
    pub fn flush_partial(&mut self) {
        for (vertex, buf) in std::mem::take(&mut self.partial) {
            let t = buf.trim_end();
            if !t.is_empty() {
                self.push_log(Some(vertex), t.to_string());
            }
        }
    }

    /// All steps in first-seen order.
    pub fn steps(&self) -> Vec<BuildStepState> {
        self.order.iter().filter_map(|id| self.steps.get(id).cloned()).collect()
    }

    /// (total non-internal steps, cached among them).
    pub fn counts(&self) -> (u32, u32) {
        let real: Vec<&BuildStepState> = self.steps.values().filter(|s| !s.internal).collect();
        let cached = real.iter().filter(|s| s.status == StepStatus::Cached).count();
        (real.len() as u32, cached as u32)
    }

    /// The first failing step's error, for the run summary.
    pub fn first_error(&self) -> Option<String> {
        self.order
            .iter()
            .filter_map(|id| self.steps.get(id))
            .find(|s| s.status == StepStatus::Error)
            .map(|s| format!("{}: {}", s.name, s.error.clone().unwrap_or_default()))
    }
}

/// Classic (`/build` API) output folded into the same step shape: each
/// `Step N/M : INSTR` line opens a step; other lines are its logs.
#[derive(Debug, Default)]
pub struct ClassicTracker {
    inner: StepTracker,
    current: Option<String>,
}

impl ClassicTracker {
    pub fn feed(&mut self, text: &str, now_ms: i64) {
        for raw in text.split('\n') {
            let line = raw.trim_end_matches('\r');
            if line.trim().is_empty() {
                continue;
            }
            if let Some(rest) = line.strip_prefix("Step ") {
                if let Some((count, instr)) = rest.split_once(" : ") {
                    self.finish_current(now_ms);
                    let id = format!("step-{}", self.inner.order.len() + 1);
                    let name = format!("[{count}] {instr}");
                    self.inner.order.push(id.clone());
                    self.inner.steps.insert(
                        id.clone(),
                        BuildStepState {
                            id: id.clone(),
                            index: self.inner.order.len() as u32 - 1,
                            name,
                            stage: None,
                            internal: false,
                            status: StepStatus::Running,
                            started_at: Some(now_ms),
                            completed_at: None,
                            error: None,
                            current: None,
                            total: None,
                        },
                    );
                    StepTracker::mark(&mut self.inner.dirty, &id);
                    self.current = Some(id);
                    continue;
                }
            }
            if line.trim() == "---> Using cache" {
                if let Some(id) = &self.current {
                    if let Some(s) = self.inner.steps.get_mut(id) {
                        s.status = StepStatus::Cached;
                        StepTracker::mark(&mut self.inner.dirty, id);
                    }
                }
            }
            self.inner.push_log(self.current.clone(), line.to_string());
        }
    }

    fn finish_current(&mut self, now_ms: i64) {
        if let Some(id) = self.current.take() {
            if let Some(s) = self.inner.steps.get_mut(&id) {
                if s.status == StepStatus::Running {
                    s.status = StepStatus::Done;
                }
                s.completed_at = Some(now_ms);
                StepTracker::mark(&mut self.inner.dirty, &id);
            }
        }
    }

    /// Close the open step as done or failed.
    pub fn finish(&mut self, now_ms: i64, error: Option<&str>) {
        if let (Some(id), Some(e)) = (&self.current, error) {
            if let Some(s) = self.inner.steps.get_mut(id) {
                s.status = StepStatus::Error;
                s.error = Some(e.to_string());
            }
        }
        self.finish_current(now_ms);
    }

    pub fn tracker(&mut self) -> &mut StepTracker {
        &mut self.inner
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stages_with_names_flags_continuations_and_comments() {
        let df = "# syntax=docker/dockerfile:1\n\
                  ARG BASE=alpine\n\
                  FROM --platform=$BUILDPLATFORM golang:1.22 AS Build\n\
                  RUN go build \\\n  ./...\n\
                  from alpine:3.20\n\
                  FROM build as test\n";
        let s = parse_stages(df);
        assert_eq!(s.len(), 3);
        assert_eq!(s[0].name.as_deref(), Some("build"));
        assert_eq!(s[0].base, "golang:1.22");
        assert_eq!(s[0].line, 3);
        assert_eq!(s[1].name, None);
        assert_eq!(s[1].base, "alpine:3.20");
        assert_eq!(s[2].name.as_deref(), Some("test"));
        assert_eq!(s[2].index, 2);
    }

    fn values() -> TagValues {
        use chrono::TimeZone;
        TagValues {
            git_sha: Some("abc1234".into()),
            git_branch: Some("Feature/Login UI".into()),
            project: "My App".into(),
            now: chrono::Local.with_ymd_and_hms(2026, 11, 26, 9, 5, 7).unwrap(),
        }
    }

    #[test]
    fn tag_tokens_expand() {
        let v = values();
        assert_eq!(expand_tag("myapp:{git-sha}", &v).unwrap(), "myapp:abc1234");
        assert_eq!(expand_tag("myapp:{git-branch}", &v).unwrap(), "myapp:feature-login-ui");
        assert_eq!(expand_tag("{project}:{date}", &v).unwrap(), "my-app:20261126");
        assert_eq!(expand_tag("x:{datetime}", &v).unwrap(), "x:20261126-090507");
        assert_eq!(expand_tag("x:{time}", &v).unwrap(), "x:090507");
        assert_eq!(expand_tag("localhost:5000/team/x:latest", &v).unwrap(), "localhost:5000/team/x:latest");
        let nogit = TagValues { git_sha: None, ..values() };
        assert_eq!(expand_tag("x:{git-sha}", &nogit).unwrap(), "x:nogit");
    }

    #[test]
    fn bad_tags_are_rejected() {
        let v = values();
        assert!(expand_tag("x:{nope}", &v).is_err());
        assert!(expand_tag("x:{git-sha", &v).is_err());
        assert!(expand_tag("MyApp:latest", &v).is_err());
        assert!(expand_tag("x:-bad", &v).is_err());
        assert!(expand_tag("x@sha256:abc", &v).is_err());
        assert!(expand_tag("", &v).is_err());
        assert!(validate_image_ref("ghcr.io/Org/x:1").is_err());
        assert!(validate_image_ref("ghcr.io/org/x:1.0").is_ok());
    }

    #[test]
    fn argv_keeps_values_separate_and_preview_masks_args() {
        let r = BuildxRequest {
            context: "/src/app".into(),
            dockerfile: "docker/Dockerfile".into(),
            tags: vec!["a:1".into(), "a:latest".into()],
            build_args: vec![("TOKEN".into(), "s3cret value".into())],
            target: Some("final".into()),
            platforms: vec![],
            no_cache: true,
            pull: false,
            iidfile: "/tmp/iid".into(),
            ..Default::default()
        };
        let a = build_argv(&r);
        assert_eq!(a[0], "build");
        assert!(a.windows(2).any(|w| w[0] == "--build-arg" && w[1] == "TOKEN=s3cret value"));
        assert!(a.windows(2).any(|w| w[0] == "--file" && w[1] == "/src/app/docker/Dockerfile"));
        assert_eq!(a.last().unwrap(), "/src/app");
        assert!(a.contains(&"--no-cache".to_string()));
        let p = command_preview(&r);
        assert!(!p.contains("s3cret"));
        assert!(p.contains("TOKEN=***"));
    }

    #[test]
    fn step_names_are_classified() {
        assert_eq!(classify_step("[base 2/3] RUN x"), (Some("base".into()), false));
        assert_eq!(classify_step("[2/2] RUN x"), (None, false));
        assert_eq!(classify_step("[internal] load .dockerignore"), (None, true));
        assert_eq!(classify_step("exporting to image"), (None, true));
    }

    #[test]
    fn tracker_folds_rawjson() {
        let mut t = StepTracker::default();
        t.feed_line(r#"{"vertexes":[{"digest":"d1","name":"[base 1/2] FROM alpine"}]}"#);
        t.feed_line(r#"{"vertexes":[{"digest":"d1","name":"[base 1/2] FROM alpine","started":"2026-11-26T04:34:26.195Z","completed":"2026-11-26T04:34:27.195Z","cached":true}]}"#);
        t.feed_line(r#"{"vertexes":[{"digest":"d2","name":"[base 2/2] RUN echo hi","started":"2026-11-26T04:34:28Z"}]}"#);
        // "hel" + "lo\nwor" + "ld\n" split across chunks.
        t.feed_line(r#"{"logs":[{"vertex":"d2","stream":1,"data":"aGVs"}]}"#);
        t.feed_line(r#"{"logs":[{"vertex":"d2","stream":1,"data":"bG8Kd29y"}]}"#);
        t.feed_line(r#"{"logs":[{"vertex":"d2","stream":1,"data":"bGQK"}]}"#);
        t.feed_line(r#"{"statuses":[{"id":"x","vertex":"d2","current":5,"total":10}]}"#);
        t.feed_line(r#"{"vertexes":[{"digest":"d2","name":"[base 2/2] RUN echo hi","started":"2026-11-26T04:34:28Z","completed":"2026-11-26T04:34:29Z","error":"exit code: 3"}]}"#);
        t.feed_line("ERROR: failed to build");
        let (steps, logs) = t.take_changes();
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].status, StepStatus::Cached);
        assert_eq!(steps[1].status, StepStatus::Error);
        assert_eq!(steps[1].current, Some(5));
        let texts: Vec<&str> = logs.iter().map(|l| l.text.as_str()).collect();
        assert_eq!(texts, vec!["hello", "world", "ERROR: failed to build"]);
        assert_eq!(logs[0].step.as_deref(), Some("d2"));
        assert_eq!(logs[2].step, None);
        assert_eq!(t.counts(), (2, 1));
        assert!(t.first_error().unwrap().contains("exit code: 3"));
        // Nothing new since the last drain.
        let (s2, l2) = t.take_changes();
        assert!(s2.is_empty() && l2.is_empty());
    }

    fn log_line(vertex: &str, text: &str) -> String {
        use base64::Engine;
        let data = base64::engine::general_purpose::STANDARD.encode(text);
        format!(r#"{{"logs":[{{"vertex":"{vertex}","stream":1,"data":"{data}"}}]}}"#)
    }

    #[test]
    fn newline_less_output_is_flushed_instead_of_growing() {
        let mut t = StepTracker::default();
        let chunk = "x".repeat(10_000);
        for _ in 0..10 {
            t.feed_line(&log_line("sha256:a", &chunk));
        }
        assert!(t.partial.values().all(|b| b.len() <= MAX_LOG_LINE));
        let (_, logs) = t.take_changes();
        assert!(!logs.is_empty());
        assert!(logs.iter().all(|l| l.text.len() <= MAX_LOG_LINE + 32));
    }

    #[test]
    fn pending_logs_are_capped_and_the_drop_is_reported() {
        let mut t = StepTracker::default();
        for i in 0..(MAX_PENDING_LOGS + 50) {
            t.feed_line(&format!("plain line {i}"));
        }
        let (_, logs) = t.take_changes();
        assert_eq!(logs.len(), MAX_PENDING_LOGS + 1);
        assert!(logs.last().unwrap().text.contains("50 log lines were dropped"));
        // The counter resets with the drain.
        t.feed_line("next");
        let (_, logs) = t.take_changes();
        assert_eq!(logs.len(), 1);
    }

    #[test]
    fn clip_line_keeps_char_boundaries() {
        let out = clip_line("é".repeat(10), 5);
        assert!(out.starts_with("éé"));
        assert!(out.ends_with("[line truncated]"));
    }

    #[test]
    fn classic_output_becomes_steps() {
        let mut c = ClassicTracker::default();
        c.feed("Step 1/2 : FROM alpine\n ---> abc\n", 1000);
        c.feed("Step 2/2 : RUN echo hi\n ---> Using cache\n", 2000);
        c.finish(3000, None);
        let steps = c.tracker().steps();
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].status, StepStatus::Done);
        assert_eq!(steps[1].status, StepStatus::Cached);
        assert_eq!(steps[1].name, "[2/2] RUN echo hi");
    }

    #[test]
    fn advanced_options_reach_the_argv() {
        let r = BuildxRequest {
            context: "https://github.com/x/y.git#main".into(),
            dockerfile: "docker/Dockerfile".into(),
            tags: vec!["a:1".into()],
            remote: true,
            builder: Some("multi".into()),
            secrets: vec![secret_spec("npm", "file", "/home/u/.npmrc"), secret_spec("tok", "env", "GH_TOKEN")],
            ssh: true,
            network: Some("host".into()),
            add_hosts: vec!["db:10.0.0.2".into()],
            labels: vec![("org.opencontainers.image.source".into(), "x".into())],
            shm_size: Some("256m".into()),
            ulimits: vec!["nofile=1024:2048".into()],
            cache_from: vec!["type=registry,ref=r/c".into()],
            cache_to: vec!["type=inline".into()],
            output: OutputMode::Oci("/tmp/o.tar".into()),
            platforms: vec!["linux/amd64".into(), "linux/arm64".into()],
            ..Default::default()
        };
        let a = build_argv(&r);
        let has = |k: &str, v: &str| a.windows(2).any(|w| w[0] == k && w[1] == v);
        assert!(has("--file", "docker/Dockerfile"));
        assert!(has("--builder", "multi"));
        assert!(has("--secret", "id=npm,src=/home/u/.npmrc"));
        assert!(has("--secret", "id=tok,env=GH_TOKEN"));
        assert!(has("--ssh", "default"));
        assert!(has("--network", "host"));
        assert!(has("--add-host", "db:10.0.0.2"));
        assert!(has("--shm-size", "256m"));
        assert!(has("--ulimit", "nofile=1024:2048"));
        assert!(has("--cache-to", "type=inline"));
        assert!(has("--output", "type=oci,dest=/tmp/o.tar"));
        assert!(has("--platform", "linux/amd64,linux/arm64"));
        assert!(!a.contains(&"--load".to_string()));
        assert!(!a.contains(&"--iidfile".to_string()));
        assert!(is_remote_context(&r.context));
        assert!(!is_remote_context("/src/app"));
        assert!(command_preview(&r).contains("--secret id=tok,env=GH_TOKEN"));
    }

    #[test]
    fn bake_argv_and_plan() {
        let r = BakeRequest {
            files: vec!["docker-bake.hcl".into()],
            targets: vec!["app".into(), "dbg".into()],
            output: OutputMode::Push,
            metadata_file: "/tmp/m.json".into(),
            no_cache: true,
            ..Default::default()
        };
        let a = bake_argv(&r);
        assert_eq!(&a[..2], &["bake".to_string(), "--progress=rawjson".to_string()]);
        assert!(a.contains(&"--push".to_string()));
        assert_eq!(&a[a.len() - 2..], &["app".to_string(), "dbg".to_string()]);
        let p = bake_preview(&r);
        assert!(!p.contains("metadata") && !p.contains("rawjson"));
        let plan = parse_bake_print(
            r#"{"group":{"default":{"targets":["app"]}},"target":{"app":{"context":".","dockerfile":"Dockerfile","tags":["bake/app:1"]},"dbg":{"tags":["x:dbg"],"platforms":["linux/arm64"]}}}"#,
        )
        .unwrap();
        assert_eq!(plan.default_targets, vec!["app"]);
        assert_eq!(plan.targets.len(), 2);
        assert_eq!(plan.targets[1].platforms, vec!["linux/arm64"]);
        assert_eq!(
            image_id_from_metadata(r#"{"app":{"containerimage.config.digest":"sha256:ab"}}"#).as_deref(),
            Some("sha256:ab")
        );
        assert_eq!(image_id_from_metadata(r#"{"containerimage.config.digest":"sha256:cd"}"#).as_deref(), Some("sha256:cd"));
    }

    #[test]
    fn ls_du_and_sizes_parse() {
        let ls = r#"{"Current":true,"Driver":"docker","LastActivity":"0001-01-01T00:00:00Z","Name":"default","Nodes":[{"Name":"default","Endpoint":"default","Status":"running","Version":"v0.35.1","Platforms":["linux/amd64","linux/386"]}]}"#;
        let b = parse_builder_ls(&format!("{ls}\n\n"));
        assert_eq!(b.len(), 1);
        assert!(b[0].current && b[0].last_activity.is_none());
        assert_eq!(b[0].nodes[0].platforms.len(), 2);
        assert_eq!(parse_human_size("41B"), 41);
        assert_eq!(parse_human_size("1.5kB"), 1500);
        assert_eq!(parse_human_size("2MiB"), 2 * 1024 * 1024);
        let du = "{\"ID\":\"a\",\"Type\":\"regular\",\"Size\":\"2kB\",\"Reclaimable\":true,\"Shared\":false,\"UsageCount\":2}\n{\"ID\":\"b\",\"Type\":\"source.local\",\"Size\":\"500B\",\"Reclaimable\":false,\"Shared\":true}";
        let u = parse_du(du);
        assert_eq!(u.total, 2500);
        assert_eq!(u.reclaimable, 2000);
        assert_eq!(u.shared, 500);
        assert_eq!(u.records[0].id, "a");
        assert_eq!(u.by_type[0], ("regular".to_string(), 2000));
        assert_eq!(parse_prune_total("ID\tRECLAIMABLE\nx\ttrue\nTotal:\t1.2MB\n"), 1_200_000);
    }

    #[test]
    fn compose_service_image_is_set_in_place() {
        let y = "name: demo\nservices:\n  # the api\n  api:\n    build: .\n    image: old:1  # pinned\n    ports:\n      - 80:80\n  web:\n    build: ./web\nvolumes: {}\n";
        let out = set_service_image(y, "api", "new/api:2").unwrap();
        assert!(out.contains("    image: new/api:2\n"));
        assert!(out.contains("# the api"));
        let out = set_service_image(y, "web", "web:3").unwrap();
        assert!(out.contains("  web:\n    image: web:3\n    build: ./web"));
        assert!(set_service_image(y, "nope", "x").is_err());
        assert!(set_service_image("version: '3'\n", "api", "x").is_err());
    }
}
