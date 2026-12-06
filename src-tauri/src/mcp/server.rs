//! The MCP server: one `ServerHandler` over the app's own state.
//!
//! # Why dispatch does not call the Tauri commands
//!
//! Every `#[tauri::command]` takes `State<'_, Arc<AppState>>`, and a `State` can
//! only be built by Tauri's IPC dispatcher — it is a borrow handed in by the
//! macro. The MCP server runs on a different transport (stdio or HTTP) with no
//! IPC involved, so it cannot call those functions. It holds an
//! `Arc<AppState>` and performs the same operations directly.
//!
//! That duplication is deliberate but bounded: anything with real logic lives
//! in an app-free `pub(crate)` core in `commands::*` (the image pull/push/build
//! and kind cluster cores), and this module is the thin dispatch layer over
//! them plus `DockerClient`. When a command gains logic, put it in a core and
//! call it from both sides.
//!
//! # Safety
//!
//! Tools that drive the *bundled* engine's lifecycle are marked `engine_only`
//! in the catalogue and refuse while a remote endpoint is active, mirroring
//! `AppState::engine_control_guard`. Destructive tools carry
//! `destructiveHint: true`. Neither of those is advisory: the checks are
//! enforced here, in [`McpServer::call`].

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use rmcp::handler::server::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ListPromptsResult,
    ListResourcesResult, ListToolsResult, PaginatedRequestParams, ReadResourceRequestParams,
    ReadResourceResponse, ReadResourceResult, ResourceContents, ServerCapabilities, ServerConfig,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData as McpError, RoleServer};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::Args;
use super::tools::{Access, ToolSpec};
use crate::commands::kind;
use crate::commands::kind_access;
use crate::config::AppConfig;
use crate::docker::doctor;
use crate::docker::models::{
    BuildOptions, DaemonState, EndpointInput, MountKind, ResourceLimits, RunConfig,
};
use crate::state::AppState;

/// The MCP front-end over a running app.
///
/// `app` is present when the server was started by the GUI (so long operations
/// can emit the same progress events the UI listens for) and `None` in the
/// standalone `hsx2dock-mcp` binary.
#[derive(Clone)]
pub struct McpServer {
    pub state: Arc<AppState>,
    pub app: Option<tauri::AppHandle>,
    shared_state: bool,
}

impl McpServer {
    pub fn new(state: Arc<AppState>, app: Option<tauri::AppHandle>) -> Self {
        let shared_state = app.is_some();
        Self {
            state,
            app,
            shared_state,
        }
    }

    pub fn with_shared_state(mut self, shared: bool) -> Self {
        self.shared_state = shared;
        self
    }

    fn app_ref(&self) -> Option<&tauri::AppHandle> {
        self.app.as_ref()
    }
}

/// Turns a handler result into the MCP result the client renders.
///
/// Success is structured JSON (`structuredContent` plus a text rendering for
/// clients that ignore it); failure is a *tool* error, not a protocol error,
/// so the agent actually sees the message.
fn ok(value: Value) -> CallToolResult {
    CallToolResult::structured(value)
}

fn fail(message: impl Into<String>) -> CallToolResult {
    let message = message.into();
    CallToolResult::structured_error(json!({ "error": message }))
}

/// `Result<T, String>` → tool result, mapping the error into `fail`.
fn done<T: serde::Serialize>(result: Result<T, String>) -> CallToolResult {
    match result {
        Ok(v) => match serde_json::to_value(v) {
            Ok(value) => ok(value),
            Err(e) => fail(format!("could not serialize result: {e}")),
        },
        Err(e) => fail(e),
    }
}

/// For tools whose only meaningful output is "it worked".
fn done_unit(result: Result<(), String>) -> CallToolResult {
    match result {
        Ok(()) => ok(json!({ "ok": true })),
        Err(e) => fail(e),
    }
}

/// Config fields `engine_set_config` refuses. Each has its own command or is
/// part of the access policy itself: an agent must not widen its own rights
/// (`mcp_*`), repoint the engine (`data_root`, endpoints), read or replace
/// registry credentials, or rewrite state owned by other tools.
const AGENT_LOCKED_CONFIG_KEYS: &[&str] = &[
    "schema_version",
    "data_root",
    "endpoints",
    "active_endpoint",
    "registries",
    "default_registry",
    "container_groups",
    "compose_projects",
    "kind_cluster_prefs",
    "gateway_routes",
    "gateway_enabled",
    "gateway_auto_start",
    "gateway_auto_clear_orphans",
    "gateway_http_port",
    "gateway_https_port",
    "mcp_enabled",
    "mcp_port",
    "mcp_read_only",
    "cli_bridge_prev_context",
];

/// Most text one tool result may carry back into the model's context.
const MAX_TOOL_TEXT: usize = 128 * 1024;
/// Maximum container log tail fetched by MCP (before `truncate_tail`).
const MAX_MCP_LOG_BYTES: usize = 256 * 1024;
/// Maximum YAML payload size accepted by MCP tools before parsing.
const MAX_MCP_YAML_BYTES: usize = 2 * 1024 * 1024;

fn check_yaml_size(yaml: &str, label: &str) -> Result<(), String> {
    if yaml.len() > MAX_MCP_YAML_BYTES {
        return Err(format!(
            "{label} is too large ({} bytes; limit is {} bytes)",
            yaml.len(),
            MAX_MCP_YAML_BYTES
        ));
    }
    Ok(())
}

/// Keeps the last `max` bytes of `text` (cut on a char boundary) behind a note
/// saying how much was dropped. Logs and command output matter at the end.
fn truncate_tail(text: String, max: usize) -> String {
    if text.len() <= max {
        return text;
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("[… {} earlier bytes truncated]\n{}", start, &text[start..])
}

/// Extracts the object a tool takes as one argument (a `RunConfig`,
/// `BuildOptions`, `ResourceLimits`, …) and deserializes it.
fn object_arg<T: serde::de::DeserializeOwned>(args: &Args, key: &str) -> Result<T, String> {
    let value = args.req_object(key).map_err(|e| e.to_string())?;
    serde_json::from_value(value)
        .map_err(|e| format!("argument '{key}' does not match the expected object: {e}"))
}

/// Wraps a list-valued resource so a daemon error becomes a readable
/// `{"<key>": [], "unavailable": "..."}` instead of a missing resource.
///
/// The distinction matters to an agent: "no resource at this URI" means the
/// address is wrong and it should stop asking; `unavailable` means the address
/// is right and the engine needs starting.
fn unavailable_on_error<T: serde::Serialize>(key: &str, result: Result<T, String>) -> Value {
    match result {
        Ok(items) => json!({ key: items }),
        Err(e) => json!({ key: [], "unavailable": e }),
    }
}

/// Directories (under home unless absolute) an agent may not use as, or
/// inside, a build context: a build sends the whole context to the daemon, and
/// a `COPY` then puts it in an image the agent can read back.
const AGENT_DENIED_DIRS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".docker",
    ".password-store",
    ".local/share/keyrings",
    ".mozilla",
    ".config/google-chrome",
    ".config/chromium",
    ".config/hsx2dock",
    ".config/gcloud",
    ".config/gh",
    "/etc",
    "/root",
    "/proc",
    "/sys",
    "/dev",
    "/boot",
];

/// Expands a leading `~` or `~/...` against `home`.
fn expand_tilde(path: &Path, home: Option<&Path>) -> PathBuf {
    if let Some(h) = home {
        if path == Path::new("~") {
            return h.to_path_buf();
        }
        if let Ok(rest) = path.strip_prefix("~") {
            return h.join(rest);
        }
    }
    path.to_path_buf()
}

/// Whether an agent may read `path` as a build context or host path. The path
/// is `~`-expanded and resolved first (symlinks, `..`), so a link into a
/// denied directory is caught. The filesystem root and the home directory
/// itself are refused as too broad.
fn agent_path_allowed(path: &Path) -> Result<(), String> {
    let home = dirs::home_dir();
    agent_path_allowed_in(path, home.as_deref())
}

fn agent_path_allowed_in(path: &Path, home: Option<&Path>) -> Result<(), String> {
    let expanded = expand_tilde(path, home);
    if expanded.as_os_str().is_empty() {
        return Err("path must not be empty".to_string());
    }
    let resolved = std::fs::canonicalize(&expanded)
        .map_err(|e| format!("cannot resolve '{}': {e}", path.display()))?;
    let canon_home = home.map(|h| std::fs::canonicalize(h).unwrap_or_else(|_| h.to_path_buf()));
    let refuse = || {
        Err(format!(
            "'{}' is off limits to agents (credentials or system files); pick a project directory",
            path.display()
        ))
    };
    if resolved.parent().is_none() || canon_home.as_deref().is_some_and(|h| resolved == h) {
        return refuse();
    }
    for denied in AGENT_DENIED_DIRS {
        let dir = if denied.starts_with('/') {
            PathBuf::from(denied)
        } else if let Some(h) = canon_home.as_deref() {
            h.join(denied)
        } else {
            continue;
        };
        let dir = std::fs::canonicalize(&dir).unwrap_or(dir);
        // Inside a denied dir, or a context that would contain one.
        if resolved.starts_with(&dir) || dir.starts_with(&resolved) {
            return refuse();
        }
    }
    Ok(())
}

/// Validates a path that may not exist yet (write targets, new data roots,
/// optional `.env` files, or unpinning a deleted project). Existing targets
/// (including symlinks) are checked directly via [`agent_path_allowed_in`];
/// missing targets walk up to their deepest existing ancestor.
fn agent_write_path_allowed(path: &Path) -> Result<(), String> {
    let home = dirs::home_dir();
    agent_write_path_allowed_in(path, home.as_deref())
}

fn agent_write_path_allowed_in(path: &Path, home: Option<&Path>) -> Result<(), String> {
    let expanded = expand_tilde(path, home);
    if expanded.as_os_str().is_empty() {
        return Err("path must not be empty".to_string());
    }
    if expanded.symlink_metadata().is_ok() {
        return agent_path_allowed_in(&expanded, home);
    }
    let mut cur = expanded.as_path();
    while let Some(parent) = cur.parent() {
        if parent.as_os_str().is_empty() {
            return agent_path_allowed_in(Path::new("."), home);
        }
        if parent.symlink_metadata().is_ok() {
            return agent_path_allowed_in(parent, home);
        }
        cur = parent;
    }
    Err(format!(
        "'{}' is off limits to agents (credentials or system files); pick a project directory",
        path.display()
    ))
}

/// [`agent_path_allowed`] for the context and the Dockerfile of a build.
fn agent_build_paths_allowed(req: &BuildOptions) -> Result<(), String> {
    let ctx_raw = req.context_dir.trim();
    if crate::docker::buildx::is_remote_context(ctx_raw) {
        return Ok(());
    }
    let context = Path::new(ctx_raw);
    agent_path_allowed(context)?;
    if !req.dockerfile.trim().is_empty() {
        let home = dirs::home_dir();
        let expanded_ctx = expand_tilde(context, home.as_deref());
        let dockerfile = Path::new(req.dockerfile.trim());
        let full = if dockerfile.is_absolute() {
            dockerfile.to_path_buf()
        } else {
            expanded_ctx.join(dockerfile)
        };
        if full.symlink_metadata().is_ok() {
            agent_path_allowed(&full)?;
        }
    }
    Ok(())
}

/// Validates a saved build project for read-only inspection (`builder_lint`,
/// `builder_context_size`): checks `context_dir` and `dockerfile`.
fn agent_project_read_paths_allowed(p: &crate::commands::builder::BuildProject) -> Result<(), String> {
    let context = p.context_dir.trim();
    if context.is_empty() || crate::docker::buildx::is_remote_context(context) {
        return Ok(());
    }
    agent_path_allowed(Path::new(context))?;
    if p.kind != "bake" && !p.dockerfile.trim().is_empty() {
        let home = dirs::home_dir();
        let expanded_ctx = expand_tilde(Path::new(context), home.as_deref());
        let df = Path::new(p.dockerfile.trim());
        let full = if df.is_absolute() {
            df.to_path_buf()
        } else {
            expanded_ctx.join(df)
        };
        if full.symlink_metadata().is_ok() {
            agent_path_allowed(&full)?;
        }
    }
    Ok(())
}

/// [`agent_path_allowed`] for everything a saved build project points at on
/// the host: context, Dockerfile, bake files, `output_dest`, `file` secrets,
/// and compose file. Also forbids `env` secrets and `ssh: true` in MCP mode.
fn agent_project_paths_allowed(p: &crate::commands::builder::BuildProject) -> Result<(), String> {
    let home = dirs::home_dir();
    let context = p.context_dir.trim();
    if !context.is_empty() && !crate::docker::buildx::is_remote_context(context) {
        agent_path_allowed(Path::new(context))?;
        let expanded_ctx = expand_tilde(Path::new(context), home.as_deref());
        if p.kind != "bake" && !p.dockerfile.trim().is_empty() {
            let df = Path::new(p.dockerfile.trim());
            let full = if df.is_absolute() {
                df.to_path_buf()
            } else {
                expanded_ctx.join(df)
            };
            if full.symlink_metadata().is_ok() {
                agent_path_allowed(&full)?;
            }
        }
        for bake_file in &p.bake_files {
            let trimmed = bake_file.trim();
            if trimmed.is_empty() {
                continue;
            }
            let rel = Path::new(trimmed);
            if rel.is_absolute()
                || rel
                    .components()
                    .any(|c| matches!(c, Component::ParentDir))
            {
                return Err(format!(
                    "Bake file '{trimmed}' must be a relative path inside the context directory"
                ));
            }
            agent_write_path_allowed(&expanded_ctx.join(rel))?;
        }
    }
    if p.ssh {
        return Err("SSH agent forwarding (`ssh: true`) is not allowed in MCP mode".to_string());
    }
    for secret in &p.secrets {
        if secret.source == "env" || secret.source != "file" {
            return Err(format!(
                "Build secret '{}' with source '{}' is not allowed in MCP mode (only 'file' secrets are permitted)",
                secret.id, secret.source
            ));
        }
        agent_path_allowed(Path::new(secret.value.trim()))?;
    }
    if !p.output_dest.trim().is_empty() {
        agent_write_path_allowed(Path::new(p.output_dest.trim()))?;
    }
    if !p.compose_file.trim().is_empty() {
        agent_compose_file_allowed(p.compose_file.trim(), true)?;
    }
    Ok(())
}

