//! The MCP server: `ServerHandler`, security gates, path sandbox, and 16 resources.
//!
//! Domain-specific tool implementations live in [`crate::mcp::handlers`].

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
use serde_json::{json, Value};

use super::args::Args;
use super::tools::{Access, ToolSpec};
use crate::commands::kind;
use crate::config::AppConfig;
use crate::docker::doctor;
use crate::docker::models::{DaemonState, EndpointInput, MountKind, ResourceLimits, RunConfig};
use crate::state::AppState;

/// The MCP front-end over a running app.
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

    pub(crate) fn app_ref(&self) -> Option<&tauri::AppHandle> {
        self.app.as_ref()
    }
}

pub(crate) fn ok(value: Value) -> CallToolResult {
    CallToolResult::structured(value)
}

pub(crate) fn fail(message: impl Into<String>) -> CallToolResult {
    let message = message.into();
    CallToolResult::structured_error(json!({ "error": message }))
}

pub(crate) fn done<T: serde::Serialize>(result: Result<T, String>) -> CallToolResult {
    match result {
        Ok(v) => match serde_json::to_value(v) {
            Ok(value) => ok(value),
            Err(e) => fail(format!("could not serialize result: {e}")),
        },
        Err(e) => fail(e),
    }
}

pub(crate) fn done_unit(result: Result<(), String>) -> CallToolResult {
    match result {
        Ok(()) => ok(json!({ "ok": true })),
        Err(e) => fail(e),
    }
}

/// Config fields `engine_config_set` refuses. Each has its own tool or is
/// part of the access policy itself.
pub(crate) const AGENT_LOCKED_CONFIG_KEYS: &[&str] = &[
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
    "mcp_auth_enabled",
    "cli_bridge_prev_context",
];

pub(crate) const MAX_TOOL_TEXT: usize = 128 * 1024;
pub(crate) const MAX_MCP_LOG_BYTES: usize = 256 * 1024;
pub(crate) const MAX_MCP_YAML_BYTES: usize = 2 * 1024 * 1024;

pub(crate) fn check_yaml_size(yaml: &str, label: &str) -> Result<(), String> {
    if yaml.len() > MAX_MCP_YAML_BYTES {
        return Err(format!(
            "{label} is too large ({} bytes; limit is {} bytes)",
            yaml.len(),
            MAX_MCP_YAML_BYTES
        ));
    }
    Ok(())
}

pub(crate) fn truncate_tail(text: String, max: usize) -> String {
    if text.len() <= max {
        return text;
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("[… {} earlier bytes truncated]\n{}", start, &text[start..])
}

pub(crate) fn object_arg<T: serde::de::DeserializeOwned>(
    args: &Args,
    key: &str,
) -> Result<T, String> {
    let value = args.req_object(key).map_err(|e| e.to_string())?;
    serde_json::from_value(value)
        .map_err(|e| format!("argument '{key}' does not match the expected object: {e}"))
}

fn unavailable_on_error<T: serde::Serialize>(key: &str, result: Result<T, String>) -> Value {
    match result {
        Ok(items) => json!({ key: items }),
        Err(e) => json!({ key: [], "unavailable": e }),
    }
}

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

pub(crate) fn agent_path_allowed(path: &Path) -> Result<(), String> {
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
        if resolved.starts_with(&dir) || dir.starts_with(&resolved) {
            return refuse();
        }
    }
    Ok(())
}

