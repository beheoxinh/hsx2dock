//! The MCP tool catalogue (50 cohesive tools across 12 domains).
//!
//! One entry per tool: its name, domain, description, JSON Schema, and safety
//! annotations. The catalogue is pure data, separate from dispatch
//! ([`crate::mcp::handlers`]), so the full contract can be asserted in unit
//! tests without an engine.

use std::collections::HashMap;
use std::sync::OnceLock;

use serde_json::{json, Map, Value};

/// What a tool does to the world, which decides how the agent should treat it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    /// Reads state only. Safe to call freely; carries `readOnlyHint: true`.
    Read,
    /// Creates, starts, or repairs state reversibly. Blocked in read-only mode.
    Write,
    /// Removes data, mutates live workloads/config, or runs arbitrary commands.
    /// Carries `destructiveHint: true` and requires `confirm: true`.
    Destructive,
}

/// One tool as advertised to clients.
#[derive(Debug, Clone)]
pub struct ToolSpec {
    pub name: &'static str,
    pub domain: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub access: Access,
    /// True for tools that act on the bundled engine and must be refused while
    /// a remote endpoint is active (mirrors `AppState::engine_control_guard`).
    pub engine_only: bool,
    pub input_schema: Value,
}

/// The argument every destructive tool must be called with, set to `true`.
pub const CONFIRM_ARG: &str = "confirm";

/// The 12 canonical domains exposed by Hsx2Dock's MCP server.
pub const DOMAINS: &[&str] = &[
    "engine",
    "endpoint",
    "registry",
    "container",
    "image",
    "volume",
    "network",
    "compose",
    "builder",
    "gateway",
    "cluster",
    "helm",
];

/// Why a call is refused before it runs, if it is.
pub fn access_refusal(access: Access, read_only_mode: bool, confirmed: bool) -> Option<String> {
    if read_only_mode && access != Access::Read {
        return Some(
            "the MCP server is in read-only mode (Hsx2Dock → MCP); only read tools are allowed"
                .into(),
        );
    }
    if access == Access::Destructive && !confirmed {
        return Some(format!(
            "this tool is destructive: ask the user first, then call it again with \
             `{CONFIRM_ARG}: true`"
        ));
    }
    None
}

impl ToolSpec {
    pub fn is_read_only(&self) -> bool {
        self.access == Access::Read
    }

    /// Lists the `action` (or `kind`) enum values advertised by this tool, if any.
    pub fn actions(&self) -> Vec<String> {
        let props = match self.input_schema.get("properties").and_then(Value::as_object) {
            Some(p) => p,
            None => return Vec::new(),
        };
        let enum_arr = props
            .get("action")
            .or_else(|| props.get("kind"))
            .and_then(|v| v.get("enum"))
            .and_then(Value::as_array);
        enum_arr
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The input schema as advertised: a destructive tool gains the required
    /// `confirm` argument that [`access_refusal`] checks.
    pub fn advertised_schema(&self) -> Map<String, Value> {
        let mut schema = self.input_schema.as_object().cloned().unwrap_or_default();
        if self.access == Access::Destructive {
            if let Some(Value::Object(props)) = schema.get_mut("properties") {
                props.insert(
                    CONFIRM_ARG.into(),
                    json!({
                        "type": "boolean",
                        "const": true,
                        "description": "Must be true. Set it only after the user agreed to this destructive action."
                    }),
                );
            }
            match schema.get_mut("required") {
                Some(Value::Array(required)) => required.push(json!(CONFIRM_ARG)),
                _ => {
                    schema.insert("required".into(), json!([CONFIRM_ARG]));
                }
            }
        }
        schema
    }

    /// The `Tool` value sent in `tools/list`.
    pub fn to_tool(&self) -> rmcp::model::Tool {
        let schema = self.advertised_schema();
        rmcp::model::Tool::new(self.name, self.description, schema)
            .with_title(self.title.to_string())
            .with_annotations(rmcp::model::ToolAnnotations::from_raw(
                Some(self.title.to_string()),
                Some(self.is_read_only()),
                Some(self.access == Access::Destructive),
                Some(self.is_read_only()),
                Some(false),
            ))
    }
}

fn no_args() -> Value {
    json!({
        "type": "object",
        "properties": {},
        "additionalProperties": false
    })
}

fn obj(fields: &[(&str, Value, bool, &str)]) -> Value {
    let mut props = Map::new();
    let mut required = Vec::new();
    for (name, ty, req, desc) in fields {
        let mut schema = ty.clone();
        if let Some(m) = schema.as_object_mut() {
            m.insert("description".into(), json!(desc));
        }
        props.insert((*name).to_string(), schema);
        if *req {
            required.push(json!(name));
        }
    }
    json!({
        "type": "object",
        "properties": Value::Object(props),
        "required": required,
        "additionalProperties": false
    })
}

fn string() -> Value {
    json!({ "type": "string" })
}

fn boolean() -> Value {
    json!({ "type": "boolean" })
}

fn integer() -> Value {
    json!({ "type": "integer", "minimum": 0 })
}

fn string_array() -> Value {
    json!({ "type": "array", "items": { "type": "string" } })
}

fn string_map() -> Value {
    json!({ "type": "object", "additionalProperties": { "type": "string" } })
}

fn object() -> Value {
    json!({ "type": "object" })
}

fn any_array() -> Value {
    json!({ "type": "array", "items": { "type": "object" } })
}

fn enumerated(values: &[&str]) -> Value {
    json!({ "type": "string", "enum": values })
}

fn registry_input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "id": { "type": "string", "description": "Existing login id to update; omit for a new login" },
            "name": { "type": "string", "description": "Display name for this registry login" },
            "host": { "type": "string", "description": "Registry host, e.g. docker.io, ghcr.io, or localhost:5000" },
            "username": { "type": "string", "description": "Registry username" },
            "password": { "type": "string", "description": "Password or token (empty on edit keeps the stored secret)" },
            "insecure": { "type": "boolean", "description": "Skip TLS certificate verification" },
            "allow_http": { "type": "boolean", "description": "Allow plain HTTP instead of HTTPS (default false)" }
        },
        "required": ["name", "host", "username", "password", "insecure"],
        "additionalProperties": false
    })
}