/// Validates every bind mount host source in a container `RunConfig`.
fn agent_run_config_allowed(config: &RunConfig) -> Result<(), String> {
    for mount in &config.volumes {
        if mount.kind == MountKind::Bind {
            agent_path_allowed(Path::new(mount.source.trim()))?;
        }
    }
    Ok(())
}

/// Validates every host mount in `spec.mounts` and any `nodes[*].extraMounts[*].hostPath`
/// in a raw YAML kind cluster config.
fn agent_cluster_create_allowed(
    spec: &crate::commands::kind_spec::ClusterSpec,
    raw_config: Option<&str>,
) -> Result<(), String> {
    for mount in &spec.mounts {
        agent_path_allowed(Path::new(mount.host_path.trim()))?;
    }
    if let Some(yaml) = raw_config.map(str::trim).filter(|s| !s.is_empty()) {
        check_yaml_size(yaml, "cluster config YAML")?;
        let docs = yaml_rust2::YamlLoader::load_from_str(yaml)
            .map_err(|e| format!("Config is not valid YAML: {e}"))?;
        for doc in docs {
            let Some(nodes) = doc["nodes"].as_vec() else {
                continue;
            };
            for node in nodes {
                let Some(mounts) = node["extraMounts"].as_vec() else {
                    continue;
                };
                for mount in mounts {
                    if let Some(host_path) = mount["hostPath"].as_str() {
                        agent_path_allowed(Path::new(host_path.trim()))?;
                    }
                }
            }
        }
    }
    Ok(())
}

/// Validates a compose `file_path` both as passed and after `resolve_compose_file`
/// (and its override file when `check_override` is true), catching symlinks and
/// denied directories hidden behind a project directory.
fn agent_compose_file_allowed(raw_path: &str, check_override: bool) -> Result<PathBuf, String> {
    agent_path_allowed(Path::new(raw_path.trim()))?;
    let resolved =
        crate::docker::compose::resolve_compose_file(raw_path).map_err(|e| format!("{e:#}"))?;
    agent_path_allowed(&resolved)?;
    if check_override {
        if let Some(ov) = crate::docker::compose::override_file_for(&resolved) {
            agent_path_allowed(&ov)?;
        }
    }
    Ok(resolved)
}

/// Validates an `env_file` resolved relative to `compose_file`'s directory.
fn agent_compose_env_allowed(
    compose_file: &Path,
    env_file: Option<&str>,
    allow_missing: bool,
) -> Result<(), String> {
    let resolved = crate::docker::compose::env_path(compose_file, env_file)
        .map_err(|e| format!("{e:#}"))?;
    if allow_missing {
        agent_write_path_allowed(&resolved)
    } else {
        agent_path_allowed(&resolved)
    }
}

/// Enforces host path sandbox checks before a tool executes.
fn agent_path_args_refusal(tool: &str, args: &Args) -> Option<String> {
    match tool {
        "compose_up" => {
            let file_path = args.opt_str("file_path").ok().flatten()?;
            let skip_override = args.bool_or("skip_override", false).ok()?;
            let compose_file = match agent_compose_file_allowed(&file_path, !skip_override) {
                Ok(f) => f,
                Err(e) => return Some(e),
            };
            if let Some(env_file) = args.opt_str("env_file").ok().flatten() {
                if let Err(e) = agent_compose_env_allowed(&compose_file, Some(&env_file), false) {
                    return Some(e);
                }
            }
            None
        }
        "compose_down" | "compose_save_file" => {
            let file_path = args.opt_str("file_path").ok().flatten()?;
            agent_compose_file_allowed(&file_path, true).err()
        }
        "compose_config" => {
            let file_path = args.opt_str("file_path").ok().flatten()?;
            let compose_file = match agent_compose_file_allowed(&file_path, true) {
                Ok(f) => f,
                Err(e) => return Some(e),
            };
            if let Some(env_file) = args.opt_str("env_file").ok().flatten() {
                if let Err(e) = agent_compose_env_allowed(&compose_file, Some(&env_file), false) {
                    return Some(e);
                }
            }
            None
        }
        "compose_logs" | "compose_read_file" | "compose_service_action"
        | "compose_project_pin" => {
            let file_path = args.opt_str("file_path").ok().flatten()?;
            agent_compose_file_allowed(&file_path, false).err()
        }
        "compose_env_get" | "compose_env_set" => {
            let file_path = args.opt_str("file_path").ok().flatten()?;
            let compose_file = match agent_compose_file_allowed(&file_path, false) {
                Ok(f) => f,
                Err(e) => return Some(e),
            };
            let env_file = args.opt_str("env_file").ok().flatten();
            agent_compose_env_allowed(&compose_file, env_file.as_deref(), true).err()
        }
        "compose_project_unpin" => {
            let file_path = args.opt_str("file_path").ok().flatten()?;
            agent_write_path_allowed(Path::new(file_path.trim())).err()
        }
        "compose_scan" => {
            let dir = args.opt_str("dir").ok().flatten()?;
            agent_path_allowed(Path::new(dir.trim())).err()
        }
        "storage_check_path" => {
            let path = args.opt_str("path").ok().flatten()?;
            agent_write_path_allowed(Path::new(path.trim())).err()
        }
        "storage_migrate_data_root" => {
            let target_path = args.opt_str("target_path").ok().flatten()?;
            agent_write_path_allowed(Path::new(target_path.trim())).err()
        }
        "builder_export_sbom" => {
            let dest = args.opt_str("dest").ok().flatten()?;
            agent_write_path_allowed(Path::new(dest.trim())).err()
        }
        _ => None,
    }
}