pub(crate) fn agent_write_path_allowed(path: &Path) -> Result<(), String> {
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

pub(crate) fn agent_project_read_paths_allowed(
    p: &crate::commands::builder::BuildProject,
) -> Result<(), String> {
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

pub(crate) fn agent_project_paths_allowed(
    p: &crate::commands::builder::BuildProject,
) -> Result<(), String> {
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

pub(crate) fn agent_run_config_allowed(config: &RunConfig) -> Result<(), String> {
    for mount in &config.volumes {
        if mount.kind == MountKind::Bind {
            agent_path_allowed(Path::new(mount.source.trim()))?;
        }
    }
    Ok(())
}

pub(crate) fn agent_cluster_create_allowed(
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

pub(crate) fn agent_compose_file_allowed(
    raw_path: &str,
    check_override: bool,
) -> Result<PathBuf, String> {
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

pub(crate) fn agent_compose_env_allowed(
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

/// Enforces host path sandbox checks before any tool executes.
pub(crate) fn agent_path_args_refusal(tool: &str, args: &Args) -> Option<String> {
    match tool {
        "engine_control" => {
            if let Some(path) = args.opt_str("path").ok().flatten() {
                return agent_write_path_allowed(Path::new(path.trim())).err();
            }
            None
        }
        "engine_maintenance" => {
            if let Some(target_path) = args.opt_str("target_path").ok().flatten() {
                return agent_write_path_allowed(Path::new(target_path.trim())).err();
            }
            None
        }
        "volume_ops" => {
            if let Some(dest_dir) = args.opt_str("dest_dir").ok().flatten() {
                return agent_write_path_allowed(Path::new(dest_dir.trim())).err();
            }
            None
        }
        "volume_remove" => {
            if let Some(archive) = args.opt_str("archive").ok().flatten() {
                return agent_path_allowed(Path::new(archive.trim())).err();
            }
            None
        }
        "compose_list" => {
            if let Some(dir) = args.opt_str("scan_dir").ok().flatten() {
                return agent_path_allowed(Path::new(dir.trim())).err();
            }
            None
        }
        "compose_inspect" => {
            if let Some(file_path) = args.opt_str("file_path").ok().flatten() {
                let check_override = args.bool_or("merged_config", false).unwrap_or(false)
                    || args.bool_or("validate", false).unwrap_or(false);
                let compose_file = match agent_compose_file_allowed(&file_path, check_override) {
                    Ok(f) => f,
                    Err(e) => return Some(e),
                };
                if let Some(env_file) = args.opt_str("env_file").ok().flatten() {
                    if let Err(e) =
                        agent_compose_env_allowed(&compose_file, Some(&env_file), true)
                    {
                        return Some(e);
                    }
                }
            }
            None
        }
        "compose_ops" => {
            let action = args.opt_str("action").ok().flatten().unwrap_or_default();
            if let Some(file_path) = args.opt_str("file_path").ok().flatten() {
                if action == "unpin" {
                    if let Err(e) = agent_write_path_allowed(Path::new(file_path.trim())) {
                        return Some(e);
                    }
                } else if let Err(e) = agent_compose_file_allowed(&file_path, false) {
                    return Some(e);
                }
            }
            if let Some(dest_dir) = args.opt_str("dest_dir").ok().flatten() {
                if let Err(e) = agent_write_path_allowed(Path::new(dest_dir.trim())) {
                    return Some(e);
                }
            }
            None
        }
        "compose_write" => {
            if let Some(file_path) = args.opt_str("file_path").ok().flatten() {
                let compose_file = match agent_compose_file_allowed(&file_path, true) {
                    Ok(f) => f,
                    Err(e) => return Some(e),
                };
                if let Some(env_file) = args.opt_str("env_file").ok().flatten() {
                    if let Err(e) =
                        agent_compose_env_allowed(&compose_file, Some(&env_file), true)
                    {
                        return Some(e);
                    }
                }
            }
            if let Some(dir) = args.opt_str("dir").ok().flatten() {
                if let Err(e) = agent_write_path_allowed(Path::new(dir.trim())) {
                    return Some(e);
                }
            }
            if let Some(archive) = args.opt_str("archive").ok().flatten() {
                if let Err(e) = agent_path_allowed(Path::new(archive.trim())) {
                    return Some(e);
                }
            }
            if let Some(dest_dir) = args.opt_str("dest_dir").ok().flatten() {
                if let Err(e) = agent_write_path_allowed(Path::new(dest_dir.trim())) {
                    return Some(e);
                }
            }
            None
        }
        "compose_apply" => {
            if let Some(file_path) = args.opt_str("file_path").ok().flatten() {
                let skip_override = args.bool_or("skip_override", false).unwrap_or(false);
                let compose_file = match agent_compose_file_allowed(&file_path, !skip_override) {
                    Ok(f) => f,
                    Err(e) => return Some(e),
                };
                if let Some(env_file) = args.opt_str("env_file").ok().flatten() {
                    if let Err(e) =
                        agent_compose_env_allowed(&compose_file, Some(&env_file), false)
                    {
                        return Some(e);
                    }
                }
            }
            None
        }
        "builder_inspect" | "builder_build" => {
            if let Some(ctx) = args.opt_str("context_dir").ok().flatten() {
                if !crate::docker::buildx::is_remote_context(ctx.trim()) {
                    if let Err(e) = agent_path_allowed(Path::new(ctx.trim())) {
                        return Some(e);
                    }
                    if let Some(df) = args.opt_str("dockerfile").ok().flatten() {
                        let expanded_ctx = expand_tilde(Path::new(ctx.trim()), dirs::home_dir().as_deref());
                        let df_path = Path::new(df.trim());
                        let full = if df_path.is_absolute() {
                            df_path.to_path_buf()
                        } else {
                            expanded_ctx.join(df_path)
                        };
                        if full.symlink_metadata().is_ok() {
                            if let Err(e) = agent_path_allowed(&full) {
                                return Some(e);
                            }
                        }
                    }
                }
            }
            None
        }
        "builder_cleanup" => {
            if let Some(dest) = args.opt_str("dest").ok().flatten() {
                return agent_write_path_allowed(Path::new(dest.trim())).err();
            }
            None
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

pub(crate) const KNOWN_REPAIR_CHECK_IDS: &[&str] = &[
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

impl McpServer {
    async fn call(&self, spec: &ToolSpec, args: &Args) -> Result<CallToolResult, McpError> {
        if let Some(reason) = agent_path_args_refusal(spec.name, args) {
            return Ok(fail(reason));
        }
        self.dispatch_domain(spec, args).await
    }

    pub(crate) async fn engine_info(
        &self,
    ) -> Result<Option<crate::docker::models::EngineInfo>, String> {
        let client = match self.state.get_client().await {
            Ok(c) => c,
            Err(_) => return Ok(None),
        };
        Ok(client.engine_info().await.ok())
    }

    pub(crate) async fn disk_usage(&self) -> Result<crate::docker::models::DfReport, String> {
        crate::commands::system::disk_usage_core(&self.state, false).await
    }

    pub(crate) async fn prune_system(&self) -> Result<u64, String> {
        let client = self.state.get_client().await?;
        client.system_prune().await.map_err(|e| e.to_string())
    }

    pub(crate) async fn set_engine_running(
        &self,
        want: Option<bool>,
    ) -> Result<DaemonState, String> {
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

    pub(crate) fn diagnose(&self) -> crate::docker::doctor::EngineDoctorReport {
        crate::docker::doctor::diagnose(&self.state.engine.paths())
    }

    pub(crate) fn repair(
        &self,
        check_ids: Option<Vec<String>>,
    ) -> crate::docker::doctor::RepairReport {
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

    pub(crate) async fn app_config(&self) -> Value {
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

    pub(crate) async fn patch_config(&self, patch: Value) -> Result<(), String> {
        self.patch_config_checked(patch).await
    }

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
            let changed =
                cfg.active_endpoint != disk.active_endpoint || cfg.endpoints != disk.endpoints;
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

    pub(crate) async fn load_builder_projects(
        &self,
    ) -> Result<Vec<crate::commands::builder::BuildProject>, String> {
        crate::commands::builder::builder_list_projects().await
    }

    pub(crate) async fn load_builder_projects_masked(
        &self,
    ) -> Result<Vec<crate::commands::builder::BuildProject>, String> {
        self.load_builder_projects().await.map(|list| {
            list.into_iter()
                .map(|mut p| {
                    for a in p.build_args.iter_mut() {
                        if !a.value.is_empty() {
                            a.value = "***".into();
                        }
                    }
                    p
                })
                .collect()
        })
    }

    pub(crate) async fn find_builder_project(
        &self,
        key: &str,
    ) -> Option<crate::commands::builder::BuildProject> {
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
        crate::commands::builder::find_project(key)
    }

    pub(crate) async fn load_builder_runs(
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
        crate::commands::builder::builder_list_runs(project_id.map(str::to_string), Some(limit))
            .await
    }

    pub(crate) async fn sync_mcp_settings_from_disk(&self) {
        if !self.shared_state && self.app.is_none() {
            self.sync_from_disk_if_stdio().await;
        }
    }

    async fn read_only_mode(&self) -> bool {
        if !self.shared_state && self.app.is_none() {
            self.sync_from_disk_if_stdio().await;
        }
        self.state.config.read().await.mcp_read_only
    }

    pub(crate) async fn cli_bridge_status(&self) -> crate::commands::system::CliBridgeStatus {
        let config = self.state.config.read().await;
        let engine_socket = &self.state.engine.paths().socket;
        let link_state = crate::docker::cli_bridge::xdg_symlink_state(engine_socket);
        crate::commands::system::CliBridgeStatus {
            enabled: config.cli_bridge_enabled,
            link_state,
        }
    }

    pub(crate) async fn set_cli_bridge(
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

    pub(crate) async fn apply_resource_limits(&self) -> Result<String, String> {
        crate::commands::system::apply_engine_limits_now(&self.state).await
    }

    pub(crate) async fn list_containers(
        &self,
        all: bool,
    ) -> Result<Vec<crate::docker::models::ContainerItem>, String> {
        let client = self.state.get_client().await?;
        client.list_containers(all).await.map_err(|e| e.to_string())
    }

    pub(crate) async fn container_logs(&self, id: &str, tail: usize) -> Result<String, String> {
        let client = self.state.get_client().await?;
        client
            .container_logs_capped(id, &tail.to_string(), false, None, MAX_MCP_LOG_BYTES)
            .await
            .map(|logs| truncate_tail(logs, MAX_TOOL_TEXT))
            .map_err(|e| e.to_string())
    }

    pub(crate) async fn container_sizes(&self) -> Result<std::collections::HashMap<String, u64>, String> {
        let client = self.state.get_client().await?;
        client.container_sizes().await.map_err(|e| e.to_string())
    }

    pub(crate) async fn rename_container(&self, args: &Args) -> CallToolResult {
        let (id, new_name) = match (args.req_str("id"), args.req_str("new_name")) {
            (Ok(id), Ok(name)) => (id, name),
            (Err(e), _) | (_, Err(e)) => return fail(e.to_string()),
        };
        done_unit(
            crate::commands::containers::rename_container_core(&self.state, &id, &new_name).await,
        )
    }

    pub(crate) async fn remove_container(&self, id: &str, force: bool) -> Result<(), String> {
        crate::commands::containers::remove_container_core(&self.state, id, force).await
    }

    pub(crate) async fn run_container(&self, config: RunConfig) -> Result<String, String> {
        config.validate().map_err(|e| e.to_string())?;
        let client = self.state.get_client().await?;
        client
            .create_container(&config, true)
            .await
            .map_err(|e| e.to_string())
    }

    pub(crate) async fn update_limits(
        &self,
        id: &str,
        limits: &ResourceLimits,
    ) -> Result<(), String> {
        let client = self.state.get_client().await?;
        client
            .update_container_limits(id, limits)
            .await
            .map_err(|e| e.to_string())
    }

    pub(crate) async fn exec(&self, id: &str, cmd: Vec<String>) -> CallToolResult {
        let client = match self.state.get_client().await {
            Ok(c) => c,
            Err(e) => return fail(e),
        };
        match client.exec_capture(id, cmd).await {
            Ok(out) => ok(json!({ "output": truncate_tail(out, MAX_TOOL_TEXT) })),
            Err(e) => fail(format!("{e:#}")),
        }
    }

    pub(crate) async fn prune_containers(&self) -> Result<u64, String> {
        let client = self.state.get_client().await?;
        client.prune_containers().await.map_err(|e| e.to_string())
    }

    pub(crate) async fn groups(&self) -> Vec<crate::config::ContainerGroup> {
        self.state.config.read().await.container_groups.clone()
    }

    pub(crate) async fn save_groups(
        &self,
        groups: Vec<crate::config::ContainerGroup>,
    ) -> Result<(), String> {
        crate::commands::groups::save_container_groups_core(&self.state, groups).await
    }

    pub(crate) async fn set_group_power(&self, id: &str, start: bool) -> Result<String, String> {
        if start {
            crate::commands::groups::start_container_group_core(&self.state, id).await
        } else {
            crate::commands::groups::stop_container_group_core(&self.state, id).await
        }
    }

    pub(crate) async fn list_images(&self) -> Result<Vec<crate::docker::models::ImageItem>, String> {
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

    pub(crate) async fn image_history(
        &self,
        name: &str,
    ) -> Result<Vec<crate::docker::models::ImageHistoryEntry>, String> {
        let client = self.state.get_client().await?;
        client.image_history(name).await.map_err(|e| e.to_string())
    }

    pub(crate) async fn search_images(&self, term: &str) -> Result<Vec<Value>, String> {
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

    pub(crate) async fn tag_image(&self, id: &str, repo: &str, tag: &str) -> Result<(), String> {
        let client = self.state.get_client().await?;
        client
            .tag_image(id, repo, tag)
            .await
            .map_err(|e| e.to_string())
    }

    pub(crate) async fn remove_image(&self, id: &str, force: bool) -> Result<(), String> {
        crate::commands::images::remove_image_core(&self.state, id, force).await
    }

    pub(crate) async fn prune_images(&self) -> Result<Value, String> {
        let client = self.state.get_client().await?;
        let (deleted, reclaimed) = client.prune_images().await.map_err(|e| e.to_string())?;
        Ok(json!({ "deleted": deleted, "reclaimed_bytes": reclaimed }))
    }

    pub(crate) async fn create_volume(&self, args: &Args) -> Result<(), String> {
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

    pub(crate) async fn create_network(&self, args: &Args) -> Result<(), String> {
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

    pub(crate) async fn list_endpoints(
        &self,
    ) -> Result<Vec<crate::docker::models::EndpointStatus>, String> {
        crate::commands::endpoints::list_endpoints_core(&self.state).await
    }

    pub(crate) async fn save_endpoint(&self, ep: EndpointInput) -> Result<(), String> {
        crate::commands::endpoints::save_endpoint_core(&self.state, ep)
            .await
            .map(|_| ())
    }

    pub(crate) async fn remove_endpoint(&self, id: &str) -> Result<(), String> {
        crate::commands::endpoints::remove_endpoint_core(&self.state, id)
            .await
            .map(|_| ())
    }

    pub(crate) async fn set_active_endpoint(&self, id: String) -> Result<(), String> {
        crate::commands::endpoints::set_active_endpoint_core(&self.state, self.app_ref(), id).await
    }

    pub(crate) async fn list_registries(
        &self,
    ) -> Result<Vec<crate::commands::registries::RegistryStatus>, String> {
        crate::commands::registries::list_registries_core(&self.state).await
    }

    pub(crate) async fn save_registry(
        &self,
        input: crate::commands::registries::RegistryInput,
    ) -> Result<(), String> {
        crate::commands::registries::save_registry_auth_core(&self.state, input).await
    }

    pub(crate) async fn set_default_registry(&self, id: String) -> Result<(), String> {
        crate::commands::registries::set_default_registry_core(&self.state, &id).await
    }

    pub(crate) async fn remove_registry(&self, id: &str) -> Result<(), String> {
        crate::commands::registries::remove_registry_auth_core(&self.state, id).await
    }

    /// Resolves one of the 16 resource URIs to its text body.
    async fn read_resource_body(&self, uri: &str) -> Option<String> {
        let state = &self.state;
        let to_text = |v: Value| Some(v.to_string());
        let joined = |prefix: &str| {
            let prefix = prefix.to_string();
            move |v: Value| Some(serde_json::json!({ prefix.as_str(): v }).to_string())
        };
        match uri {
            "hsx2dock://guide" => Some(super::prompts::guide_markdown()),
            "hsx2dock://tool-catalogue" => {
                let tools: Vec<Value> = super::tools::catalogue()
                    .iter()
                    .map(|t| {
                        json!({
                            "name": t.name,
                            "domain": t.domain,
                            "title": t.title,
                            "description": t.description,
                            "actions": t.actions(),
                            "access": match t.access {
                                Access::Read => "read",
                                Access::Write => "write",
                                Access::Destructive => "destructive",
                            },
                            "engine_only": t.engine_only,
                            "input_schema": Value::Object(t.advertised_schema()),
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
            "hsx2dock://toolchain" => to_text(unavailable_on_error(
                "toolchain",
                crate::commands::system::embedded_binaries_core(state).await,
            )),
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
            "hsx2dock://compose" => {
                let alerts = crate::commands::compose_watch::compose_recent_alerts();
                let body = match crate::commands::compose::list_compose_projects_core(state).await {
                    Ok(projects) => json!({ "projects": projects, "alerts": alerts }),
                    Err(e) => json!({ "projects": [], "alerts": alerts, "unavailable": e }),
                };
                to_text(body)
            }
            "hsx2dock://builder" => {
                let status = crate::commands::builder::status_core(state.clone()).await.ok();
                let projects = self.load_builder_projects_masked().await.unwrap_or_default();
                let recent_runs = self.load_builder_runs(None, 10).await.unwrap_or_default();
                to_text(json!({
                    "status": status,
                    "projects": projects,
                    "recent_runs": recent_runs,
                }))
            }
            "hsx2dock://gateway" => {
                let routes = state.config.read().await.gateway_routes.clone();
                let body = match crate::commands::gateway::gateway_status_core(state).await {
                    Ok(st) => json!({ "status": st, "routes": routes }),
                    Err(e) => json!({ "routes": routes, "unavailable": e }),
                };
                to_text(body)
            }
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
        let utf8 = truncate_tail("ééééé".into(), 3);
        assert!(utf8.ends_with('é'), "{utf8}");
    }

    fn args_of(v: serde_json::Value) -> Args {
        Args::new(v.as_object().cloned())
    }

    #[test]
    fn path_arguments_of_compose_and_volume_tools_are_guarded() {
        let Some(home) = dirs::home_dir() else { return };
        let ssh = home.join(".ssh");
        if !ssh.exists() {
            return;
        }
        let a = args_of(json!({ "file_path": ssh.to_string_lossy() }));
        assert!(agent_path_args_refusal("compose_inspect", &a).is_some());
        assert!(agent_path_args_refusal("compose_write", &a).is_some());
        assert!(agent_path_args_refusal("compose_apply", &a).is_some());

        let vol_bad = args_of(json!({ "dest_dir": ssh.to_string_lossy() }));
        assert!(agent_path_args_refusal("volume_ops", &vol_bad).is_some());

        let clean = args_of(json!({ "all": true }));
        assert!(agent_path_args_refusal("container_list", &clean).is_none());
    }

    #[test]
    fn the_config_patch_refuses_fields_the_agent_must_not_touch() {
        for key in ["mcp_read_only", "mcp_auth_enabled", "registries", "data_root", "endpoints", "gateway_routes"] {
            assert!(AGENT_LOCKED_CONFIG_KEYS.contains(&key), "{key} must stay locked");
        }
        assert!(!AGENT_LOCKED_CONFIG_KEYS.contains(&"kind_default_nodes"));
    }

    #[test]
    fn unavailable_on_error_keeps_the_uri_and_names_the_cause() {
        let value = unavailable_on_error::<Vec<String>>("containers", Err("daemon down".into()));
        assert_eq!(value["containers"], json!([]));
        assert_eq!(value["unavailable"], json!("daemon down"));
    }

    #[test]
    fn every_resource_advertises_a_usable_mime_type() {
        let cat = super::super::resources::catalogue();
        assert_eq!(cat.len(), 16);
        for spec in &cat {
            assert!(
                matches!(spec.mime_type, "text/markdown" | "application/json"),
                "{} has unexpected mime type {}",
                spec.uri,
                spec.mime_type
            );
        }
        let guide = cat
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