fn build_catalogue() -> Vec<ToolSpec> {
    let mut tools = vec![
        // ================================================================ engine (6)
        ToolSpec {
            name: "engine_overview",
            domain: "engine",
            title: "Engine overview",
            description: "1-turn overview of the Docker engine: daemon status, engine info, \
                          CLI bridge/shim status, optional disk usage (default true), optional \
                          embedded toolchain binaries, and optional doctor health checks.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                ("include_disk_usage", boolean(), false, "Include disk usage breakdown (default true)"),
                ("include_toolchain", boolean(), false, "Include bundled/managed binaries status (default false)"),
                ("include_doctor", boolean(), false, "Include bundled engine doctor checks (default false)"),
            ]),
        },
        ToolSpec {
            name: "engine_config_get",
            domain: "engine",
            title: "Get app config",
            description: "Read persisted application configuration (secrets omitted), optionally \
                          filtered to a single section.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[(
                "section",
                enumerated(&["all", "engine", "cli", "gateway", "kind", "notifications", "autostart"]),
                false,
                "Config section to return (default 'all')",
            )]),
        },
        ToolSpec {
            name: "engine_control",
            domain: "engine",
            title: "Control bundled engine & toolchain",
            description: "Start or repair the bundled engine, apply CPU/RAM caps, toggle CLI \
                          bridge or ~/.local/bin/docker shim, check a new data-root path, or \
                          install/update a bundled tool.",
            access: Access::Write,
            engine_only: true,
            input_schema: obj(&[
                (
                    "action",
                    enumerated(&[
                        "start",
                        "repair",
                        "apply_limits",
                        "set_cli_bridge",
                        "set_cli_shim",
                        "check_storage_path",
                        "install_tool",
                    ]),
                    true,
                    "Operation to perform",
                ),
                ("check_ids", string_array(), false, "For 'repair': specific doctor check ids (omit for all repairable)"),
                ("enabled", boolean(), false, "For 'set_cli_bridge' / 'set_cli_shim': true to enable, false to disable"),
                ("path", string(), false, "For 'check_storage_path': target directory path"),
                (
                    "tool",
                    enumerated(&["engine", "cli", "compose", "buildx", "caddy", "trivy", "kind", "k8s_tools"]),
                    false,
                    "For 'install_tool': tool binary to install or update",
                ),
                ("version", string(), false, "For 'install_tool': version tag (omit for latest/pinned default)"),
            ]),
        },
        ToolSpec {
            name: "engine_stop",
            domain: "engine",
            title: "Stop bundled engine",
            description: "Stop the bundled Docker engine. All running containers stop with it.",
            access: Access::Destructive,
            engine_only: true,
            input_schema: no_args(),
        },
        ToolSpec {
            name: "engine_config_set",
            domain: "engine",
            title: "Update app config",
            description: "Merge the given fields into application configuration and persist them. \
                          Protected keys (mcp_*, data_root, endpoints, registries, gateway_*) are refused.",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[(
                "config",
                object(),
                true,
                "Partial config object; keys from `engine_config_get`",
            )]),
        },
        ToolSpec {
            name: "engine_maintenance",
            domain: "engine",
            title: "Engine prune & storage migration",
            description: "Prune unused system data (`system_prune`) or migrate the bundled engine's \
                          data root (`migrate_data_root`).",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[
                (
                    "action",
                    enumerated(&["system_prune", "migrate_data_root"]),
                    true,
                    "Maintenance action",
                ),
                ("target_path", string(), false, "For 'migrate_data_root': destination directory"),
                ("move_data", boolean(), false, "For 'migrate_data_root': copy existing data (default true)"),
                ("clear_old", boolean(), false, "For 'migrate_data_root': delete old data root (default false)"),
                ("confirm_clear_old", boolean(), false, "Must be true when clear_old is true"),
            ]),
        },

        // ================================================================ endpoint (2)
        ToolSpec {
            name: "endpoint_list",
            domain: "endpoint",
            title: "List & test endpoints",
            description: "List the bundled local engine and all saved remote endpoints (with \
                          active flag), or test an EndpointInput before saving.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[(
                "test",
                object(),
                false,
                "Optional EndpointInput object ({name, kind, host, ...}) to test reachability without saving",
            )]),
        },
        ToolSpec {
            name: "endpoint_manage",
            domain: "endpoint",
            title: "Manage endpoints",
            description: "Switch active endpoint (`set_active`), save/update a remote endpoint \
                          (`save`), or remove one (`remove`).",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[
                ("action", enumerated(&["set_active", "save", "remove"]), true, "Action to perform"),
                ("id", string(), false, "Endpoint id for 'set_active' ('local' for bundled engine) or 'remove'"),
                ("endpoint", object(), false, "EndpointInput object for 'save'"),
            ]),
        },

        // ================================================================ registry (2)
        ToolSpec {
            name: "registry_list",
            domain: "registry",
            title: "List & test registries",
            description: "List saved container registry logins (secrets omitted) with default flag, \
                          or test a RegistryInput without saving.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[(
                "test",
                registry_input_schema(),
                false,
                "Optional RegistryInput to test credentials without saving",
            )]),
        },
        ToolSpec {
            name: "registry_manage",
            domain: "registry",
            title: "Manage registries",
            description: "Save a registry login (`save`), set default registry (`set_default`), or \
                          remove a login (`remove`).",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[
                ("action", enumerated(&["save", "set_default", "remove"]), true, "Action to perform"),
                ("id", string(), false, "Registry login id for 'set_default' or 'remove'"),
                ("input", registry_input_schema(), false, "RegistryInput object for 'save'"),
            ]),
        },

        // ================================================================ container (7)
        ToolSpec {
            name: "container_list",
            domain: "container",
            title: "List containers",
            description: "List containers with optional filters (`state`, `search`, `compose_project`, \
                          `group`), disk sizes, and saved container groups.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                ("all", boolean(), false, "Include stopped containers (default true)"),
                ("state", string(), false, "Filter by state (e.g. running, exited, paused)"),
                ("search", string(), false, "Case-insensitive substring filter on name or image"),
                ("compose_project", string(), false, "Filter by com.docker.compose.project label"),
                ("group", string(), false, "Filter by saved container group id or name"),
                ("include_sizes", boolean(), false, "Include container writable/virtual sizes"),
                ("include_groups", boolean(), false, "Include saved container groups in response"),
            ]),
        },
        ToolSpec {
            name: "container_inspect",
            domain: "container",
            title: "Inspect container (1-turn)",
            description: "Inspect a container's full configuration/state, optionally including live \
                          CPU/RAM stats, healthcheck probe history, and recent log tail in 1 turn.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                ("id", string(), true, "Container id, name, or unique name prefix"),
                ("include_stats", boolean(), false, "Include live CPU/RAM/network stats"),
                ("include_health", boolean(), false, "Include healthcheck config and probe run history"),
                ("logs_tail", integer(), false, "Include the last N lines of container logs (max 2000)"),
            ]),
        },
        ToolSpec {
            name: "container_logs",
            domain: "container",
            title: "Get container logs",
            description: "Read the tail of stdout/stderr logs for a container.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                ("id", string(), true, "Container id, name, or unique name prefix"),
                ("tail", integer(), false, "Number of lines from the end (default 200, max 5000)"),
                ("timestamps", boolean(), false, "Prefix each log line with RFC3339 timestamp"),
                ("since", string(), false, "Only logs since timestamp or relative duration (e.g. '10m', '1h')"),
            ]),
        },
        ToolSpec {
            name: "container_lifecycle",
            domain: "container",
            title: "Container & group lifecycle",
            description: "Start, stop, restart, pause, unpause, rename, update CPU/RAM limits, or \
                          repair networking on one or multiple containers (`id` or `ids`), or \
                          start/stop/save container groups.",
            access: Access::Write,
            engine_only: false,
            input_schema: obj(&[
                (
                    "action",
                    enumerated(&[
                        "start",
                        "stop",
                        "restart",
                        "pause",
                        "unpause",
                        "rename",
                        "update_resources",
                        "repair_network",
                        "group_start",
                        "group_stop",
                        "group_save",
                    ]),
                    true,
                    "Lifecycle action",
                ),
                ("id", string(), false, "Single container id or name"),
                ("ids", string_array(), false, "Batch container ids/names (for start/stop/restart/pause/unpause)"),
                ("new_name", string(), false, "New container name for 'rename'"),
                ("limits", object(), false, "ResourceLimits ({memory_mb, cpus}) for 'update_resources'"),
                ("group_id", string(), false, "Group id or name for 'group_start' / 'group_stop'"),
                ("old_network", string(), false, "For 'repair_network': old broken network name/id (default '')"),
                ("target_network", string(), false, "For 'repair_network': target network name/id (default 'bridge')"),
                ("recreate_if_missing", boolean(), false, "For 'repair_network': create target network if missing (default true)"),
                ("groups", any_array(), false, "Full ContainerGroup[] array for 'group_save'"),
            ]),
        },
        ToolSpec {
            name: "container_run",
            domain: "container",
            title: "Run or recreate container",
            description: "Create and start a new container from a RunConfig, or atomically recreate \
                          an existing container (`recreate_id`) with an updated RunConfig.",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[
                ("config", object(), true, "RunConfig object ({image, name, ports, env, volumes, ...})"),
                ("recreate_id", string(), false, "Optional existing container id/name to recreate in place"),
            ]),
        },
        ToolSpec {
            name: "container_exec",
            domain: "container",
            title: "Exec in container",
            description: "Run a non-interactive command inside a running container and return output.",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[
                ("id", string(), true, "Container id, name, or unique name prefix"),
                ("cmd", string_array(), true, "Argv array, e.g. [\"sh\", \"-c\", \"env\"]"),
            ]),
        },
        ToolSpec {
            name: "container_remove",
            domain: "container",
            title: "Remove or prune containers",
            description: "Remove one or multiple containers (`id` / `ids`), or prune all stopped containers.",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[
                ("id", string(), false, "Single container id or name"),
                ("ids", string_array(), false, "Batch container ids or names"),
                ("force", boolean(), false, "Force-remove running containers (default false)"),
                ("prune_stopped", boolean(), false, "Prune all stopped containers instead of targeting ids"),
            ]),
        },

        // ================================================================ image (4)
        ToolSpec {
            name: "image_list",
            domain: "image",
            title: "List images & history",
            description: "List local images (with optional name filter), or fetch layer history of a \
                          specific image (`history_of`).",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                ("search", string(), false, "Filter local images by tag/repo substring"),
                ("history_of", string(), false, "Image id or name to also return layer history for"),
            ]),
        },
        ToolSpec {
            name: "image_search",
            domain: "image",
            title: "Search Docker Hub",
            description: "Search Docker Hub for images matching a query term.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[("term", string(), true, "Search query")]),
        },
        ToolSpec {
            name: "image_transfer",
            domain: "image",
            title: "Pull, push, or tag images",
            description: "Pull one or multiple images (`image` / `images`), push an image, or tag an image.",
            access: Access::Write,
            engine_only: false,
            input_schema: obj(&[
                ("action", enumerated(&["pull", "push", "tag"]), true, "Transfer action"),
                ("image", string(), false, "Image reference (e.g. nginx:alpine) for pull/push"),
                ("images", string_array(), false, "Batch image references to pull sequentially"),
                ("id", string(), false, "Source image id or name for 'tag'"),
                ("repo", string(), false, "Target repository for 'tag'"),
                ("tag", string(), false, "Target tag for 'tag'"),
            ]),
        },
        ToolSpec {
            name: "image_remove",
            domain: "image",
            title: "Remove or prune images",
            description: "Remove one or multiple images (`id` / `ids`), or prune unused images.",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[
                ("id", string(), false, "Single image id or name"),
                ("ids", string_array(), false, "Batch image ids or names"),
                ("force", boolean(), false, "Force removal"),
                ("prune", boolean(), false, "Prune dangling/unused images"),
            ]),
        },

        // ================================================================ volume (3)
        ToolSpec {
            name: "volume_list",
            domain: "volume",
            title: "List volumes",
            description: "List Docker volumes, optionally inspecting project volumes with sizes and \
                          mounting containers (`project`).",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                ("project", string(), false, "Optional Compose project name to return per-volume users & sizes"),
            ]),
        },
        ToolSpec {
            name: "volume_ops",
            domain: "volume",
            title: "Create or back up volume",
            description: "Create a named volume (`create`) or back up a volume to a .tar.gz archive (`backup`).",
            access: Access::Write,
            engine_only: false,
            input_schema: obj(&[
                ("action", enumerated(&["create", "backup"]), true, "Volume operation"),
                ("name", string(), true, "Volume name"),
                ("driver", string(), false, "For 'create': volume driver (default 'local')"),
                ("driver_opts", string_map(), false, "For 'create': driver options"),
                ("labels", string_map(), false, "For 'create': volume labels"),
                ("dest_dir", string(), false, "For 'backup': destination directory (defaults to ~/hsx2dock-backups/volumes)"),
            ]),
        },
        ToolSpec {
            name: "volume_remove",
            domain: "volume",
            title: "Remove, prune, or restore volumes",
            description: "Remove one or multiple volumes (`name`/`names`), prune unused volumes, or \
                          restore a volume from a backup archive (overwrites volume contents).",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[
                ("action", enumerated(&["remove", "prune", "restore"]), false, "Operation (default 'remove', or 'prune' if prune=true)"),
                ("name", string(), false, "Single volume name"),
                ("names", string_array(), false, "Batch volume names to remove"),
                ("force", boolean(), false, "Force removal"),
                ("prune", boolean(), false, "Shortcut to prune unused volumes"),
                ("archive", string(), false, "For 'restore': path to .tar.gz backup archive"),
            ]),
        },

        // ================================================================ network (3)
        ToolSpec {
            name: "network_list",
            domain: "network",
            title: "List networks",
            description: "List Docker networks with driver, subnet, scope, and attached containers.",
            access: Access::Read,
            engine_only: false,
            input_schema: no_args(),
        },
        ToolSpec {
            name: "network_ops",
            domain: "network",
            title: "Create network or repair container network",
            description: "Create a Docker network (`create`) or repair a container's network \
                          endpoint/DNS wiring (`repair_container`).",
            access: Access::Write,
            engine_only: false,
            input_schema: obj(&[
                ("action", enumerated(&["create", "repair_container"]), true, "Network operation"),
                ("name", string(), false, "For 'create': network name"),
                ("driver", string(), false, "For 'create': driver (default 'bridge')"),
                ("subnet", string(), false, "For 'create': CIDR subnet"),
                ("gateway", string(), false, "For 'create': gateway IP"),
                ("internal", boolean(), false, "For 'create': internal network"),
                ("attachable", boolean(), false, "For 'create': manually attachable"),
                ("labels", string_map(), false, "For 'create': labels"),
                ("container_id", string(), false, "For 'repair_container': container id or name"),
                ("old_network", string(), false, "For 'repair_container': old broken network name/id (default '')"),
                ("target_network", string(), false, "For 'repair_container': target network name/id (default 'bridge')"),
                ("recreate_if_missing", boolean(), false, "For 'repair_container': create target network if missing (default true)"),
            ]),
        },
        ToolSpec {
            name: "network_remove",
            domain: "network",
            title: "Remove or prune networks",
            description: "Remove one or multiple networks (`id` / `ids`) or prune unused networks.",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[
                ("id", string(), false, "Single network id or name"),
                ("ids", string_array(), false, "Batch network ids or names"),
                ("prune", boolean(), false, "Prune all unused networks"),
            ]),
        },

        // ================================================================ compose (5)
        ToolSpec {
            name: "compose_list",
            domain: "compose",
            title: "List & scan Compose projects",
            description: "List discovered/pinned Compose projects, optionally scanning a folder \
                          (`scan_dir`) and including recent Compose watch alerts.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                ("scan_dir", string(), false, "Optional directory to scan for compose files"),
                ("depth", integer(), false, "Max directory scan depth (default 3, max 6)"),
                ("include_alerts", boolean(), false, "Include recent Compose service alerts"),
            ]),
        },
        ToolSpec {
            name: "compose_inspect",
            domain: "compose",
            title: "Inspect Compose project (1-turn)",
            description: "1-turn inspection of a Compose project: read file, validate/render merged \
                          config, read masked .env, check registry image updates, inspect project \
                          volumes, tail logs, or preview Compose YAML generated from containers.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                ("file_path", string(), false, "Path to compose.yaml / docker-compose.yml"),
                ("read_file", boolean(), false, "Include raw compose file text"),
                ("validate", boolean(), false, "Validate compose YAML (or `content` override)"),
                ("merged_config", boolean(), false, "Include resolved `docker compose config` YAML"),
                ("content", string(), false, "Optional draft compose YAML to validate without saving"),
                ("read_env", boolean(), false, "Include parsed .env entries"),
                ("env_file", string(), false, "Optional .env path override"),
                ("reveal_env", boolean(), false, "Reveal secret values in .env (default false)"),
                ("check_image_updates", boolean(), false, "Check registry for newer service images"),
                ("force_update_check", boolean(), false, "Bypass image update cache"),
                ("include_volumes", boolean(), false, "Include project volumes and sizes (needs `project` or `file_path`)"),
                ("project", string(), false, "Compose project name"),
                ("logs_tail", integer(), false, "Include last N lines of compose logs (max 5000)"),
                ("services", string_array(), false, "Limit logs to specific service names"),
                ("from_container_ids", string_array(), false, "Generate preview compose YAML from these container ids"),
            ]),
        },
        ToolSpec {
            name: "compose_ops",
            domain: "compose",
            title: "Compose pull, build, pin, export & alerts",
            description: "Pin/unpin a Compose project, pull images, build services, export a \
                          project archive (.tar.gz), or clear Compose alerts.",
            access: Access::Write,
            engine_only: true,
            input_schema: obj(&[
                ("action", enumerated(&["pin", "unpin", "pull", "build", "export", "clear_alerts"]), true, "Compose operation"),
                ("file_path", string(), false, "Path to compose file"),
                ("services", string_array(), false, "Optional service subset for pull/build"),
                ("no_cache", boolean(), false, "For 'build': disable build cache"),
                ("pull", boolean(), false, "For 'build': pull newer base images"),
                ("ignore_pull_failures", boolean(), false, "For 'pull': ignore failing services"),
                ("dest_dir", string(), false, "For 'export': output directory"),
                ("include_env", boolean(), false, "For 'export': include .env (default true)"),
                ("mask_secrets", boolean(), false, "For 'export': mask secret env values (default true)"),
                ("project", string(), false, "For 'clear_alerts': limit to one project"),
            ]),
        },
        ToolSpec {
            name: "compose_write",
            domain: "compose",
            title: "Write, create, or import Compose files",
            description: "Save a Compose file, update .env entries, create a new project, generate \
                          a project from containers, or import an exported .tar.gz archive.",
            access: Access::Destructive,
            engine_only: true,
            input_schema: obj(&[
                ("action", enumerated(&["save_file", "set_env", "create_project", "from_containers", "import"]), true, "Write operation"),
                ("file_path", string(), false, "Target compose file path for save_file / set_env"),
                ("content", string(), false, "YAML content for save_file / create_project"),
                ("original", string(), false, "Optional expected prior content for conflict detection"),
                ("env_file", string(), false, "Optional .env path for set_env"),
                ("set", string_map(), false, "For 'set_env': key/value pairs to set"),
                ("unset", string_array(), false, "For 'set_env': keys to remove"),
                ("dir", string(), false, "For 'create_project': new project folder"),
                ("env_content", string(), false, "For 'create_project': optional initial .env text"),
                ("container_ids", string_array(), false, "For 'from_containers': container ids to convert"),
                ("project", string(), false, "For 'from_containers': project name"),
                ("archive", string(), false, "For 'import': path to exported .tar.gz"),
                ("dest_dir", string(), false, "For 'import': destination parent directory"),
            ]),
        },
        ToolSpec {
            name: "compose_apply",
            domain: "compose",
            title: "Compose up, down & service actions",
            description: "Bring a Compose stack up or down, or start/stop/restart/scale/rm a service.",
            access: Access::Destructive,
            engine_only: true,
            input_schema: obj(&[
                ("action", enumerated(&["up", "down", "start", "stop", "restart", "scale", "rm_service"]), true, "Lifecycle action"),
                ("file_path", string(), false, "Path to compose file"),
                ("project", string(), false, "Compose project name (for service actions)"),
                ("service", string(), false, "Single service name (for service actions)"),
                ("services", string_array(), false, "Subset of services for 'up'"),
                ("replicas", integer(), false, "Replica count for 'scale'"),
                ("profiles", string_array(), false, "Compose profiles for 'up'"),
                ("env_file", string(), false, "Optional .env file for 'up'"),
                ("skip_override", boolean(), false, "Skip compose.override.yaml on 'up'"),
                ("force_recreate", boolean(), false, "Recreate containers on 'up'"),
                ("remove_orphans", boolean(), false, "Remove orphan containers on 'up' / 'down'"),
                ("remove_volumes", boolean(), false, "Remove named volumes on 'down'"),
            ]),
        },

        // ================================================================ builder (5)
        ToolSpec {
            name: "builder_overview",
            domain: "builder",
            title: "Builder overview",
            description: "1-turn BuildKit overview: active queue/status, saved build projects, \
                          recent run history, buildx instances + binfmt emulation, and cache usage.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                ("include_projects", boolean(), false, "Include saved build projects (default true)"),
                ("include_history", boolean(), false, "Include recent build runs (default true)"),
                ("project", string(), false, "Filter history to one project id or name"),
                ("history_limit", integer(), false, "Max history runs (default 20, max 1000)"),
                ("include_instances", boolean(), false, "Include buildx instances & binfmt (default false)"),
                ("include_cache", boolean(), false, "Include BuildKit disk cache usage (default false)"),
                ("builder", string(), false, "Builder instance name for cache usage"),
                ("cache_top", integer(), false, "Max cache records to return (default 20)"),
            ]),
        },
        ToolSpec {
            name: "builder_inspect",
            domain: "builder",
            title: "Inspect build run, Dockerfile, or Bake",
            description: "Inspect a build run's steps/logs (`run_id`), lint a Dockerfile, measure \
                          build context size, parse Dockerfile stages, or preview a Bake plan.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                ("run_id", string(), false, "Build run id to inspect steps & logs"),
                ("tail", integer(), false, "Max log lines for run_id (default 200)"),
                ("project", string(), false, "Saved build project id or name"),
                ("context_dir", string(), false, "Local build context directory (for ad-hoc inspect)"),
                ("dockerfile", string(), false, "Dockerfile path relative to context_dir"),
                ("content", string(), false, "Raw Dockerfile text to lint"),
                ("bake_files", string_array(), false, "Bake files relative to context_dir"),
                ("lint", boolean(), false, "Run Dockerfile linter"),
                ("context_size", boolean(), false, "Compute build context file count & size"),
                ("stages", boolean(), false, "Parse multi-stage Dockerfile targets"),
                ("bake_plan", boolean(), false, "Parse Bake targets & default group"),
            ]),
        },
        ToolSpec {
            name: "builder_scan",
            domain: "builder",
            title: "Scan image with Trivy",
            description: "Scan a local image for vulnerabilities with Trivy, or read the last \
                          cached scan report (`cached_only: true`).",
            access: Access::Read,
            engine_only: true,
            input_schema: obj(&[
                ("image", string(), true, "Local image reference (e.g. nginx:latest)"),
                ("cached_only", boolean(), false, "Return last saved scan without running Trivy"),
                ("top", integer(), false, "Max vulnerabilities to return (default 30, max 500)"),
            ]),
        },
        ToolSpec {
            name: "builder_build",
            domain: "builder",
            title: "Run BuildKit build or manage builders",
            description: "Start a BuildKit build (from a saved `project`, an ad-hoc `context_dir` + \
                          `tags`, or `project_spec`), cancel a run, save a build project, or \
                          create/use/bootstrap/stop a buildx instance.",
            access: Access::Write,
            engine_only: true,
            input_schema: obj(&[
                (
                    "action",
                    enumerated(&[
                        "start",
                        "cancel",
                        "save_project",
                        "instance_create",
                        "instance_use",
                        "instance_bootstrap",
                        "instance_stop",
                    ]),
                    false,
                    "Builder action (default 'start')",
                ),
                ("project", string(), false, "Saved build project id or name"),
                ("project_spec", object(), false, "Full BuildProject object for 'save_project' or inline 'start'"),
                ("context_dir", string(), false, "Ad-hoc build context directory"),
                ("dockerfile", string(), false, "Ad-hoc Dockerfile path (default 'Dockerfile')"),
                ("tags", string_array(), false, "Image tags for ad-hoc build"),
                ("build_args", string_map(), false, "Build-time ARGs for ad-hoc build"),
                ("target", string(), false, "Target build stage for ad-hoc build"),
                ("platforms", string_array(), false, "Target platforms (e.g. linux/amd64, linux/arm64)"),
                ("no_cache", boolean(), false, "Disable cache"),
                ("pull", boolean(), false, "Always pull base image"),
                ("wait", boolean(), false, "Wait synchronously for completion (default false)"),
                ("run_id", string(), false, "Run id for 'cancel'"),
                ("instance", object(), false, "CreateInstance object ({name, driver, ...}) for 'instance_create'"),
                ("instance_name", string(), false, "Builder instance name for instance_use / bootstrap / stop"),
            ]),
        },
        ToolSpec {
            name: "builder_cleanup",
            domain: "builder",
            title: "Delete projects/runs, prune cache, export SBOM",
            description: "Delete a saved build project or run, clear build history, prune BuildKit \
                          cache, remove a buildx instance, or export a Trivy SBOM file.",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[
                (
                    "action",
                    enumerated(&[
                        "delete_project",
                        "delete_run",
                        "clear_history",
                        "prune_cache",
                        "remove_instance",
                        "export_sbom",
                    ]),
                    true,
                    "Cleanup / export action",
                ),
                ("project", string(), false, "Project id or name for delete_project / clear_history"),
                ("run_id", string(), false, "Run id for delete_run"),
                ("builder", string(), false, "Builder instance name for prune_cache"),
                ("all", boolean(), false, "Prune all cache including active layers"),
                ("until", string(), false, "Prune cache unused for duration (e.g. '24h')"),
                ("max_used_space", string(), false, "Keep cache under size (e.g. '2GB')"),
                ("instance_name", string(), false, "Builder instance name for remove_instance"),
                ("image", string(), false, "Image reference for export_sbom"),
                ("dest", string(), false, "Absolute output file path for export_sbom"),
                ("format", enumerated(&["cyclonedx", "spdx-json"]), false, "SBOM format (default 'cyclonedx')"),
            ]),
        },

        // ================================================================ gateway (3)
        ToolSpec {
            name: "gateway_status",
            domain: "gateway",
            title: "HTTPS Gateway status & probes",
            description: "Inspect Caddy HTTPS Gateway status (installed, running, ports, root CA \
                          trust, /etc/hosts sync), configured routes, live upstream TCP probes, and \
                          orphan routes whose containers are gone.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                ("include_routes", boolean(), false, "Include configured routes (default true)"),
                ("probe_upstreams", boolean(), false, "TCP-probe each enabled route's upstream target"),
                ("include_orphans", boolean(), false, "Detect routes whose container no longer exists"),
            ]),
        },
        ToolSpec {
            name: "gateway_control",
            domain: "gateway",
            title: "Control HTTPS Gateway",
            description: "Start or stop the Caddy HTTPS Gateway, update HTTP/HTTPS ports, or \
                          configure auto_start / auto_clear_orphans.",
            access: Access::Write,
            engine_only: true,
            input_schema: obj(&[
                ("action", enumerated(&["start", "stop", "set_ports", "set_options"]), true, "Gateway action"),
                ("http_port", integer(), false, "HTTP port for 'set_ports'"),
                ("https_port", integer(), false, "HTTPS port for 'set_ports'"),
                ("auto_start", boolean(), false, "For 'set_options': auto-start Caddy with app"),
                ("auto_clear_orphans", boolean(), false, "For 'set_options': auto-sweep orphan routes"),
            ]),
        },
        ToolSpec {
            name: "gateway_routes",
            domain: "gateway",
            title: "Manage HTTPS Gateway routes",
            description: "Create/update a local dev HTTPS route (`upsert`, restricted to loopback \
                          targets and *.localhost/*.test/*.local/*.internal domains), toggle routes, \
                          remove routes (`id`/`ids`), or clear orphan routes.",
            access: Access::Destructive,
            engine_only: true,
            input_schema: obj(&[
                ("action", enumerated(&["upsert", "toggle", "remove", "clear_orphans"]), true, "Route action"),
                ("route", object(), false, "GatewayRoute object ({id?, domain, target, path?, strip_prefix?, container_name?, group_name?, note?, enabled?})"),
                ("id", string(), false, "Single route id for toggle/remove"),
                ("ids", string_array(), false, "Batch route ids for toggle/remove"),
                ("enabled", boolean(), false, "Target state for 'toggle'"),
                ("sync_hosts", boolean(), false, "Also sync /etc/hosts via pkexec (default false; *.localhost needs no sync)"),
            ]),
        },

        // ================================================================ cluster (8)
        ToolSpec {
            name: "cluster_list",
            domain: "cluster",
            title: "List kind clusters & ecosystem",
            description: "List kind clusters plus kind/kubectl/helm install status, with optional \
                          node images, snapshots, orphan state dirs, local registry, and port-forwards.",
            access: Access::Read,
            engine_only: true,
            input_schema: obj(&[
                ("include_node_images", boolean(), false, "Include available kindest/node images"),
                ("include_snapshots", boolean(), false, "Include saved cluster snapshots"),
                ("include_orphans", boolean(), false, "Include orphan kind state directories"),
                ("include_registry", boolean(), false, "Include local kind registry status"),
                ("include_portforwards", boolean(), false, "Include active port-forwards"),
            ]),
        },
        ToolSpec {
            name: "cluster_inspect",
            domain: "cluster",
            title: "Inspect kind cluster (1-turn)",
            description: "1-turn overview of a kind cluster: summary, prefs, nodes, optional metrics, \
                          alerts, resource history, addons/dashboard token, host access/kubeconfig, \
                          and cross-cluster service links.",
            access: Access::Read,
            engine_only: true,
            input_schema: obj(&[
                ("cluster", string(), true, "Cluster name"),
                ("include_nodes", boolean(), false, "Include node list (default true)"),
                ("include_metrics", boolean(), false, "Include node/pod CPU & memory metrics"),
                ("include_alerts", boolean(), false, "Include live cluster alerts (default true)"),
                ("history_range", string(), false, "Resource history window (e.g. '15m', '1h', '6h', '24h')"),
                ("include_addons", boolean(), false, "Include installed addons & metrics-server status"),
                ("include_dashboard_token", boolean(), false, "Include Kubernetes Dashboard login token"),
                ("include_access", boolean(), false, "Include host kubeconfig export & terminal access info"),
                ("include_kubeconfig", boolean(), false, "Include raw internal kubeconfig"),
                ("include_links", boolean(), false, "Include cross-cluster service links"),
                ("check_link_namespace", string(), false, "Optional namespace to test a service link"),
                ("check_link_name", string(), false, "Optional service name to test a service link"),
            ]),
        },
        ToolSpec {
            name: "cluster_resources",
            domain: "cluster",
            title: "Query cluster K8s resources & YAML",
            description: "Query Kubernetes objects (`pods`, `workloads`, `deployments`, `statefulsets`, \
                          `daemonsets`, `jobs`, `cronjobs`, `services`, `ingresses`, `namespaces`, \
                          `pvcs`, `pvs`, `config_resources`, `events`, `nodes`), fetch raw YAML (`yaml`), \
                          or server-side diff YAML (`diff_yaml`).",
            access: Access::Read,
            engine_only: true,
            input_schema: obj(&[
                ("cluster", string(), true, "Cluster name"),
                (
                    "kind",
                    enumerated(&[
                        "pods",
                        "workloads",
                        "deployments",
                        "statefulsets",
                        "daemonsets",
                        "jobs",
                        "cronjobs",
                        "services",
                        "ingresses",
                        "namespaces",
                        "pvcs",
                        "pvs",
                        "config_resources",
                        "events",
                        "nodes",
                        "yaml",
                        "diff_yaml",
                    ]),
                    true,
                    "Resource kind or YAML operation",
                ),
                ("namespace", string(), false, "Namespace filter (or target namespace for 'yaml'/'events')"),
                ("name", string(), false, "Object name (required for 'yaml'; optional filter for 'events')"),
                ("target_kind", string(), false, "Kubernetes resource kind when kind='yaml' (e.g. 'deployment', 'service')"),
                ("yaml", string(), false, "Manifest YAML when kind='diff_yaml'"),
                ("include_secrets", boolean(), false, "When kind='config_resources': include Secret metadata"),
            ]),
        },
        ToolSpec {
            name: "cluster_logs",
            domain: "cluster",
            title: "Get pod, workload, or selector logs",
            description: "Read logs from a specific pod, an entire workload (Deployment/StatefulSet/\
                          DaemonSet), or pods matching a label selector.",
            access: Access::Read,
            engine_only: true,
            input_schema: obj(&[
                ("cluster", string(), true, "Cluster name"),
                ("namespace", string(), true, "Namespace"),
                ("pod", string(), false, "Specific pod name"),
                ("container", string(), false, "Container name within pod"),
                ("workload_kind", string(), false, "Workload kind (deployment, statefulset, daemonset)"),
                ("workload_name", string(), false, "Workload name"),
                ("selector", string(), false, "Label selector (e.g. app=api)"),
                ("tail", integer(), false, "Tail lines (default 200)"),
                ("since_time", string(), false, "RFC3339 timestamp for selector logs"),
            ]),
        },
        ToolSpec {
            name: "cluster_lifecycle",
            domain: "cluster",
            title: "Kind cluster lifecycle & setup",
            description: "Create/start/stop/clone clusters, create snapshots, add worker nodes, \
                          cordon/uncordon nodes, update cluster prefs, load local images, install \
                          addons or metrics-server, or create namespaces.",
            access: Access::Write,
            engine_only: true,
            input_schema: obj(&[
                (
                    "action",
                    enumerated(&[
                        "create",
                        "start",
                        "stop",
                        "clone",
                        "snapshot_create",
                        "add_worker",
                        "set_node_schedulable",
                        "set_prefs",
                        "load_image",
                        "addon_install",
                        "install_metrics_server",
                        "create_namespace",
                    ]),
                    true,
                    "Lifecycle action",
                ),
                ("cluster", string(), false, "Cluster name (or `name` for create/start/stop)"),
                ("name", string(), false, "Cluster or namespace name"),
                ("image", string(), false, "Node image (create) or local Docker image (load_image)"),
                ("nodes", integer(), false, "Total node count for 'create'"),
                ("spec", object(), false, "Full ClusterSpec object for 'create'"),
                ("config", string(), false, "Raw kind cluster YAML config for 'create'"),
                ("snapshot_id", string(), false, "Snapshot id for 'clone'"),
                ("new_name", string(), false, "Target cluster name for 'clone'"),
                ("note", string(), false, "Optional snapshot note"),
                ("node", string(), false, "Node name for 'set_node_schedulable'"),
                ("schedulable", boolean(), false, "true to uncordon, false to cordon"),
                ("prefs", object(), false, "KindClusterPrefs object for 'set_prefs'"),
                ("addon", string(), false, "Addon id for 'addon_install' (e.g. ingress-nginx, dashboard)"),
                ("namespace", string(), false, "Namespace name for 'create_namespace'"),
            ]),
        },
        ToolSpec {
            name: "cluster_networking",
            domain: "cluster",
            title: "Cluster port-forwards, ingress, registry & links",
            description: "Start/stop kubectl port-forwards, expose ingress hosts via Caddy, \
                          manage/push to the local kind registry, or link services across clusters.",
            access: Access::Write,
            engine_only: true,
            input_schema: obj(&[
                (
                    "action",
                    enumerated(&[
                        "portforward_start",
                        "portforward_stop",
                        "expose_ingress",
                        "registry_start",
                        "registry_push",
                        "registry_connect",
                        "link_service",
                    ]),
                    true,
                    "Networking action",
                ),
                ("cluster", string(), false, "Cluster name"),
                ("forward", object(), false, "ForwardSpec ({cluster, namespace, kind, name, localPort, remotePort})"),
                ("id", string(), false, "Port-forward id for 'portforward_stop'"),
                ("forget", boolean(), false, "Also remove saved forward entry on 'portforward_stop'"),
                ("host", string(), false, "Ingress hostname for 'expose_ingress'"),
                ("expose", boolean(), false, "Expose (true) or unexpose (false) ingress host"),
                ("image", string(), false, "Local image to push to local registry"),
                ("link", object(), false, "LinkRequest for 'link_service'"),
            ]),
        },
        ToolSpec {
            name: "cluster_workload_mutate",
            domain: "cluster",
            title: "Mutate cluster workloads & nodes",
            description: "Apply Kubernetes YAML manifests, scale or restart workloads, delete \
                          workloads/resources/pods, or drain a node.",
            access: Access::Destructive,
            engine_only: true,
            input_schema: obj(&[
                (
                    "action",
                    enumerated(&[
                        "apply_yaml",
                        "scale",
                        "restart",
                        "delete_resource",
                        "delete_pod",
                        "drain_node",
                    ]),
                    true,
                    "Mutation action",
                ),
                ("cluster", string(), true, "Cluster name"),
                ("yaml", string(), false, "Manifest YAML for 'apply_yaml'"),
                ("kind", string(), false, "Workload/resource kind (e.g. Deployment, Service)"),
                ("namespace", string(), false, "Namespace"),
                ("name", string(), false, "Resource/workload name"),
                ("replicas", integer(), false, "Target replicas for 'scale'"),
                ("pod", string(), false, "Pod name for 'delete_pod'"),
                ("node", string(), false, "Node name for 'drain_node'"),
            ]),
        },
        ToolSpec {
            name: "cluster_delete",
            domain: "cluster",
            title: "Delete cluster, nodes, snapshots, addons & host kubeconfig",
            description: "Delete a kind cluster, remove a node, restore/delete snapshots, uninstall \
                          addons, unlink cross-cluster services, remove local registry, export/remove \
                          host kubeconfig, or clean orphan kind state directories.",
            access: Access::Destructive,
            engine_only: true,
            input_schema: obj(&[
                (
                    "action",
                    enumerated(&[
                        "delete_cluster",
                        "remove_node",
                        "snapshot_restore",
                        "snapshot_delete",
                        "addon_uninstall",
                        "unlink_service",
                        "registry_remove",
                        "export_kubeconfig_to_host",
                        "remove_kubeconfig_from_host",
                        "clean_orphan_states",
                    ]),
                    true,
                    "Destructive cluster action",
                ),
                ("cluster", string(), false, "Cluster name"),
                ("name", string(), false, "Cluster name (alias for delete_cluster)"),
                ("node", string(), false, "Node name for 'remove_node'"),
                ("snapshot_id", string(), false, "Snapshot id for snapshot_restore / snapshot_delete"),
                ("addon", string(), false, "Addon id for 'addon_uninstall'"),
                ("namespace", string(), false, "Namespace for 'unlink_service'"),
                ("service_name", string(), false, "Service name for 'unlink_service'"),
                ("delete_data", boolean(), false, "For 'registry_remove': delete registry data volume"),
                ("orphan_paths", string_array(), false, "For 'clean_orphan_states': paths from cluster_list"),
            ]),
        },

        // ================================================================ helm (2)
        ToolSpec {
            name: "helm_query",
            domain: "helm",
            title: "Query Helm releases, charts & repos",
            description: "List Helm releases, inspect a release, list configured Helm repos, \
                          search charts, or view default chart values.",
            access: Access::Read,
            engine_only: false,
            input_schema: obj(&[
                (
                    "action",
                    enumerated(&["releases", "release_detail", "repo_list", "search", "show_values"]),
                    true,
                    "Query action",
                ),
                ("cluster", string(), false, "Cluster name (for releases / release_detail)"),
                ("namespace", string(), false, "Release namespace (for release_detail)"),
                ("name", string(), false, "Release name (for release_detail)"),
                ("query", string(), false, "Search query (for 'search')"),
                ("versions", boolean(), false, "List all chart versions (for 'search')"),
                ("chart", string(), false, "Chart reference (for 'show_values')"),
                ("version", string(), false, "Chart version (for 'show_values')"),
            ]),
        },
        ToolSpec {
            name: "helm_manage",
            domain: "helm",
            title: "Install, rollback, uninstall & manage Helm repos",
            description: "Install/upgrade, roll back, or uninstall Helm releases, or add, update, \
                          and remove Helm chart repositories.",
            access: Access::Destructive,
            engine_only: false,
            input_schema: obj(&[
                (
                    "action",
                    enumerated(&["install", "rollback", "uninstall", "repo_add", "repo_update", "repo_remove"]),
                    true,
                    "Helm management action",
                ),
                ("cluster", string(), false, "Cluster name"),
                ("namespace", string(), false, "Release namespace"),
                ("name", string(), false, "Release name"),
                ("chart", string(), false, "Chart reference for 'install'"),
                ("version", string(), false, "Chart version for 'install'"),
                ("values", string(), false, "YAML values override for 'install'"),
                ("create_namespace", boolean(), false, "Create namespace if missing on 'install'"),
                ("revision", integer(), false, "Target revision for 'rollback'"),
                ("repo_name", string(), false, "Repository name for repo_add / repo_remove"),
                ("repo_url", string(), false, "Repository URL for repo_add"),
            ]),
        },
    ];

    tools.sort_by(|a, b| a.name.cmp(b.name));
    tools
}