impl ServerHandler for McpServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(
            ServerCapabilities::builder()
                .enable_tools()
                .enable_resources()
                .enable_prompts()
                .build(),
        )
        .with_server_info(rmcp::model::Implementation::new(
            super::SERVER_NAME,
            super::SERVER_VERSION,
        ))
        .with_instructions(super::INSTRUCTIONS)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        if context.ct.is_cancelled() {
            return Err(McpError::internal_error("request cancelled", None));
        }
        // In read-only mode only what may actually be called is listed.
        let read_only_mode = self.read_only_mode().await;
        Ok(ListToolsResult::with_all_items(
            super::tools::catalogue()
                .iter()
                .filter(|t| !read_only_mode || t.is_read_only())
                .map(ToolSpec::to_tool)
                .collect(),
        ))
    }

    async fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, McpError> {
        if context.ct.is_cancelled() {
            return Err(McpError::internal_error("request cancelled", None));
        }
        Ok(ListResourcesResult::with_all_items(
            super::resources::catalogue()
                .iter()
                .map(super::resources::ResourceSpec::to_resource)
                .collect(),
        ))
    }

    async fn list_prompts(
        &self,
        _request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListPromptsResult, McpError> {
        if context.ct.is_cancelled() {
            return Err(McpError::internal_error("request cancelled", None));
        }
        Ok(ListPromptsResult::with_all_items(
            super::prompts::catalogue()
                .iter()
                .map(super::prompts::PromptSpec::to_prompt)
                .collect(),
        ))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, McpError> {
        if context.ct.is_cancelled() {
            return Err(McpError::internal_error("request cancelled", None));
        }
        self.sync_from_disk_if_stdio().await;
        let body = tokio::select! {
            biased;
            _ = context.ct.cancelled() => {
                return Err(McpError::internal_error("request cancelled", None));
            }
            res = self.read_resource_body(&request.uri) => res,
        };
        match body {
            Some(text) => {
                // Report the type the catalogue advertises, not a fixed one:
                // `hsx2dock://guide` is markdown, and a client that renders by
                // mime type would otherwise show it as raw JSON.
                let mime = super::resources::catalogue()
                    .iter()
                    .find(|r| r.uri == request.uri)
                    .map(|r| r.mime_type)
                    .unwrap_or("application/json");
                Ok(ReadResourceResponse::Complete(ReadResourceResult::new(
                    vec![ResourceContents::text(text, request.uri).with_mime_type(mime)],
                )))
            }
            None => Err(McpError::resource_not_found(
                format!("no resource at '{}'", request.uri),
                None,
            )),
        }
    }

    async fn get_prompt(
        &self,
        request: rmcp::model::GetPromptRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<rmcp::model::GetPromptResponse, McpError> {
        if context.ct.is_cancelled() {
            return Err(McpError::internal_error("request cancelled", None));
        }
        let empty = serde_json::Map::new();
        let args = request.arguments.as_ref().unwrap_or(&empty);
        match super::prompts::messages(&request.name, args) {
            Some(messages) => Ok(rmcp::model::GetPromptResponse::Complete(
                rmcp::model::GetPromptResult::new(messages),
            )),
            None => Err(McpError::invalid_params(
                format!("no prompt named '{}'", request.name),
                None,
            )),
        }
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        if context.ct.is_cancelled() {
            return Err(McpError::internal_error("request cancelled", None));
        }
        let Some(spec) = super::tools::find(&request.name) else {
            return Err(McpError::invalid_params(
                format!("no tool named '{}'", request.name),
                None,
            ));
        };
        // `confirm` is consumed here, not passed on: it is a gate, not an
        // argument of the tool itself.
        let mut raw = request.arguments;
        let confirmed = raw
            .as_mut()
            .and_then(|m| m.remove(super::tools::CONFIRM_ARG))
            .is_some_and(|v| v.as_bool() == Some(true));
        let read_only_mode = self.read_only_mode().await;
        if let Some(reason) = super::tools::access_refusal(spec.access, read_only_mode, confirmed) {
            return Ok(CallToolResponse::Complete(fail(reason)));
        }
        let args = Args::new(raw);

        // Enforced, not advisory: a tool that touches the bundled engine's own
        // files must not run against a remote endpoint.
        if spec.engine_only {
            if let Err(e) = self.state.engine_control_guard().await {
                return Ok(CallToolResponse::Complete(fail(e)));
            }
        }

        tokio::select! {
            biased;
            _ = context.ct.cancelled() => {
                Err(McpError::internal_error("request cancelled", None))
            }
            res = self.call(spec, &args) => {
                Ok(CallToolResponse::Complete(res?))
            }
        }
    }
}

const KNOWN_REPAIR_CHECK_IDS: &[&str] = &[
    doctor::CHECK_ENGINE_INSTALL,
    doctor::CHECK_ENGINE_BINARIES,
    doctor::CHECK_DATA_ROOT_FS,
    doctor::CHECK_SNAPSHOTTER_LINKS,
    doctor::CHECK_COMPOSE_PLUGIN,
    doctor::CHECK_CONTAINERD_STATE,
    doctor::CHECK_CONTAINERD_PLUGINS,
    doctor::CHECK_SOCKET,
    doctor::CHECK_NET_HELPER,
];

// ==================== dispatch ====================

impl McpServer {
    /// Routes one validated call to its handler.
    ///
    /// Split from [`ServerHandler::call_tool`] so the match reads as the
    /// contract it is: one arm per catalogue entry, in catalogue order.
    async fn call(&self, spec: &ToolSpec, args: &Args) -> Result<CallToolResult, McpError> {
        let state = &self.state;
        if let Some(reason) = agent_path_args_refusal(spec.name, args) {
            return Ok(fail(reason));
        }
        let result = match spec.name {
            // ------------------------------------------------ engine
            "engine_get_status" => ok(json!({ "state": state.daemon_state() })),
            "engine_get_info" => done(self.engine_info().await),
            "engine_get_disk_usage" => done(self.disk_usage().await),
            // `engine_start` on a running engine used to *stop* it (and the
            // reverse): all three shared the toggle. Start/stop are now
            // idempotent and only act when the engine is in the other state.
            "engine_start" => done(self.set_engine_running(Some(true)).await),
            "engine_stop" => done(self.set_engine_running(Some(false)).await),
            "engine_toggle" => done(self.set_engine_running(None).await),
            "engine_diagnose" => ok(json!(self.diagnose())),
            "engine_repair" => {
                let ids = args
                    .opt_str_vec("check_ids")
                    .map_err(|e| McpError::invalid_params(e.to_string(), None))?;
                if let Some(ref requested) = ids {
                    for id in requested {
                        if !KNOWN_REPAIR_CHECK_IDS.contains(&id.as_str()) {
                            return Err(McpError::invalid_params(
                                format!("invalid check_id '{id}'"),
                                None,
                            ));
                        }
                    }
                }
                ok(json!(self.repair(ids)))
            }
            "engine_get_config" => ok(json!(self.app_config().await)),
            // Only the keys passed change; the rest keep their current value.
            "engine_set_config" => match args.req_object("config") {
                Ok(patch) => done_unit(self.patch_config(patch).await),
                Err(e) => fail(e.to_string()),
            },
            "engine_get_cli_bridge_status" => ok(json!(self.cli_bridge_status().await)),
            "engine_set_cli_bridge" => match args.req_bool("enabled") {
                Ok(enabled) => done(self.set_cli_bridge(enabled).await),
                Err(e) => fail(e.to_string()),
            },
            "engine_apply_resource_limits" => done(self.apply_resource_limits().await),

            // ------------------------------------------------ containers
            "container_list" => match args.bool_or("all", true) {
                Ok(all) => done(self.list_containers(all).await),
                Err(e) => fail(e.to_string()),
            },
            "container_inspect" => {
                self.with_id(args, |id| async move {
                    let client = state.get_client().await?;
                    client
                        .inspect_container(&id)
                        .await
                        .map_err(|e| e.to_string())
                })
                .await
            }
            "container_logs" => match (args.req_str("id"), args.opt_u64("tail")) {
                (Ok(id), Ok(tail)) => done(
                    self.container_logs(&id, tail.unwrap_or(200).min(5000) as usize)
                        .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "container_stats" => {
                self.with_id(args, |id| async move {
                    let client = state.get_client().await?;
                    state.container_stats(&client, &id).await.map_err(|e| e.to_string())
                })
                .await
            }
            "container_sizes" => done(self.container_sizes().await),
            "container_start" | "container_stop" | "container_restart" | "container_pause"
            | "container_unpause" => self.container_power(spec.name, args).await,
            "container_rename" => self.rename_container(args).await,
            "container_remove" => match (args.req_str("id"), args.bool_or("force", false)) {
                (Ok(id), Ok(force)) => done_unit(self.remove_container(&id, force).await),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "container_recreate" => {
                match (args.req_str("id"), object_arg::<RunConfig>(args, "config")) {
                    (Ok(id), Ok(config)) => match agent_run_config_allowed(&config) {
                        Ok(()) => done(
                            crate::commands::containers::recreate_container_core(
                                &self.state,
                                &id,
                                config,
                            )
                            .await
                            .map(|new_id| json!({ "id": new_id })),
                        ),
                        Err(e) => fail(e),
                    },
                    (Err(e), _) => fail(e.to_string()),
                    (_, Err(e)) => fail(e),
                }
            }
            "container_run" => match object_arg::<RunConfig>(args, "config") {
                Ok(config) => match agent_run_config_allowed(&config) {
                    Ok(()) => done(self.run_container(config).await.map(|id| json!({ "id": id }))),
                    Err(e) => fail(e),
                },
                Err(e) => fail(e),
            },
            "container_update_resources" => {
                match (
                    args.req_str("id"),
                    object_arg::<ResourceLimits>(args, "limits"),
                ) {
                    (Ok(id), Ok(limits)) => done_unit(self.update_limits(&id, &limits).await),
                    (Err(e), _) => fail(e.to_string()),
                    (_, Err(e)) => fail(e),
                }
            }
            "container_exec" => match (args.req_str("id"), args.req_str_vec("cmd")) {
                (Ok(id), Ok(cmd)) => self.exec(&id, cmd).await,
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "container_prune" => done(self.prune_containers().await),

            // ------------------------------------------------ groups
            "group_list" => ok(json!(self.groups().await)),
            "group_save" => match args.opt_value("groups") {
                Some(v) => match serde_json::from_value(v) {
                    Ok(groups) => done_unit(self.save_groups(groups).await),
                    Err(e) => fail(format!("argument 'groups' is not a group list: {e}")),
                },
                None => fail("missing required argument 'groups'"),
            },
            "group_start" | "group_stop" => match args.req_str("id") {
                Ok(id) => {
                    let start = spec.name == "group_start";
                    done(self.set_group_power(&id, start).await)
                }
                Err(e) => fail(e.to_string()),
            },

            // ------------------------------------------------ images
            "image_list" => done(self.list_images().await),
            "image_history" => match args.req_str("name") {
                Ok(name) => done(self.image_history(&name).await),
                Err(e) => fail(e.to_string()),
            },
            "image_search" => match args.req_str("term") {
                Ok(term) => done(self.search_images(&term).await),
                Err(e) => fail(e.to_string()),
            },
            "image_pull" => match args.req_str("image") {
                Ok(image) => done_unit(
                    crate::commands::images::pull_image_core(state, self.app_ref(), image).await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "image_push" => match args.req_str("image") {
                Ok(image) => done_unit(
                    crate::commands::images::push_image_core(state, self.app_ref(), image).await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "image_tag" => match (
                args.req_str("id"),
                args.req_str("repo"),
                args.req_str("tag"),
            ) {
                (Ok(id), Ok(repo), Ok(tag)) => done_unit(self.tag_image(&id, &repo, &tag).await),
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
            },
            "image_build" => match object_arg::<BuildOptions>(args, "req") {
                Ok(req) => match agent_build_paths_allowed(&req) {
                    Ok(()) => done_unit(
                        crate::commands::images::build_image_core(state, self.app_ref(), req)
                            .await,
                    ),
                    Err(e) => fail(e),
                },
                Err(e) => fail(e),
            },
            "image_cancel_build" => done_unit(self.cancel_build()),
            "image_validate_build_context" => match args.req_str("path") {
                Ok(path) => done(
                    agent_path_allowed(std::path::Path::new(&path))
                        .and_then(|()| crate::commands::images::validate_build_context_core(&path)),
                ),
                Err(e) => fail(e.to_string()),
            },
            "image_preview_build_command" => match object_arg::<BuildOptions>(args, "req") {
                Ok(req) => done(crate::commands::images::preview_build_command_core(req)),
                Err(e) => fail(e),
            },
            "image_remove" => match (args.req_str("id"), args.bool_or("force", false)) {
                (Ok(id), Ok(force)) => done_unit(self.remove_image(&id, force).await),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "image_prune" => done(self.prune_images().await),

            // ------------------------------------------------ volumes
            "volume_list" => done(crate::commands::volumes::list_volumes_core(state).await),
            "volume_create" => done_unit(self.create_volume(args).await),
            "volume_remove" => match (args.req_str("name"), args.bool_or("force", false)) {
                (Ok(name), Ok(force)) => done_unit(
                    crate::commands::volumes::remove_volume_core(state, &name, force).await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "volume_prune" => done(crate::commands::volumes::prune_volumes_core(state).await),

            // ------------------------------------------------ networks
            "network_list" => done(crate::commands::networks::list_networks_core(state).await),
            "network_create" => done_unit(self.create_network(args).await),
            "network_remove" => match args.req_str("id") {
                Ok(id) => {
                    done_unit(crate::commands::networks::remove_network_core(state, &id).await)
                }
                Err(e) => fail(e.to_string()),
            },
            "network_prune" => done(crate::commands::networks::prune_networks_core(state).await),

            // ------------------------------------------------ compose
            "compose_list_projects" => {
                done(crate::commands::compose::list_compose_projects_core(state).await)
            }
            "compose_up" => {
                let parsed = (|| -> Result<_, crate::mcp::args::ArgError> {
                    Ok((
                        args.req_str("file_path")?,
                        args.opt_str_vec("profiles")?.unwrap_or_default(),
                        args.opt_str("env_file")?,
                        args.bool_or("skip_override", false)?,
                        args.bool_or("force_recreate", false)?,
                        args.bool_or("remove_orphans", false)?,
                        args.opt_str_vec("services")?.unwrap_or_default(),
                    ))
                })();
                match parsed {
                    Ok((path, profiles, env_file, skip_override, force_recreate, remove_orphans, services)) => {
                        let req = crate::commands::compose::UpRequest {
                            profiles,
                            env_file,
                            skip_override,
                            options: crate::docker::compose::UpOptions {
                                force_recreate,
                                remove_orphans,
                                services,
                            },
                        };
                        done(crate::commands::compose::compose_up_core(&path, req, None).await)
                    }
                    Err(e) => fail(e.to_string()),
                }
            }
            "compose_down" => {
                match (
                    args.req_str("file_path"),
                    args.bool_or("remove_volumes", false),
                    args.bool_or("remove_orphans", false),
                ) {
                    (Ok(path), Ok(remove_volumes), Ok(remove_orphans)) => {
                        let opts = crate::docker::compose::DownOptions {
                            remove_volumes,
                            remove_orphans,
                        };
                        done(crate::commands::compose::compose_down_core(&path, opts, None).await)
                    }
                    (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
                }
            }
            "compose_logs" => match (
                args.req_str("file_path"),
                args.opt_u64("tail"),
                args.opt_str_vec("services"),
            ) {
                (Ok(path), Ok(tail), Ok(services)) => done(
                    crate::commands::compose::compose_logs_core(
                        &path,
                        tail.unwrap_or(200).min(5000) as usize,
                        &services.unwrap_or_default(),
                    )
                    .await
                    .map(|logs| truncate_tail(logs, MAX_TOOL_TEXT)),
                ),
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
            },
            "compose_service_action" => {
                match (
                    args.req_str("project"),
                    args.req_str("service"),
                    args.req_str("action"),
                    args.opt_str("file_path"),
                    args.opt_u32("replicas"),
                ) {
                    (Ok(project), Ok(service), Ok(action), Ok(file), Ok(replicas)) => done(
                        crate::commands::compose::compose_service_action_core(
                            &project,
                            file.as_deref(),
                            &service,
                            &action,
                            replicas,
                            None,
                        )
                        .await,
                    ),
                    (Err(e), ..)
                    | (_, Err(e), ..)
                    | (_, _, Err(e), ..)
                    | (_, _, _, Err(e), _)
                    | (.., Err(e)) => fail(e.to_string()),
                }
            }
            "compose_config" => match (
                args.req_str("file_path"),
                args.opt_str("content"),
                args.opt_str("env_file"),
            ) {
                (Ok(path), Ok(content), Ok(env)) => {
                    if let Some(ref yaml) = content {
                        if let Err(e) = check_yaml_size(yaml, "compose YAML") {
                            return Ok(fail(e));
                        }
                    }
                    done(
                        crate::commands::compose::compose_validate_core(
                            &path,
                            content,
                            env.as_deref(),
                        )
                        .await,
                    )
                }
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
            },
            "compose_read_file" => match args.req_str("file_path") {
                Ok(path) => done(
                    crate::commands::compose::compose_read_file(path)
                        .await
                        .map(|text| truncate_tail(text, MAX_TOOL_TEXT)),
                ),
                Err(e) => fail(e.to_string()),
            },
            "compose_save_file" => match (
                args.req_str("file_path"),
                args.req_str("content"),
                args.opt_str("original"),
            ) {
                (Ok(path), Ok(content), Ok(original)) => {
                    if let Err(e) = check_yaml_size(&content, "compose YAML") {
                        return Ok(fail(e));
                    }
                    if let Some(ref o) = original {
                        if let Err(e) = check_yaml_size(o, "original compose YAML") {
                            return Ok(fail(e));
                        }
                    }
                    let original = match original {
                        Some(o) => Ok(o),
                        // No conflict check asked for: compare with what is there now.
                        None => crate::commands::compose::compose_read_file(path.clone()).await,
                    };
                    match original {
                        Ok(original) => done_unit(
                            crate::commands::compose::compose_save_file(path, content, original).await,
                        ),
                        Err(e) => fail(e),
                    }
                }
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
            },
            "builder_list_projects" => {
                let r = self.load_builder_projects().await.map(|list| {
                    list.into_iter()
                        .map(|mut p| {
                            for a in p.build_args.iter_mut() {
                                if !a.value.is_empty() {
                                    a.value = "***".into();
                                }
                            }
                            p
                        })
                        .collect::<Vec<_>>()
                });
                done(r)
            }
            "builder_save_project" => match object_arg::<crate::commands::builder::BuildProject>(args, "project") {
                Ok(p) => match agent_project_paths_allowed(&p) {
                    Err(e) => fail(e),
                    Ok(()) => {
                        // TODO(W2): reload commands::builder state from disk in stdio mode
                        // before save_project_core once builder.rs exposes a reload helper.
                        let r = tokio::task::spawn_blocking(move || crate::commands::builder::save_project_core(p))
                            .await
                            .map_err(|e| e.to_string())
                            .and_then(|r| r);
                        if r.is_ok() {
                            if let Some(app) = self.app_ref() {
                                crate::commands::builder::sync_watches(Some(app), &self.state);
                                let _ = tauri::Emitter::emit(app, "builder-projects-changed", ());
                            }
                        }
                        done(r)
                    }
                },
                Err(e) => fail(e),
            },
            "builder_start" => match (
                args.req_str("project"),
                args.opt_bool("no_cache"),
                args.opt_bool("pull"),
                args.bool_or("wait", false),
            ) {
                (Ok(key), Ok(no_cache), Ok(pull), Ok(wait)) => match self.find_builder_project(&key).await {
                    None => fail(format!("No build project '{key}'")),
                    Some(p) => match agent_project_paths_allowed(&p) {
                        Err(e) => fail(e),
                        Ok(()) => {
                            // TODO(W2): reload commands::builder state from disk in stdio mode
                            // before start_core once builder.rs exposes a reload helper.
                            match crate::commands::builder::start_core(self.app_ref(), &self.state, &p.id, no_cache, pull, "mcp").await {
                                Err(e) => fail(e),
                                Ok(run) if !wait => done(Ok::<_, String>(run)),
                                Ok(run) => {
                                    let fin = crate::commands::builder::wait_for(&run.id, std::time::Duration::from_secs(1800))
                                        .await
                                        .unwrap_or(run);
                                    let mut out = json!({ "run": fin });
                                    if fin.status == crate::commands::builder::RunStatus::Failed {
                                        if let Ok(d) = crate::commands::builder::builder_run_detail(fin.id.clone()).await {
                                            let tail: Vec<String> = d.logs.iter().rev().take(60).rev().map(|l| l.text.clone()).collect();
                                            out["log_tail"] = json!(tail);
                                        }
                                    }
                                    ok(out)
                                }
                            }
                        }
                    },
                },
                (Err(e), ..) | (_, Err(e), ..) | (_, _, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "builder_status" => done(crate::commands::builder::status_core(self.state.clone()).await),
            "builder_history" => match (args.opt_str("project"), args.opt_u64("limit")) {
                (Ok(project_arg), Ok(limit)) => {
                    let project = match project_arg {
                        Some(k) => match self.find_builder_project(&k).await {
                            Some(p) => Some(p.id),
                            None => return Ok(fail(format!("No build project '{k}'"))),
                        },
                        None => None,
                    };
                    let limit = limit.unwrap_or(20).min(1000) as usize;
                    done(self.load_builder_runs(project.as_deref(), limit).await)
                }
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "builder_logs" => match (args.req_str("run_id"), args.opt_u64("tail")) {
                (Ok(id), Ok(tail)) => {
                    let tail = tail.unwrap_or(200).min(5000) as usize;
                    match crate::commands::builder::builder_run_detail(id).await {
                        Ok(d) => {
                            let n = d.logs.len();
                            let raw_logs: Vec<String> = d.logs.iter().skip(n.saturating_sub(tail)).map(|l| l.text.clone()).collect();
                            let truncated = truncate_tail(raw_logs.join("\n"), MAX_TOOL_TEXT);
                            let logs: Vec<String> = if truncated.is_empty() {
                                Vec::new()
                            } else {
                                truncated.lines().map(str::to_string).collect()
                            };
                            let steps: Vec<Value> = d
                                .steps
                                .iter()
                                .filter(|s| !s.internal || s.error.is_some())
                                .map(|s| json!({ "name": s.name, "status": s.status, "error": s.error }))
                                .collect();
                            ok(json!({ "run": d.run, "steps": steps, "logs": logs }))
                        }
                        Err(e) => fail(e),
                    }
                }
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "builder_cancel" => match args.req_str("run_id") {
                Ok(id) => done_unit(crate::commands::builder::cancel_core(self.app_ref(), &self.state, &id).await),
                Err(e) => fail(e.to_string()),
            },
            "builder_lint" => match (args.opt_str("content"), args.opt_str("project")) {
                (Ok(Some(c)), Ok(_)) => done(Ok::<_, String>(crate::commands::builder::builder_lint_dockerfile(c))),
                (Ok(None), Ok(Some(k))) => match self.find_builder_project(&k).await {
                    Some(p) => match agent_project_read_paths_allowed(&p) {
                        Ok(()) => done(
                            crate::commands::builder::builder_read_file(p.context_dir.clone(), p.dockerfile.clone())
                                .await
                                .map(|f| crate::commands::builder::builder_lint_dockerfile(f.content)),
                        ),
                        Err(e) => fail(e),
                    },
                    None => fail(format!("No build project '{k}'")),
                },
                (Ok(None), Ok(None)) => fail("Pass `content` or a known `project`"),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "builder_context_size" => match args.req_str("project") {
                Ok(k) => match self.find_builder_project(&k).await {
                    Some(p) => match agent_project_read_paths_allowed(&p) {
                        Ok(()) => done(crate::commands::builder::builder_context_size(p.context_dir, p.dockerfile).await),
                        Err(e) => fail(e),
                    },
                    None => fail(format!("No build project '{k}'")),
                },
                Err(e) => fail(e.to_string()),
            },
            "builder_instances" => {
                let inst = crate::commands::builder_tools::instances_core(&self.state).await;
                let binfmt = crate::commands::builder_tools::binfmt_status_core(&self.state).await;
                match (inst, binfmt) {
                    (Ok(i), Ok(b)) => ok(json!({ "builders": i, "emulation": b })),
                    (Err(e), _) | (_, Err(e)) => fail(e),
                }
            }
            "builder_instance_create" => {
                match serde_json::from_value::<crate::commands::builder_tools::CreateInstance>(Value::Object(args.raw().clone())) {
                    Ok(o) => done(crate::commands::builder_tools::instance_create_core(&self.state, o).await),
                    Err(e) => fail(format!("invalid arguments: {e}")),
                }
            }
            "builder_instance_action" => match (args.req_str("name"), args.req_str("action")) {
                (Ok(name), Ok(action)) => {
                    done(crate::commands::builder_tools::instance_action_core(&self.state, &name, &action).await)
                }
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "builder_cache_usage" => match (args.opt_str("builder"), args.u64_or("top", 20)) {
                (Ok(builder), Ok(top)) => {
                    let top = top.min(500) as usize;
                    match crate::commands::builder_tools::cache_usage_core(&self.state, builder).await {
                        Ok(mut u) => {
                            let records = u.records.len();
                            u.records.truncate(top);
                            ok(json!({ "total": u.total, "reclaimable": u.reclaimable, "shared": u.shared,
                                       "record_count": records, "by_type": u.by_type, "largest": u.records }))
                        }
                        Err(e) => fail(e),
                    }
                }
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "builder_cache_prune" => {
                let parsed = (|| -> Result<_, crate::mcp::args::ArgError> {
                    Ok(crate::commands::builder_tools::PruneOptions {
                        builder: args.opt_str("builder")?,
                        all: args.bool_or("all", false)?,
                        until: args.opt_str("until")?.unwrap_or_default(),
                        max_used_space: args.opt_str("max_used_space")?.unwrap_or_default(),
                        filters: Vec::new(),
                    })
                })();
                match parsed {
                    Ok(o) => done(crate::commands::builder_tools::cache_prune_core(&self.state, o).await.map(|b| json!({ "reclaimed": b }))),
                    Err(e) => fail(e.to_string()),
                }
            }
            "builder_scan_image" => match (args.req_str("image"), args.u64_or("top", 30)) {
                (Ok(image), Ok(top)) => {
                    let top = top.min(500) as usize;
                    match crate::commands::builder_tools::scan_core(self.app_ref(), &self.state, &image, Vec::new()).await {
                        Ok(mut r) => {
                            r.vulnerabilities.truncate(top);
                            done(Ok(r))
                        }
                        Err(e) => fail(e),
                    }
                }
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "builder_export_sbom" => match (args.req_str("image"), args.req_str("dest"), args.opt_str("format")) {
                (Ok(image), Ok(dest), Ok(format)) => {
                    let format = format.unwrap_or_else(|| "cyclonedx".to_string());
                    done(
                        crate::commands::builder_tools::sbom_core(&self.state, &image, &format, &dest)
                            .await
                            .map(|path| json!({ "written": path })),
                    )
                }
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
            },
            "builder_install_trivy" => match args.opt_str("version") {
                Ok(version) => {
                    let version = version.unwrap_or_default();
                    done(
                        crate::commands::system::install_trivy_core(self.app_ref().cloned(), &self.state, version)
                            .await
                            .map(|v| json!({ "installed": v })),
                    )
                }
                Err(e) => fail(e.to_string()),
            },
            "compose_env_get" => match (
                args.req_str("file_path"),
                args.opt_str("env_file"),
                args.bool_or("reveal", false),
            ) {
                (Ok(path), Ok(env), Ok(reveal)) => {
                    match crate::commands::compose::compose_read_env(path, env).await {
                        Ok(info) => {
                            let values: serde_json::Map<String, serde_json::Value> =
                                crate::commands::compose_extra::env_entries(&info.content)
                                    .into_iter()
                                    .map(|(k, v)| {
                                        let shown = if !reveal
                                            && !v.is_empty()
                                            && crate::commands::compose_extra::is_secret_key(&k)
                                        {
                                            "***".to_string()
                                        } else {
                                            v
                                        };
                                        (k, json!(shown))
                                    })
                                    .collect();
                            ok(json!({ "path": info.path, "exists": info.exists, "values": values }))
                        }
                        Err(e) => fail(e),
                    }
                }
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
            },
            "compose_env_set" => match (
                args.req_str("file_path"),
                args.req_str_map("set"),
                args.opt_str("env_file"),
                args.opt_str_vec("unset"),
            ) {
                (Ok(path), Ok(set), Ok(env), Ok(unset)) => {
                    let unset = unset.unwrap_or_default();
                    let set: std::collections::BTreeMap<String, String> = set.into_iter().collect();
                    let res = async {
                        let info = crate::commands::compose::compose_read_env(path.clone(), env.clone()).await?;
                        let next = crate::commands::compose_extra::env_apply(&info.content, &set, &unset)?;
                        let original = info.exists.then_some(info.content);
                        crate::commands::compose::compose_save_env(path, env, next, original).await
                    }
                    .await;
                    done_unit(res)
                }
                (Err(e), ..) | (_, Err(e), ..) | (_, _, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "compose_project_pin" | "compose_project_unpin" => match args.req_str("file_path") {
                Ok(path) => {
                    let pin = spec.name == "compose_project_pin";
                    done(crate::commands::compose::compose_pin_core(state, &path, pin).await)
                }
                Err(e) => fail(e.to_string()),
            },
            "compose_scan" => match (args.req_str("dir"), args.opt_u32("depth")) {
                (Ok(dir), Ok(depth)) => done(
                    crate::commands::compose::compose_scan_core(&dir, depth.map(|d| d.min(6)))
                        .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "compose_project_action" => match (args.req_str("project"), args.req_str("action")) {
                (Ok(project), Ok(action)) => done(
                    crate::commands::compose::compose_project_action_core(&project, &action).await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },

            // ------------------------------------------------ kind / clusters
            "kind_get_status" => ok(json!(crate::docker::kind::kind_status(&state.kind))),
            "cluster_list" => done(kind::list_kind_clusters_core(state).await),
            "cluster_create" => {
                let parsed = (|| -> Result<_, crate::mcp::args::ArgError> {
                    Ok((
                        args.req_str("name")?,
                        args.opt_str("image")?,
                        args.opt_u32("nodes")?,
                        args.opt_str("config")?,
                    ))
                })();
                match parsed {
                    Ok((name, image, nodes, config)) => {
                        let spec = match args.opt_value("spec") {
                            Some(v) => match serde_json::from_value::<
                                crate::commands::kind_spec::ClusterSpec,
                            >(v)
                            {
                                Ok(s) => s,
                                Err(e) => return Ok(fail(format!("spec: {e}"))),
                            },
                            None => crate::commands::kind_spec::ClusterSpec::simple(
                                image,
                                nodes,
                            ),
                        };
                        match agent_cluster_create_allowed(&spec, config.as_deref()) {
                            Ok(()) => done_unit(
                                kind::create_kind_cluster_core(state, self.app_ref(), name, spec, config)
                                    .await,
                            ),
                            Err(e) => fail(e),
                        }
                    }
                    Err(e) => fail(e.to_string()),
                }
            }
            "cluster_add_worker" => match args.req_str("cluster") {
                Ok(cluster) => done(
                    crate::commands::kind_nodes::add_cluster_worker_core(state, self.app_ref(), &cluster)
                        .await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "cluster_remove_node" => match (args.req_str("cluster"), args.req_str("node")) {
                (Ok(cluster), Ok(node)) => done_unit(
                    crate::commands::kind_nodes::remove_cluster_node_core(
                        state,
                        self.app_ref(),
                        &cluster,
                        &node,
                    )
                    .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "cluster_preview_config" => {
                let spec = match args.opt_value("spec") {
                    Some(v) => match serde_json::from_value::<crate::commands::kind_spec::ClusterSpec>(v) {
                        Ok(s) => s,
                        Err(e) => return Ok(fail(format!("spec: {e}"))),
                    },
                    None => crate::commands::kind_spec::ClusterSpec::default(),
                };
                match args.opt_str("config") {
                    Ok(config) => {
                        if let Some(ref yaml) = config {
                            if let Err(e) = check_yaml_size(yaml, "cluster config YAML") {
                                return Ok(fail(e));
                            }
                        }
                        ok(json!(
                            crate::commands::kind_spec::preview_cluster_config_core(
                                state, &spec, config
                            )
                            .await
                        ))
                    }
                    Err(e) => fail(e.to_string()),
                }
            }
            "cluster_node_images" => ok(json!(
                crate::commands::kind_spec::list_kind_node_images_core(state).await
            )),
            "local_registry_status" => done(crate::commands::kind_registry::registry_status_core(state).await),
            "local_registry_start" => match crate::commands::kind_registry::ensure_registry_core(state).await {
                Ok(()) => done(crate::commands::kind_registry::registry_status_core(state).await),
                Err(e) => fail(e),
            },
            "local_registry_remove" => match args.bool_or("delete_data", false) {
                Ok(delete_data) => done_unit(
                    crate::commands::kind_registry::remove_registry_core(state, delete_data).await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "local_registry_push" => match args.req_str("image") {
                Ok(image) => done(
                    crate::commands::kind_registry::push_to_local_registry_core(
                        state,
                        self.app_ref(),
                        &image,
                    )
                    .await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "cluster_connect_registry" => match args.req_str("cluster") {
                Ok(cluster) => {
                    let r = async {
                        crate::commands::kind_registry::ensure_registry_core(state).await?;
                        crate::commands::kind_registry::wire_cluster_core(state, &cluster).await
                    }
                    .await;
                    done_unit(r)
                }
                Err(e) => fail(e.to_string()),
            },
            // ------------------------------------------- phase 3–5 cluster tools
            "portforward_list" => match args.opt_str("cluster") {
                Ok(c) => ok(json!(crate::commands::kind_portforward::list_port_forwards_core(c.as_deref()))),
                Err(e) => fail(e.to_string()),
            },
            "portforward_start" => match camel_args::<crate::commands::kind_portforward::ForwardSpec>(args) {
                Ok(spec) => done(crate::commands::kind_portforward::start_port_forward_core(self.state.clone(), spec).await),
                Err(e) => fail(e),
            },
            "portforward_stop" => match (args.req_str("id"), args.bool_or("forget", false)) {
                (Ok(id), Ok(forget)) => done_unit(
                    crate::commands::kind_portforward::stop_port_forward_core(&id, forget),
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "addon_list" => match args.req_str("cluster") {
                Ok(c) => done(crate::commands::kind_addons::list_cluster_addons_core(state, &c).await),
                Err(e) => fail(e.to_string()),
            },
            "addon_install" | "addon_uninstall" => match (args.req_str("cluster"), args.req_str("addon")) {
                (Ok(c), Ok(a)) => done_unit(
                    crate::commands::kind_addons::addon_op_wait(state, self.app_ref(), &c, &a, spec.name == "addon_install").await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "dashboard_token" => match args.req_str("cluster") {
                Ok(c) => done(crate::commands::kind_addons::dashboard_token_core(state, &c).await),
                Err(e) => fail(e.to_string()),
            },
            "ingress_list" => match args.req_str("cluster") {
                Ok(c) => done(crate::commands::kind_addons::list_cluster_ingresses_core(state, &c).await),
                Err(e) => fail(e.to_string()),
            },
            "ingress_expose" => match (
                args.req_str("cluster"),
                args.req_str("host"),
                args.bool_or("expose", true),
            ) {
                (Ok(c), Ok(h), Ok(expose)) => done_unit(
                    crate::commands::kind_addons::expose_ingress_host_core(state, &c, &h, expose)
                        .await,
                ),
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
            },
            "cluster_link_service" => match camel_args::<crate::commands::kind_links::LinkRequest>(args) {
                Ok(req) => done(crate::commands::kind_links::link_cluster_service_core(state, req).await),
                Err(e) => fail(e),
            },
            "cluster_service_links" => match args.req_str("cluster") {
                Ok(c) => done(crate::commands::kind_links::list_service_links_core(state, &c).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_unlink_service" | "cluster_check_link" => {
                match (args.req_str("cluster"), args.req_str("namespace"), args.req_str("name")) {
                    (Ok(c), Ok(ns), Ok(n)) => {
                        if spec.name == "cluster_unlink_service" {
                            done_unit(crate::commands::kind_links::unlink_cluster_service_core(state, &c, &ns, &n).await)
                        } else {
                            done(crate::commands::kind_links::check_service_link_core(state, &c, &ns, &n).await)
                        }
                    }
                    (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
                }
            }
            "helm_list" => match args.req_str("cluster") {
                Ok(c) => done(crate::commands::kind_helm::helm_list_releases_core(state, &c).await),
                Err(e) => fail(e.to_string()),
            },
            "helm_release" => match (args.req_str("cluster"), args.req_str("namespace"), args.req_str("name")) {
                (Ok(c), Ok(ns), Ok(n)) => done(
                    crate::commands::kind_helm::helm_release_detail_core(state, &c, &ns, &n)
                        .await
                        .map(|mut d| {
                            d.values = truncate_tail(d.values, MAX_TOOL_TEXT);
                            d.all_values = truncate_tail(d.all_values, MAX_TOOL_TEXT);
                            d.manifest = truncate_tail(d.manifest, MAX_TOOL_TEXT);
                            d.notes = truncate_tail(d.notes, MAX_TOOL_TEXT);
                            d
                        }),
                ),
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
            },
            "helm_install" => match camel_args::<crate::commands::kind_helm::HelmInstallRequest>(args) {
                Ok(req) => done(crate::commands::kind_helm::helm_install_core(state, req).await),
                Err(e) => fail(e),
            },
            "helm_rollback" => match (
                args.req_str("cluster"),
                args.req_str("namespace"),
                args.req_str("name"),
                args.req_u32("revision"),
            ) {
                (Ok(c), Ok(ns), Ok(n), Ok(r)) => done_unit(
                    crate::commands::kind_helm::helm_rollback_core(state, &c, &ns, &n, r).await,
                ),
                (Err(e), _, _, _) | (_, Err(e), _, _) | (_, _, Err(e), _) | (_, _, _, Err(e)) => fail(e.to_string()),
            },
            "helm_uninstall" => match (args.req_str("cluster"), args.req_str("namespace"), args.req_str("name")) {
                (Ok(c), Ok(ns), Ok(n)) => done_unit(crate::commands::kind_helm::helm_uninstall_core(state, &c, &ns, &n).await),
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
            },
            "helm_repo_list" => done(crate::commands::kind_helm::helm_repo_list().await),
            "helm_repo_add" => match (args.req_str("name"), args.req_str("url")) {
                (Ok(n), Ok(u)) => done_unit(crate::commands::kind_helm::helm_repo_add_core(&n, &u).await),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "helm_repo_remove" => match args.req_str("name") {
                Ok(n) => done_unit(crate::commands::kind_helm::helm_repo_remove(n).await),
                Err(e) => fail(e.to_string()),
            },
            "helm_repo_update" => done(crate::commands::kind_helm::helm_repo_update().await),
            "helm_search" => match (args.opt_str("query"), args.bool_or("versions", false)) {
                (Ok(q), Ok(versions)) => done(
                    crate::commands::kind_helm::helm_search_core(
                        q.as_deref().unwrap_or(""),
                        versions,
                    )
                    .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "helm_show_values" => match (args.req_str("chart"), args.opt_str("version")) {
                (Ok(c), Ok(v)) => done(
                    crate::commands::kind_helm::helm_show_values(c, v)
                        .await
                        .map(|text| truncate_tail(text, MAX_TOOL_TEXT)),
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "cluster_snapshot_list" => match args.opt_str("cluster") {
                Ok(c) => done(crate::commands::kind_snapshots::list_cluster_snapshots_core(c.as_deref())),
                Err(e) => fail(e.to_string()),
            },
            "cluster_snapshot_create" => match (args.req_str("cluster"), args.opt_str("note")) {
                (Ok(c), Ok(note)) => done(
                    crate::commands::kind_snapshots::create_cluster_snapshot_core(state, self.app_ref(), &c, note).await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "cluster_snapshot_delete" => match (args.req_str("cluster"), args.req_str("id")) {
                (Ok(c), Ok(id)) => done_unit(crate::commands::kind_snapshots::delete_cluster_snapshot_core(state, &c, &id).await),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "cluster_snapshot_restore" | "cluster_clone" => {
                let new_name = if spec.name == "cluster_clone" { args.req_str("new_name").map(Some) } else { Ok(None) };
                match (args.req_str("cluster"), args.req_str("id"), new_name) {
                    (Ok(cluster), Ok(id), Ok(new_name)) => done(
                        crate::commands::kind_snapshots::restore_cluster_snapshot_core(
                            state,
                            self.app_ref(),
                            crate::commands::kind_snapshots::RestoreRequest { cluster, id, new_name },
                        )
                        .await,
                    ),
                    (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
                }
            }
            "cluster_alerts" => match args.opt_str("cluster") {
                Ok(c) => ok(json!(crate::commands::kind_watch::scan_cluster_alerts(state, c.as_deref()).await)),
                Err(e) => fail(e.to_string()),
            },
            "cluster_history" => match (args.req_str("cluster"), args.opt_str("range")) {
                (Ok(c), Ok(r)) => done(crate::commands::kind_watch::cluster_history_core(&c, r.as_deref().unwrap_or("1h"))),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "cluster_delete" => match args.req_str("name") {
                Ok(name) => {
                    done_unit(kind::delete_kind_cluster_core(state, self.app_ref(), name).await)
                }
                Err(e) => fail(e.to_string()),
            },
            "cluster_start" | "cluster_stop" => match args.req_str("name") {
                Ok(name) => {
                    let start = spec.name == "cluster_start";
                    done_unit(kind::set_cluster_power(self.app_ref(), state, &name, start).await)
                }
                Err(e) => fail(e.to_string()),
            },
            "cluster_kubeconfig" => match args.req_str("name") {
                Ok(name) => done(kind::get_kind_kubeconfig_core(state, name).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_load_image" => match (args.req_str("cluster"), args.req_str("image")) {
                (Ok(cluster), Ok(image)) => done_unit(
                    kind::load_image_to_cluster_core(state, self.app_ref(), cluster, image).await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "cluster_nodes" => match args.req_str("cluster") {
                Ok(cluster) => done(kind::get_cluster_nodes_core(state, cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_pods" => match (args.req_str("cluster"), args.opt_str("namespace")) {
                (Ok(cluster), Ok(namespace)) => {
                    done(kind::get_cluster_pods_core(state, cluster, namespace).await)
                }
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "cluster_events" => match args.req_str("cluster") {
                Ok(cluster) => done(kind::get_cluster_events_core(state, cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_deployments" | "cluster_statefulsets" | "cluster_daemonsets" => {
                let want = match spec.name {
                    "cluster_deployments" => "Deployment",
                    "cluster_statefulsets" => "StatefulSet",
                    _ => "DaemonSet",
                };
                match args.req_str("cluster") {
                    Ok(cluster) => done(
                        kind::get_cluster_workloads_core(state, cluster)
                            .await
                            .map(|ws| {
                                ws.into_iter()
                                    .filter(|w| w.kind.eq_ignore_ascii_case(want))
                                    .collect::<Vec<_>>()
                            }),
                    ),
                    Err(e) => fail(e.to_string()),
                }
            }
            "cluster_jobs" | "cluster_cronjobs" => {
                let resource = if spec.name == "cluster_jobs" {
                    "jobs"
                } else {
                    "cronjobs"
                };
                match args.req_str("cluster") {
                    Ok(cluster) => {
                        done(kind::get_cluster_jobs_core(state, cluster, resource).await)
                    }
                    Err(e) => fail(e.to_string()),
                }
            }
            "cluster_services" => match args.req_str("cluster") {
                Ok(cluster) => done(kind::get_cluster_services_core(state, cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_namespaces" => match args.req_str("cluster") {
                Ok(cluster) => done(kind::get_cluster_namespaces_core(state, cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_ingresses" => match args.req_str("cluster") {
                Ok(cluster) => done(kind::get_cluster_ingresses_core(state, cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_pvcs" => match args.req_str("cluster") {
                Ok(cluster) => done(kind::get_cluster_pvcs_core(state, cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_pvs" => match args.req_str("cluster") {
                Ok(cluster) => done(kind::get_cluster_pvs_core(state, cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_config_resources" => {
                match (
                    args.req_str("cluster"),
                    args.bool_or("include_secrets", false),
                ) {
                    (Ok(cluster), Ok(include_secrets)) => done(
                        kind::get_cluster_config_resources_core(
                            state,
                            cluster,
                            Some(include_secrets),
                        )
                        .await,
                    ),
                    (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
                }
            }
            "cluster_summary" => match args.req_str("cluster") {
                Ok(cluster) => done(kind::get_cluster_summary_core(state, cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_metrics" => match args.req_str("cluster") {
                Ok(cluster) => done(kind::get_cluster_metrics_core(state, cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_metrics_server_status" => match args.req_str("cluster") {
                Ok(cluster) => done(kind::metrics_server_status_core(state, cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_install_metrics_server" => match args.req_str("cluster") {
                Ok(cluster) => done(kind::install_metrics_server_core(state, cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_pod_logs" => {
                match (
                    args.req_str("cluster"),
                    args.req_str("namespace"),
                    args.req_str("pod"),
                    args.opt_str("container"),
                    args.opt_u32("tail"),
                ) {
                    (Ok(cluster), Ok(namespace), Ok(pod), Ok(container), Ok(tail)) => done(
                        kind::get_pod_logs_core(
                            state,
                            cluster,
                            namespace,
                            pod,
                            tail,
                            container.as_deref(),
                        )
                        .await
                        .map(|logs| truncate_tail(logs, MAX_TOOL_TEXT)),
                    ),
                    (Err(e), _, _, _, _)
                    | (_, Err(e), _, _, _)
                    | (_, _, Err(e), _, _)
                    | (_, _, _, Err(e), _)
                    | (_, _, _, _, Err(e)) => fail(e.to_string()),
                }
            }
            "cluster_delete_workload" | "cluster_restart_workload" => {
                match (
                    args.req_str("cluster"),
                    args.req_str("kind"),
                    args.req_str("namespace"),
                    args.req_str("name"),
                ) {
                    (Ok(cluster), Ok(kind_name), Ok(namespace), Ok(name)) => {
                        if spec.name == "cluster_delete_workload" {
                            done_unit(
                                kind::delete_k8s_resource_core(
                                    state,
                                    cluster,
                                    kind_name,
                                    Some(namespace),
                                    name,
                                )
                                .await,
                            )
                        } else {
                            done_unit(
                                kind::restart_workload_core(
                                    state, cluster, kind_name, namespace, name,
                                )
                                .await,
                            )
                        }
                    }
                    (Err(e), _, _, _)
                    | (_, Err(e), _, _)
                    | (_, _, Err(e), _)
                    | (_, _, _, Err(e)) => fail(e.to_string()),
                }
            }
            "cluster_scale_workload" => {
                let replicas = args
                    .req_u32("replicas")
                    .map_err(|e| McpError::invalid_params(e.to_string(), None))?;
                match (
                    args.req_str("cluster"),
                    args.req_str("kind"),
                    args.req_str("namespace"),
                    args.req_str("name"),
                ) {
                    (Ok(cluster), Ok(kind), Ok(namespace), Ok(name)) => done_unit(
                        kind::scale_workload_core(
                            state,
                            cluster,
                            kind,
                            namespace,
                            name,
                            replicas,
                        )
                        .await,
                    ),
                    (Err(e), _, _, _)
                    | (_, Err(e), _, _)
                    | (_, _, Err(e), _)
                    | (_, _, _, Err(e)) => fail(e.to_string()),
                }
            }
            "cluster_delete_pod" => {
                match (
                    args.req_str("cluster"),
                    args.req_str("namespace"),
                    args.req_str("pod"),
                ) {
                    (Ok(cluster), Ok(namespace), Ok(pod)) => {
                        done_unit(kind::delete_pod_core(state, cluster, namespace, pod, None).await)
                    }
                    (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
                }
            }
            "cluster_create_namespace" => match (args.req_str("cluster"), args.req_str("name")) {
                (Ok(cluster), Ok(name)) => {
                    done_unit(kind::create_namespace_core(state, cluster, name).await)
                }
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "cluster_drain_node" => match (args.req_str("cluster"), args.req_str("node")) {
                (Ok(cluster), Ok(node)) => done(kind::drain_node_core(state, cluster, node).await),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "cluster_set_node_schedulable" => match (
                args.req_str("cluster"),
                args.req_str("node"),
                args.req_bool("schedulable"),
            ) {
                (Ok(cluster), Ok(node), Ok(schedulable)) => done_unit(
                    kind::set_node_schedulable_core(state, cluster, node, schedulable).await,
                ),
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => fail(e.to_string()),
            },
            "cluster_apply_yaml" => match (args.req_str("cluster"), args.req_str("yaml")) {
                (Ok(cluster), Ok(yaml)) => match check_yaml_size(&yaml, "manifest YAML") {
                    Ok(()) => {
                        done(kind_access::apply_cluster_yaml_core(state, &cluster, &yaml).await)
                    }
                    Err(e) => fail(e),
                },
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "cluster_diff_yaml" => match (args.req_str("cluster"), args.req_str("yaml")) {
                (Ok(cluster), Ok(yaml)) => match check_yaml_size(&yaml, "manifest YAML") {
                    Ok(()) => {
                        done(kind_access::diff_cluster_yaml_core(state, &cluster, &yaml).await)
                    }
                    Err(e) => fail(e),
                },
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "cluster_selector_logs" => {
                let parsed = (|| -> Result<_, crate::mcp::args::ArgError> {
                    Ok((
                        args.req_str("cluster")?,
                        args.req_str("namespace")?,
                        args.opt_str("selector")?,
                        args.opt_str("workload_kind")?.zip(args.opt_str("workload_name")?),
                        args.opt_u32("tail")?,
                        args.opt_str("since_time")?,
                    ))
                })();
                match parsed {
                    Ok((cluster, ns, selector, workload, tail, since)) => done(
                        kind_access::get_selector_logs_core(
                            state, &cluster, &ns, selector, workload, tail, since,
                        )
                        .await
                        .map(|mut res| {
                            res.lines = truncate_tail(res.lines, MAX_TOOL_TEXT);
                            res
                        }),
                    ),
                    Err(e) => fail(e.to_string()),
                }
            }
            "cluster_access" => match args.req_str("cluster") {
                Ok(cluster) => done(kind_access::get_cluster_access_core(state, &cluster).await),
                Err(e) => fail(e.to_string()),
            },
            "cluster_export_kubeconfig_to_host" => match args.req_str("cluster") {
                Ok(cluster) => {
                    done(kind_access::export_kubeconfig_to_host_core(state, &cluster).await)
                }
                Err(e) => fail(e.to_string()),
            },
            "cluster_remove_kubeconfig_from_host" => match args.req_str("cluster") {
                Ok(cluster) => {
                    done(kind_access::remove_kubeconfig_from_host_core(state, &cluster).await)
                }
                Err(e) => fail(e.to_string()),
            },
            "cluster_get_cluster_prefs" => match args.req_str("cluster") {
                Ok(cluster) => ok(json!(kind::get_cluster_prefs_core(state, &cluster).await)),
                Err(e) => fail(e.to_string()),
            },
            "cluster_set_cluster_prefs" => {
                match (args.req_str("cluster"), args.opt_value("prefs")) {
                    (Ok(cluster), Some(v)) => match serde_json::from_value(v) {
                        Ok(prefs) => {
                            done_unit(kind::set_cluster_prefs_core(state, &cluster, prefs).await)
                        }
                        Err(e) => fail(format!("argument 'prefs' is not a prefs object: {e}")),
                    },
                    (Err(e), _) => fail(e.to_string()),
                    (_, None) => fail("missing required argument 'prefs'"),
                }
            }

            // ------------------------------------------------ endpoints
            "endpoint_list" => done(self.list_endpoints().await),
            "endpoint_get_active" => done(self.active_endpoint().await),
            "endpoint_test" => match args.opt_value("endpoint") {
                Some(v) => match serde_json::from_value::<EndpointInput>(v) {
                    Ok(ep) => done(crate::commands::endpoints::test_endpoint(ep).await),
                    Err(e) => fail(format!(
                        "argument 'endpoint' is not an endpoint object: {e}"
                    )),
                },
                None => fail("missing required argument 'endpoint'"),
            },
            "endpoint_save" => match args.opt_value("endpoint") {
                Some(v) => match serde_json::from_value::<EndpointInput>(v) {
                    Ok(ep) => done_unit(self.save_endpoint(ep).await),
                    Err(e) => fail(format!(
                        "argument 'endpoint' is not an endpoint object: {e}"
                    )),
                },
                None => fail("missing required argument 'endpoint'"),
            },
            "endpoint_set_active" => match args.req_str("id") {
                Ok(id) => done_unit(self.set_active_endpoint(id).await),
                Err(e) => fail(e.to_string()),
            },
            "endpoint_remove" => match args.req_str("id") {
                Ok(id) => done_unit(self.remove_endpoint(&id).await),
                Err(e) => fail(e.to_string()),
            },

            // ------------------------------------------------ registries
            "registry_list" => done(self.list_registries().await),
            "registry_test" => match args.opt_value("input") {
                Some(v) => match serde_json::from_value::<crate::commands::registries::RegistryInput>(v) {
                    Ok(input) => done(
                        crate::commands::registries::test_registry_auth_core(&self.state, input)
                            .await,
                    ),
                    Err(e) => fail(format!("argument 'input' is not a registry login: {e}")),
                },
                None => fail("missing required argument 'input'"),
            },
            "registry_save" => match args.opt_value("input") {
                Some(v) => match serde_json::from_value(v) {
                    Ok(input) => done_unit(self.save_registry(input).await),
                    Err(e) => fail(format!("argument 'input' is not a registry login: {e}")),
                },
                None => fail("missing required argument 'input'"),
            },
            "registry_set_default" => match args.opt_str("id") {
                Ok(id) => done_unit(self.set_default_registry(id.unwrap_or_default()).await),
                Err(e) => fail(e.to_string()),
            },
            "registry_remove" => match args.req_str("id") {
                Ok(id) => done_unit(self.remove_registry(&id).await),
                Err(e) => fail(e.to_string()),
            },

            // ------------------------------------------------ storage / system
            "storage_check_path" => match args.req_str("path") {
                Ok(path) => {
                    done(crate::commands::system::check_data_root_path_core(state, path).await)
                }
                Err(e) => fail(e.to_string()),
            },
            "storage_migrate_data_root" => match (
                args.req_str("target_path"),
                args.bool_or("move_data", true),
                args.bool_or("clear_old", false),
                args.bool_or("confirm_clear_old", false),
            ) {
                // Deleting the old data root is irreversible, so an agent has to
                // say so explicitly; a bare clear_old is refused.
                (Ok(_), Ok(_), Ok(true), Ok(false)) => fail(
                    "clear_old deletes the old data root permanently; pass confirm_clear_old=true to allow it"
                        .to_string(),
                ),
                (Ok(target_path), Ok(move_data), Ok(clear_old), Ok(_)) => done_unit(
                    crate::commands::system::migrate_data_root_core(
                        state,
                        target_path,
                        move_data,
                        clear_old,
                    )
                    .await,
                ),
                (Err(e), _, _, _)
                | (_, Err(e), _, _)
                | (_, _, Err(e), _)
                | (_, _, _, Err(e)) => fail(e.to_string()),
            },
            "system_prune" => done(self.prune_system().await),

            other => fail(format!(
                "tool '{other}' is advertised but has no handler — this is a bug in \
                 hsx2dock; please report it"
            )),
        };
        Ok(result)
    }
}

// ==================== helpers ====================
//
// Each of these is the MCP-side body of one or more Tauri commands. Where the
// command has real logic it lives in a `*_core` in `commands::*` and both
// sides call it; what is repeated here is the one-or-two-line glue.

impl McpServer {
    async fn engine_info(&self) -> Result<Option<crate::docker::models::EngineInfo>, String> {
        let client = match self.state.get_client().await {
            Ok(c) => c,
            Err(_) => return Ok(None),
        };
        Ok(client.engine_info().await.ok())
    }

    async fn disk_usage(&self) -> Result<crate::docker::models::DfReport, String> {
        crate::commands::system::disk_usage_core(&self.state, false).await
    }

    async fn prune_system(&self) -> Result<u64, String> {
        let client = self.state.get_client().await?;
        client.system_prune().await.map_err(|e| e.to_string())
    }

    /// Mirrors `commands::system::toggle_engine`, including the resource-limit
    /// pass after a start so an agent-started engine obeys the saved caps.
    /// `want`: `Some(true)` start, `Some(false)` stop, `None` toggle.
    async fn set_engine_running(&self, want: Option<bool>) -> Result<DaemonState, String> {
        let state = &self.state;
        state.engine_control_guard().await?;
        let _lifecycle = crate::runtime::claim_engine_lifecycle()?;
        let current = state.daemon_state();
        let running = current == DaemonState::Running;
        if want == Some(running) {
            return Ok(current);
        }
        match current {
            DaemonState::Running => {
                let engine = state.engine.clone();
                crate::runtime::engine_op(move || engine.stop())
                    .await?
                    .map_err(|e| e.to_string())?;
                state.invalidate_client();
                Ok(state.daemon_state())
            }
            DaemonState::Stopped | DaemonState::NotInstalled => {
                let engine = state.engine.clone();
                crate::runtime::engine_op(move || engine.start())
                    .await?
                    .map_err(|e| e.to_string())?;
                let _ = state.get_client().await;
                if let Err(e) = crate::commands::system::apply_engine_limits_now(state).await {
                    tracing::warn!("could not apply engine resource limits: {e}");
                }
                Ok(state.daemon_state())
            }
            other => Ok(other),
        }
    }

    fn diagnose(&self) -> crate::docker::doctor::EngineDoctorReport {
        crate::docker::doctor::diagnose(&self.state.engine.paths())
    }

    /// Same selection rules as `commands::system::repair_engine`: `None` or an
    /// empty list means every auto-repairable check.
    fn repair(&self, check_ids: Option<Vec<String>>) -> crate::docker::doctor::RepairReport {
        let auto = crate::docker::doctor::auto_repairable();
        let ids: Vec<&str> = match check_ids.as_deref() {
            Some(requested) if !requested.is_empty() => {
                requested.iter().map(String::as_str).collect()
            }
            _ => auto,
        };
        let report = crate::docker::doctor::repair(&self.state.engine.paths(), &ids);
        for (id, reason) in &report.failed {
            tracing::warn!("engine repair failed for {id}: {reason}");
        }
        report
    }

    /// The saved config with registry secrets reduced to `has_password`.
    async fn app_config(&self) -> Value {
        let cfg = self.state.config.read().await;
        let mut value = serde_json::to_value(&*cfg).unwrap_or_else(|_| json!({}));
        if let Some(obj) = value.as_object_mut() {
            let logins: Vec<Value> = cfg
                .registries
                .iter()
                .map(|r| {
                    json!({
                        "id": r.id,
                        "name": r.name,
                        "host": r.host,
                        "username": r.username,
                        "insecure": r.insecure,
                        "allow_http": r.allow_http,
                        "has_password": !r.auth.is_empty(),
                    })
                })
                .collect();
            obj.insert("registries".into(), Value::Array(logins));
        }
        value
    }

    /// Saves through the same core the Settings page uses, so an agent write
    /// cannot skip the autostart entry, the data-root sync, the shim refresh or
    /// the engine-limits pass — and so the two paths cannot drift apart.
    ///
    /// The MCP settings are the one exception: they are kept as they are. An
    /// agent must not be able to switch off read-only mode, move the listener
    /// or turn it off under its own feet — those stay the user's call in the app.
    /// Applies the keys of `patch` to the live config, under the config lock
    /// (see `patch_app_config_core`). Fields that dedicated commands own, or
    /// that decide what an agent may do, are refused, not silently dropped.
    async fn patch_config(&self, patch: Value) -> Result<(), String> {
        let Value::Object(map) = patch else {
            return Err("argument 'config' must be an object".into());
        };
        if let Some(key) = AGENT_LOCKED_CONFIG_KEYS.iter().find(|k| map.contains_key(**k)) {
            return Err(format!(
                "'{key}' is managed by the app and cannot be changed through engine_set_config"
            ));
        }
        // The stdio server is its own process; pick up what the user changed
        // in the app before merging into its copy.
        self.sync_mcp_settings_from_disk().await;
        crate::commands::system::patch_app_config_core(&self.state, map).await
    }

    /// In standalone stdio mode (`!self.shared_state && self.app.is_none()`),
    /// reloads `AppConfig` from disk only when `config.toml`'s `(modified, len)`
    /// changed so GUI updates are picked up without re-parsing on every call.
    async fn sync_from_disk_if_stdio(&self) {
        if self.shared_state || self.app.is_some() {
            return;
        }
        type ConfigStat = (Option<std::time::SystemTime>, u64);
        static STDIO_CONFIG_STAT: std::sync::Mutex<Option<(usize, PathBuf, ConfigStat)>> =
            std::sync::Mutex::new(None);

        let Some(path) = AppConfig::config_path() else {
            return;
        };
        let Ok(meta) = tokio::fs::metadata(&path).await else {
            return;
        };
        let stat: ConfigStat = (meta.modified().ok(), meta.len());
        let state_id = Arc::as_ptr(&self.state) as usize;
        if STDIO_CONFIG_STAT
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|(id, p, s)| *id == state_id && p == &path && *s == stat)
        {
            return;
        }
        let Ok(disk) = AppConfig::load_from(&path).await else {
            return;
        };
        let endpoint_changed = {
            let mut cfg = self.state.config.write().await;
            let changed = cfg.active_endpoint != disk.active_endpoint
                || cfg.endpoints != disk.endpoints;
            if cfg.cli_mode != disk.cli_mode {
                crate::docker::engine::set_cli_mode(&disk.cli_mode);
            }
            if cfg.registries != disk.registries {
                crate::docker::engine::set_insecure_registries(
                    crate::commands::registries::insecure_registry_hosts(&disk.registries),
                );
            }
            self.state.set_close_to_tray(disk.close_to_tray);
            *cfg = disk;
            changed
        };
        *STDIO_CONFIG_STAT.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((state_id, path, stat));
        if endpoint_changed {
            self.state.invalidate_client();
        }
    }

    fn builder_dir() -> PathBuf {
        dirs::data_dir()
            .unwrap_or_else(|| PathBuf::from("/tmp"))
            .join(crate::migrate::APP_DIR)
            .join("builder")
    }

    async fn load_builder_projects(
        &self,
    ) -> Result<Vec<crate::commands::builder::BuildProject>, String> {
        if self.app.is_none() {
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct DiskBuilderState {
                projects: Vec<crate::commands::builder::BuildProject>,
            }
            let path = Self::builder_dir().join("state.json");
            if let Ok(bytes) = tokio::fs::read(&path).await {
                if let Ok(mut parsed) = serde_json::from_slice::<DiskBuilderState>(&bytes) {
                    parsed
                        .projects
                        .sort_by_key(|p| p.name.to_lowercase());
                    return Ok(parsed.projects);
                }
            }
        }
        crate::commands::builder::builder_list_projects().await
    }

    async fn find_builder_project(
        &self,
        key: &str,
    ) -> Option<crate::commands::builder::BuildProject> {
        if self.app.is_none() {
            if let Ok(projects) = self.load_builder_projects().await {
                return projects
                    .iter()
                    .find(|p| p.id == key)
                    .or_else(|| {
                        projects
                            .iter()
                            .find(|p| p.name.eq_ignore_ascii_case(key))
                    })
                    .cloned();
            }
        }
        crate::commands::builder::find_project(key)
    }

    async fn load_builder_runs(
        &self,
        project_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<crate::commands::builder::BuildRun>, String> {
        if self.app.is_none() {
            let mut out = Vec::new();
            if let Ok(status) = crate::commands::builder::status_core(self.state.clone()).await {
                let mut active: Vec<_> = status
                    .active
                    .into_iter()
                    .filter(|r| project_id.is_none_or(|p| r.project_id == p))
                    .collect();
                active.sort_by_key(|r| std::cmp::Reverse(r.queued_at));
                out.extend(active);
            }
            let path = Self::builder_dir().join("runs.json");
            if let Ok(bytes) = tokio::fs::read(&path).await {
                if let Ok(history) =
                    serde_json::from_slice::<Vec<crate::commands::builder::BuildRun>>(&bytes)
                {
                    for r in history {
                        if project_id.is_none_or(|p| r.project_id == p)
                            && !out.iter().any(|a| a.id == r.id)
                        {
                            out.push(r);
                        }
                    }
                    out.truncate(limit.max(1));
                    return Ok(out);
                }
            }
        }
        crate::commands::builder::builder_list_runs(
            project_id.map(str::to_string),
            Some(limit),
        )
        .await
    }

    /// Syncs MCP settings from disk in standalone stdio mode; HTTP mode shares
    /// `AppState` with the GUI and already has live settings.
    async fn sync_mcp_settings_from_disk(&self) {
        if !self.shared_state && self.app.is_none() {
            self.sync_from_disk_if_stdio().await;
        }
    }

    /// Read-only mode as currently configured.
    async fn read_only_mode(&self) -> bool {
        if !self.shared_state && self.app.is_none() {
            self.sync_from_disk_if_stdio().await;
        }
        self.state.config.read().await.mcp_read_only
    }

    async fn cli_bridge_status(&self) -> crate::commands::system::CliBridgeStatus {
        let config = self.state.config.read().await;
        let engine_socket = &self.state.engine.paths().socket;
        let link_state = crate::docker::cli_bridge::xdg_symlink_state(engine_socket);
        crate::commands::system::CliBridgeStatus {
            enabled: config.cli_bridge_enabled,
            link_state,
        }
    }

    async fn set_cli_bridge(
        &self,
        enabled: bool,
    ) -> Result<crate::commands::system::CliBridgeStatus, String> {
        self.state
            .update_config(|config| {
                config.cli_bridge_enabled = enabled;
                Ok(())
            })
            .await?;
        let link_state = crate::commands::system::apply_cli_bridge(&self.state).await;
        let config = self.state.config.read().await;
        Ok(crate::commands::system::CliBridgeStatus {
            enabled: config.cli_bridge_enabled,
            link_state,
        })
    }

    async fn apply_resource_limits(&self) -> Result<String, String> {
        crate::commands::system::apply_engine_limits_now(&self.state).await
    }

    async fn list_containers(
        &self,
        all: bool,
    ) -> Result<Vec<crate::docker::models::ContainerItem>, String> {
        let client = self.state.get_client().await?;
        client.list_containers(all).await.map_err(|e| e.to_string())
    }

    /// Runs `f` with the `id` argument, returning its result as a tool result.
    async fn with_id<F, Fut, T>(&self, args: &Args, f: F) -> CallToolResult
    where
        F: FnOnce(String) -> Fut,
        Fut: std::future::Future<Output = Result<T, String>>,
        T: serde::Serialize,
    {
        match args.req_str("id") {
            Ok(id) => done(f(id).await),
            Err(e) => fail(e.to_string()),
        }
    }

    async fn container_logs(&self, id: &str, tail: usize) -> Result<String, String> {
        let client = self.state.get_client().await?;
        client
            .container_logs_capped(id, &tail.to_string(), false, None, MAX_MCP_LOG_BYTES)
            .await
            .map(|logs| truncate_tail(logs, MAX_TOOL_TEXT))
            .map_err(|e| e.to_string())
    }

    async fn container_sizes(&self) -> Result<std::collections::HashMap<String, u64>, String> {
        let client = self.state.get_client().await?;
        client.container_sizes().await.map_err(|e| e.to_string())
    }

    async fn container_power(&self, tool: &str, args: &Args) -> CallToolResult {
        let id = match args.req_str("id") {
            Ok(id) => id,
            Err(e) => return fail(e.to_string()),
        };
        let client = match self.state.get_client().await {
            Ok(c) => c,
            Err(e) => return fail(e),
        };
        let result = match tool {
            "container_start" => client.start_container(&id).await,
            "container_stop" => client.stop_container(&id).await,
            "container_restart" => client.restart_container(&id).await,
            "container_pause" => client.pause_container(&id).await,
            _ => client.unpause_container(&id).await,
        };
        done_unit(result.map_err(|e| e.to_string()))
    }

    async fn rename_container(&self, args: &Args) -> CallToolResult {
        let (id, new_name) = match (args.req_str("id"), args.req_str("new_name")) {
            (Ok(id), Ok(name)) => (id, name),
            (Err(e), _) | (_, Err(e)) => return fail(e.to_string()),
        };
        done_unit(
            crate::commands::containers::rename_container_core(&self.state, &id, &new_name).await,
        )
    }

    async fn remove_container(&self, id: &str, force: bool) -> Result<(), String> {
        crate::commands::containers::remove_container_core(&self.state, id, force).await
    }

    async fn run_container(&self, config: RunConfig) -> Result<String, String> {
        config.validate().map_err(|e| e.to_string())?;
        let client = self.state.get_client().await?;
        client
            .create_container(&config, true)
            .await
            .map_err(|e| e.to_string())
    }

    async fn update_limits(&self, id: &str, limits: &ResourceLimits) -> Result<(), String> {
        let client = self.state.get_client().await?;
        client
            .update_container_limits(id, limits)
            .await
            .map_err(|e| e.to_string())
    }

    async fn exec(&self, id: &str, cmd: Vec<String>) -> CallToolResult {
        let client = match self.state.get_client().await {
            Ok(c) => c,
            Err(e) => return fail(e),
        };
        match client.exec_capture(id, cmd).await {
            Ok(out) => ok(json!({ "output": truncate_tail(out, MAX_TOOL_TEXT) })),
            Err(e) => fail(format!("{e:#}")),
        }
    }

    async fn prune_containers(&self) -> Result<u64, String> {
        let client = self.state.get_client().await?;
        client.prune_containers().await.map_err(|e| e.to_string())
    }

    async fn groups(&self) -> Vec<crate::config::ContainerGroup> {
        self.state.config.read().await.container_groups.clone()
    }

    async fn save_groups(&self, groups: Vec<crate::config::ContainerGroup>) -> Result<(), String> {
        crate::commands::groups::save_container_groups_core(&self.state, groups).await
    }

    async fn set_group_power(&self, id: &str, start: bool) -> Result<String, String> {
        if start {
            crate::commands::groups::start_container_group_core(&self.state, id).await
        } else {
            crate::commands::groups::stop_container_group_core(&self.state, id).await
        }
    }

    async fn list_images(&self) -> Result<Vec<crate::docker::models::ImageItem>, String> {
        let client = self.state.get_client().await?;
        let configured = {
            let cfg = self.state.config.read().await;
            cfg.kind_default_image.clone()
        };
        let configured = Some(configured.as_str()).filter(|s| !s.is_empty());
        client
            .list_images_visible(configured)
            .await
            .map_err(|e| e.to_string())
    }

    async fn image_history(
        &self,
        name: &str,
    ) -> Result<Vec<crate::docker::models::ImageHistoryEntry>, String> {
        let client = self.state.get_client().await?;
        client.image_history(name).await.map_err(|e| e.to_string())
    }

    async fn search_images(&self, term: &str) -> Result<Vec<Value>, String> {
        let client = self.state.get_client().await?;
        let results = client
            .search_images(term)
            .await
            .map_err(|e| e.to_string())?;
        Ok(results
            .into_iter()
            .map(|(name, description, star_count)| {
                json!({ "name": name, "description": description, "star_count": star_count })
            })
            .collect())
    }

    async fn tag_image(&self, id: &str, repo: &str, tag: &str) -> Result<(), String> {
        let client = self.state.get_client().await?;
        client
            .tag_image(id, repo, tag)
            .await
            .map_err(|e| e.to_string())
    }

    fn cancel_build(&self) -> Result<(), String> {
        use std::sync::atomic::Ordering::Relaxed;
        if !self.state.build_running.load(Relaxed) {
            return Err("No build in progress".to_string());
        }
        self.state.build_cancel.store(true, Relaxed);
        Ok(())
    }

    async fn remove_image(&self, id: &str, force: bool) -> Result<(), String> {
        crate::commands::images::remove_image_core(&self.state, id, force).await
    }

    async fn prune_images(&self) -> Result<Value, String> {
        let client = self.state.get_client().await?;
        let (deleted, reclaimed) = client.prune_images().await.map_err(|e| e.to_string())?;
        Ok(json!({ "deleted": deleted, "reclaimed_bytes": reclaimed }))
    }

    async fn create_volume(&self, args: &Args) -> Result<(), String> {
        let name = args.req_str("name").map_err(|e| e.to_string())?;
        let driver = args
            .opt_str("driver")
            .map_err(|e| e.to_string())?
            .filter(|d| !d.trim().is_empty())
            .unwrap_or_else(|| "local".to_string());
        let driver_opts = args.req_str_map("driver_opts").map_err(|e| e.to_string())?;
        let labels = args.req_str_map("labels").map_err(|e| e.to_string())?;
        let client = self.state.get_client().await?;
        client
            .create_volume(&name, &driver, driver_opts, labels)
            .await
            .map_err(|e| e.to_string())
    }

    async fn create_network(&self, args: &Args) -> Result<(), String> {
        let name = args.req_str("name").map_err(|e| e.to_string())?;
        let driver = args
            .opt_str("driver")
            .map_err(|e| e.to_string())?
            .filter(|d| !d.trim().is_empty())
            .unwrap_or_else(|| "bridge".to_string());
        let subnet = args.opt_str("subnet").map_err(|e| e.to_string())?;
        let gateway = args.opt_str("gateway").map_err(|e| e.to_string())?;
        let internal = args.bool_or("internal", false).map_err(|e| e.to_string())?;
        let attachable = args
            .bool_or("attachable", false)
            .map_err(|e| e.to_string())?;
        let labels = args.req_str_map("labels").map_err(|e| e.to_string())?;
        let client = self.state.get_client().await?;
        client
            .create_network(
                &name,
                &driver,
                subnet.as_deref().unwrap_or_default(),
                gateway.as_deref().unwrap_or_default(),
                internal,
                attachable,
                labels,
            )
            .await
            .map_err(|e| e.to_string())
    }

    async fn list_endpoints(&self) -> Result<Vec<crate::docker::models::EndpointStatus>, String> {
        crate::commands::endpoints::list_endpoints_core(&self.state).await
    }

    async fn active_endpoint(
        &self,
    ) -> Result<Option<crate::docker::models::EndpointStatus>, String> {
        crate::commands::endpoints::get_active_endpoint_core(&self.state).await
    }

    async fn save_endpoint(&self, ep: EndpointInput) -> Result<(), String> {
        crate::commands::endpoints::save_endpoint_core(&self.state, ep).await.map(|_| ())
    }

    async fn remove_endpoint(&self, id: &str) -> Result<(), String> {
        crate::commands::endpoints::remove_endpoint_core(&self.state, id).await.map(|_| ())
    }

    /// Same core as the Settings command, so an agent switch also re-points the
    /// CLI bridge and tells the window (`endpoint-changed`).
    async fn set_active_endpoint(&self, id: String) -> Result<(), String> {
        crate::commands::endpoints::set_active_endpoint_core(&self.state, self.app_ref(), id).await
    }

    async fn list_registries(
        &self,
    ) -> Result<Vec<crate::commands::registries::RegistryStatus>, String> {
        crate::commands::registries::list_registries_core(&self.state).await
    }

    async fn save_registry(
        &self,
        input: crate::commands::registries::RegistryInput,
    ) -> Result<(), String> {
        crate::commands::registries::save_registry_auth_core(&self.state, input).await
    }

    async fn set_default_registry(&self, id: String) -> Result<(), String> {
        crate::commands::registries::set_default_registry_core(&self.state, &id).await
    }

    async fn remove_registry(&self, id: &str) -> Result<(), String> {
        crate::commands::registries::remove_registry_auth_core(&self.state, id).await
    }

    /// Resolves one resource URI to its text body.
    ///
    /// Resources mirror the read tools but are pull-based: a client can read
    /// `hsx2dock://containers` without spending a tool call. Errors are turned
    /// into a JSON body rather than `None` so a client that asks for
    /// `hsx2dock://engine/status` while the engine is down gets the reason.
    async fn read_resource_body(&self, uri: &str) -> Option<String> {
        let state = &self.state;
        let to_text = |v: Value| Some(v.to_string());
        let joined = |prefix: &str| {
            let prefix = prefix.to_string();
            move |v: Value| Some(serde_json::json!({ prefix.as_str(): v }).to_string())
        };
        match uri {
            "hsx2dock://guide" => Some(super::INSTRUCTIONS.to_string()),
            "hsx2dock://tool-catalogue" => {
                let tools: Vec<Value> = super::tools::catalogue()
                    .iter()
                    .map(|t| {
                        json!({
                            "name": t.name,
                            "title": t.title,
                            "description": t.description,
                            "access": match t.access {
                                Access::Read => "read",
                                Access::Write => "write",
                                Access::Destructive => "destructive",
                            },
                            "engine_only": t.engine_only,
                            "input_schema": t.input_schema,
                        })
                    })
                    .collect();
                to_text(Value::Array(tools))
            }
            "hsx2dock://engine/status" => to_text(json!({
                "state": state.daemon_state(),
                "installed": state.engine.is_installed(),
                "installed_version": state.engine.installed_version(),
                "socket": state.engine.socket().display().to_string(),
                "socket_live": state.engine.socket_live(),
            })),
            "hsx2dock://engine/doctor" => match state.engine_control_guard().await {
                Ok(()) => to_text(json!(self.diagnose())),
                Err(e) => to_text(json!({ "unavailable": e })),
            },
            // Resources that need a live daemon report *why* they are empty
            // rather than vanishing: a stopped engine must not look like a
            // resource that does not exist, or an agent reads it as a bad URI
            // and gives up instead of starting the engine.
            "hsx2dock://containers" => to_text(unavailable_on_error(
                "containers",
                self.list_containers(true).await,
            )),
            "hsx2dock://images" => {
                to_text(unavailable_on_error("images", self.list_images().await))
            }
            "hsx2dock://volumes" => to_text(unavailable_on_error(
                "volumes",
                crate::commands::volumes::list_volumes_core(state).await,
            )),
            "hsx2dock://networks" => to_text(unavailable_on_error(
                "networks",
                crate::commands::networks::list_networks_core(state).await,
            )),
            "hsx2dock://clusters" => to_text(unavailable_on_error(
                "clusters",
                kind::list_kind_clusters_core(state).await,
            )),
            "hsx2dock://groups" => joined("groups")(json!(self.groups().await)),
            "hsx2dock://config" => Some(self.app_config().await.to_string()),
            "hsx2dock://endpoints" => {
                let active = state.config.read().await.active_endpoint.clone();
                let list = match self.list_endpoints().await {
                    Ok(list) => json!(list),
                    Err(e) => json!({ "error": e }),
                };
                to_text(json!({
                    "active": active.unwrap_or_else(|| "local".to_string()),
                    "endpoints": list,
                }))
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_tail_keeps_the_end_and_says_what_was_dropped() {
        let short = truncate_tail("abc".into(), 10);
        assert_eq!(short, "abc");
        let cut = truncate_tail("0123456789".into(), 4);
        assert!(cut.ends_with("6789"), "{cut}");
        assert!(cut.contains("6 earlier bytes truncated"), "{cut}");
        // Never splits a multi-byte char: 'é' is two bytes.
        let utf8 = truncate_tail("ééééé".into(), 3);
        assert!(utf8.ends_with('é'), "{utf8}");
    }

    fn args_of(v: serde_json::Value) -> Args {
        Args::new(v.as_object().cloned())
    }

    /// Compose tools take a host path; one that points into credentials must
    /// be refused before the tool runs, even when the tool is read-only.
    #[test]
    fn path_arguments_of_compose_tools_are_guarded() {
        let Some(home) = dirs::home_dir() else { return };
        let ssh = home.join(".ssh");
        if !ssh.exists() {
            return;
        }
        let a = args_of(json!({ "file_path": ssh.to_string_lossy() }));
        assert!(agent_path_args_refusal("compose_read_file", &a).is_some());
        assert!(agent_path_args_refusal("compose_env_get", &a).is_some());
        // A tool without a path argument is untouched.
        assert!(agent_path_args_refusal("container_list", &a).is_none());
    }

    #[test]
    fn the_config_patch_refuses_fields_the_agent_must_not_touch() {
        for key in ["mcp_read_only", "registries", "data_root", "endpoints"] {
            assert!(AGENT_LOCKED_CONFIG_KEYS.contains(&key), "{key} must stay locked");
        }
        assert!(!AGENT_LOCKED_CONFIG_KEYS.contains(&"kind_default_nodes"));
    }

    /// A resource whose backing daemon is down must still resolve. Reporting
    /// "no resource at this URI" instead would read as a bad address to an
    /// agent, which then never learns that starting the engine fixes it.
    #[test]
    fn unavailable_on_error_keeps_the_uri_and_names_the_cause() {
        let value = unavailable_on_error::<Vec<String>>("containers", Err("daemon down".into()));
        assert_eq!(value["containers"], json!([]));
        assert_eq!(value["unavailable"], json!("daemon down"));
    }

    #[test]
    fn unavailable_on_error_is_a_plain_list_when_the_call_worked() {
        let value = unavailable_on_error("containers", Ok::<_, String>(vec!["a"]));
        assert_eq!(value["containers"], json!(["a"]));
        assert!(
            value.get("unavailable").is_none(),
            "a working read must not claim to be unavailable"
        );
    }

    /// The guide is markdown and is rendered as such by clients; the rest are
    /// JSON. A single hardcoded mime type in `read_resource` used to make the
    /// guide render as raw JSON.
    #[test]
    fn every_resource_advertises_a_usable_mime_type() {
        for spec in super::super::resources::catalogue() {
            assert!(
                matches!(spec.mime_type, "text/markdown" | "application/json"),
                "{} has unexpected mime type {}",
                spec.uri,
                spec.mime_type
            );
        }
        let guide = super::super::resources::catalogue()
            .into_iter()
            .find(|r| r.uri == "hsx2dock://guide")
            .expect("the guide is the first thing an agent reads");
        assert_eq!(guide.mime_type, "text/markdown");
    }

    #[test]
    fn yaml_size_cap_rejects_oversized_payloads() {
        let ok_yaml = "a".repeat(MAX_MCP_YAML_BYTES);
        assert!(check_yaml_size(&ok_yaml, "test YAML").is_ok());
        let too_big = "a".repeat(MAX_MCP_YAML_BYTES + 1);
        assert!(check_yaml_size(&too_big, "test YAML").is_err());
        assert!(agent_cluster_create_allowed(
            &crate::commands::kind_spec::ClusterSpec::default(),
            Some(&too_big),
        )
        .is_err());
    }
}

#[cfg(test)]
mod agent_path_tests {
    use super::*;

    #[test]
    fn credential_and_system_dirs_are_refused_but_projects_are_not() {
        let tmp = std::env::temp_dir().join(format!("hsx2-agent-path-{}", std::process::id()));
        let home = tmp.join("home");
        let project = home.join("code/app");
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&ssh).unwrap();
        let link = home.join("code/sneaky");
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&ssh, &link).unwrap();
        let h = Some(home.as_path());

        assert!(agent_path_allowed_in(&project, h).is_ok());
        assert!(agent_path_allowed_in(Path::new("~/code/app"), h).is_ok());
        assert!(agent_path_allowed_in(Path::new("~/.ssh"), h).is_err(), "tilde credentials");
        assert!(agent_path_allowed_in(Path::new("~"), h).is_err(), "tilde home is too broad");
        assert!(agent_path_allowed_in(&ssh, h).is_err(), "credentials dir");
        assert!(agent_path_allowed_in(&link, h).is_err(), "symlink into credentials");
        assert!(agent_path_allowed_in(&home, h).is_err(), "home itself is too broad");
        assert!(agent_path_allowed_in(&home.join("code/.."), h).is_err(), "dot-dot to home");
        assert!(agent_path_allowed_in(std::path::Path::new("/"), h).is_err());
        assert!(agent_path_allowed_in(std::path::Path::new("/etc"), h).is_err());
        assert!(agent_path_allowed_in(&home.join("missing"), h).is_err());

        // Write sandbox checks parent/ancestor for new targets and existing symlinks.
        assert!(agent_write_path_allowed_in(&project.join("sbom.json"), h).is_ok());
        assert!(agent_write_path_allowed_in(Path::new("~/.ssh/id_rsa"), h).is_err());
        assert!(agent_write_path_allowed_in(&home.join("sbom.json"), h).is_err());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn bind_mounts_and_cluster_mounts_enforce_sandbox() {
        let mut cfg = RunConfig {
            image: "alpine".into(),
            ..Default::default()
        };
        cfg.volumes.push(crate::docker::models::VolumeMount {
            kind: MountKind::Bind,
            source: "/etc".into(),
            target: "/host-etc".into(),
            read_only: true,
        });
        assert!(agent_run_config_allowed(&cfg).is_err());

        let mut spec = crate::commands::kind_spec::ClusterSpec::default();
        spec.mounts.push(crate::commands::kind_spec::HostMount {
            host_path: "/etc".into(),
            container_path: "/host-etc".into(),
            read_only: true,
        });
        assert!(agent_cluster_create_allowed(&spec, None).is_err());

        let yaml = "kind: Cluster\napiVersion: kind.x-k8s.io/v1alpha4\nnodes:\n- role: control-plane\n  extraMounts:\n  - hostPath: /etc\n    containerPath: /host-etc\n";
        assert!(
            agent_cluster_create_allowed(&crate::commands::kind_spec::ClusterSpec::default(), Some(yaml))
                .is_err()
        );
    }

    #[test]
    fn build_projects_forbid_env_secrets_and_ssh_in_mcp() {
        let mut p = crate::commands::builder::BuildProject {
            ssh: true,
            ..Default::default()
        };
        assert!(agent_project_paths_allowed(&p).is_err());

        p.ssh = false;
        p.secrets.push(crate::commands::builder::BuildSecret {
            id: "tok".into(),
            source: "env".into(),
            value: "HOME".into(),
        });
        assert!(agent_project_paths_allowed(&p).is_err());
    }
}

/// Deserialises a tool's snake_case arguments into a camelCase request type.
fn camel_args<T: serde::de::DeserializeOwned>(args: &crate::mcp::args::Args) -> Result<T, String> {
    let mut m = serde_json::Map::new();
    for (k, v) in args.raw() {
        if v.is_null() {
            continue;
        }
        let mut out = String::new();
        let mut up = false;
        for ch in k.chars() {
            if ch == '_' {
                up = true;
            } else if up {
                out.extend(ch.to_uppercase());
                up = false;
            } else {
                out.push(ch);
            }
        }
        m.insert(out, v.clone());
    }
    serde_json::from_value(serde_json::Value::Object(m)).map_err(|e| format!("invalid arguments: {e}"))
}