static CATALOGUE: OnceLock<Vec<ToolSpec>> = OnceLock::new();
static INDEX: OnceLock<HashMap<&'static str, usize>> = OnceLock::new();

pub fn catalogue() -> &'static [ToolSpec] {
    CATALOGUE.get_or_init(build_catalogue)
}

pub fn find(name: &str) -> Option<&'static ToolSpec> {
    let index = INDEX.get_or_init(|| {
        catalogue()
            .iter()
            .enumerate()
            .map(|(i, t)| (t.name, i))
            .collect()
    });
    index.get(name).map(|&i| &catalogue()[i])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn tools() -> &'static [ToolSpec] {
        catalogue()
    }

    #[test]
    fn catalogue_has_exactly_50_unique_sorted_tools_across_12_domains() {
        let list = tools();
        assert_eq!(list.len(), 50, "expected 50 cohesive tools, got {}", list.len());

        let names: HashSet<&str> = list.iter().map(|t| t.name).collect();
        assert_eq!(names.len(), list.len(), "duplicate tool names");

        let mut sorted: Vec<&str> = list.iter().map(|t| t.name).collect();
        sorted.sort_unstable();
        let actual: Vec<&str> = list.iter().map(|t| t.name).collect();
        assert_eq!(actual, sorted, "catalogue must stay sorted by name");

        let covered: HashSet<&str> = list.iter().map(|t| t.domain).collect();
        for &d in DOMAINS {
            assert!(covered.contains(d), "domain '{d}' has no tools");
        }
        assert_eq!(covered.len(), DOMAINS.len(), "unexpected extra domain");

        for t in list {
            assert!(
                t.name.starts_with(&format!("{}_", t.domain)),
                "tool '{}' prefix does not match domain '{}'",
                t.name,
                t.domain
            );
        }
    }

    #[test]
    fn every_schema_is_an_object_with_additional_properties_false() {
        for t in tools() {
            assert_eq!(t.input_schema["type"], "object", "{}", t.name);
            assert_eq!(
                t.input_schema["additionalProperties"],
                Value::Bool(false),
                "{}",
                t.name
            );
        }
    }

    #[test]
    fn destructive_tools_advertise_a_required_confirm_argument() {
        for t in tools() {
            let schema = Value::Object(t.advertised_schema());
            let required: Vec<&str> = schema["required"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let has = required.contains(&CONFIRM_ARG)
                && schema["properties"][CONFIRM_ARG]["type"] == "boolean";
            assert_eq!(has, t.access == Access::Destructive, "{}", t.name);
        }
    }

    #[test]
    fn access_refusal_enforces_read_only_mode_and_confirmation() {
        assert_eq!(access_refusal(Access::Read, false, false), None);
        assert_eq!(access_refusal(Access::Read, true, false), None);
        assert_eq!(access_refusal(Access::Write, false, false), None);
        assert!(access_refusal(Access::Write, true, true).is_some());
        assert!(access_refusal(Access::Destructive, false, false).is_some());
        assert_eq!(access_refusal(Access::Destructive, false, true), None);
        assert!(access_refusal(Access::Destructive, true, true).is_some());
    }

    #[test]
    fn actions_helper_extracts_enum_values_for_multiplexed_tools() {
        let ctrl = find("engine_control").unwrap();
        assert!(ctrl.actions().contains(&"install_tool".to_string()));
        let res = find("cluster_resources").unwrap();
        assert!(res.actions().contains(&"yaml".to_string()));
        let stop = find("engine_stop").unwrap();
        assert!(stop.actions().is_empty());
    }

    #[test]
    fn find_resolves_every_tool_and_rejects_unknown_ones() {
        for t in tools() {
            assert_eq!(find(t.name).map(|f| f.name), Some(t.name));
        }
        assert!(find("engine_get_status").is_none());
        assert!(find("no_such_tool").is_none());
    }

    #[test]
    fn to_tool_sets_read_only_and_destructive_annotations() {
        let r = find("engine_overview").unwrap().to_tool();
        assert_eq!(r.annotations.as_ref().and_then(|a| a.read_only_hint), Some(true));
        assert_eq!(r.annotations.as_ref().and_then(|a| a.destructive_hint), Some(false));

        let d = find("gateway_routes").unwrap().to_tool();
        assert_eq!(d.annotations.as_ref().and_then(|a| a.read_only_hint), Some(false));
        assert_eq!(d.annotations.as_ref().and_then(|a| a.destructive_hint), Some(true));
        assert!(d.input_schema["required"]
            .as_array()
            .unwrap()
            .contains(&json!("confirm")));
    }
}
