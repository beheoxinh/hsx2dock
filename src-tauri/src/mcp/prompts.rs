//! MCP prompts, operating rules, and single-source-of-truth agent guide.
//!
//! Both `hsx2dock://guide` and the UI's Skill Prompt (`McpPage`) derive from
//! this module so the server contract and in-app documentation never drift.

use rmcp::model::{Prompt, PromptArgument, PromptMessage, Role};

/// One prompt as advertised to clients.
#[derive(Debug, Clone, Copy)]
pub struct PromptSpec {
    pub name: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    /// `(name, description, required)`
    pub arguments: &'static [(&'static str, &'static str, bool)],
}

impl PromptSpec {
    pub fn to_prompt(&self) -> Prompt {
        let args = self
            .arguments
            .iter()
            .map(|(name, desc, required)| {
                PromptArgument::new(*name)
                    .with_description(*desc)
                    .with_required(*required)
            })
            .collect::<Vec<_>>();
        Prompt::new(self.name, Some(self.description), Some(args))
            .with_title(self.title.to_string())
    }
}

pub fn catalogue() -> Vec<PromptSpec> {
    vec![
        PromptSpec {
            name: "diagnose-engine",
            title: "Diagnose the Docker engine",
            description: "Walk the engine from 1-turn overview to a concrete diagnosis, and \
                          repair only what is safe to repair automatically.",
            arguments: &[(
                "symptom",
                "What the user reported, if anything (e.g. \"containers won't start\"). \
                 Optional.",
                false,
            )],
        },
        PromptSpec {
            name: "container-health",
            title: "Audit container health",
            description: "Check every container for restart loops, failing health probes, \
                          exposed 0.0.0.0 ports, and unbounded resource use.",
            arguments: &[],
        },
        PromptSpec {
            name: "cluster-audit",
            title: "Audit a kind cluster",
            description: "Check a cluster's nodes, workloads, events and metrics, and report \
                          what is unhealthy before changing anything.",
            arguments: &[(
                "cluster",
                "Cluster name. Omit to audit every cluster.",
                false,
            )],
        },
        PromptSpec {
            name: "plan-environment",
            title: "Plan and stand up an environment",
            description: "Turn a description of an environment into a concrete plan using this \
                          app's tools, then execute it in dependency order.",
            arguments: &[(
                "description",
                "What the environment should contain, in the user's words.",
                true,
            )],
        },
        PromptSpec {
            name: "expose-local-https",
            title: "Expose a local service over HTTPS",
            description: "Inspect running containers/ports, configure a *.localhost route in \
                          Caddy HTTPS Gateway, start the gateway, and probe upstream health.",
            arguments: &[(
                "target",
                "Container name, port, or service description to expose (optional).",
                false,
            )],
        },
        PromptSpec {
            name: "compose-audit-and-upgrade",
            title: "Audit and safely upgrade a Compose stack",
            description: "Validate a Compose file, check for newer registry images, inspect \
                          volumes, back up stateful volumes, and outline the upgrade plan.",
            arguments: &[(
                "file_path",
                "Path to the compose.yaml / docker-compose.yml file.",
                true,
            )],
        },
    ]
}

/// The shared operating rules, used by `hsx2dock://guide`, every prompt, and `skill_prompt()`.
pub const OPERATING_RULES: &str = "\
Operating rules for this server:

1. Start with `engine_overview` (pass `include_doctor: true` if anything looks broken).
   If the engine is not `Running`, start it with `engine_control(action: \"start\")`.
2. Read before you write. `*_overview`, `*_list`, `*_inspect`, `*_status`, `*_resources`,
   `*_logs`, `builder_scan`, and `helm_query` are strictly read-only (`readOnlyHint: true`).
   Prefer 1-turn reads (`engine_overview`, `container_inspect` with `include_stats`/
   `include_health`/`logs_tail`, `compose_inspect`, `cluster_inspect`) over multi-step polling.
3. Engine-only tools (`engine_control`, `engine_stop`, `compose_ops`, `compose_write`,
   `compose_apply`, `builder_build`, `builder_scan`, `gateway_control`, `gateway_routes`,
   `cluster_*`) refuse while a remote endpoint is active. Call `endpoint_list` and
   `endpoint_manage(action: \"set_active\", id: \"local\", confirm: true)` to switch back.
4. Destructive tools (`engine_stop`, `engine_config_set`, `engine_maintenance`,
   `endpoint_manage`, `registry_manage`, `container_run`, `container_exec`, `container_remove`,
   `image_remove`, `volume_remove`, `network_remove`, `compose_write`, `compose_apply`,
   `builder_cleanup`, `gateway_routes`, `cluster_workload_mutate`, `cluster_delete`,
   `helm_manage`) require `confirm: true`. Confirm the exact target with a read first, and
   ask the user before setting `confirm: true`.
5. Batch actions: `container_lifecycle`, `container_remove`, `image_transfer(action: \"pull\")`,
   `image_remove`, `volume_remove`, `network_remove`, and `gateway_routes` accept `ids` /
   `names` / `images` arrays to act on multiple items in a single turn.
6. Long operations (`image_transfer`, `compose_apply`, `volume_ops(action: \"backup\")`,
   `cluster_lifecycle(action: \"create\")`, `engine_maintenance(action: \"migrate_data_root\")`)
   run synchronously (`builder_build` queues immediately unless `wait: true`).
7. Every tool returns structured JSON on success and a readable error on failure — read the
   exact error before retrying.";

/// Concise 12-domain reference table included in `hsx2dock://guide`.
pub const DOMAIN_REFERENCE: &str = "\
## 12 Domains (50 Tools)

| Domain | Read Tools | Write / Destructive Tools |
|---|---|---|
| `engine` | `engine_overview`, `engine_config_get` | `engine_control`, `engine_stop`, `engine_config_set`, `engine_maintenance` |
| `endpoint` | `endpoint_list` | `endpoint_manage` |
| `registry` | `registry_list` | `registry_manage` |
| `container` | `container_list`, `container_inspect`, `container_logs` | `container_lifecycle`, `container_run`, `container_exec`, `container_remove` |
| `image` | `image_list`, `image_search` | `image_transfer`, `image_remove` |
| `volume` | `volume_list` | `volume_ops`, `volume_remove` |
| `network` | `network_list` | `network_ops`, `network_remove` |
| `compose` | `compose_list`, `compose_inspect` | `compose_ops`, `compose_write`, `compose_apply` |
| `builder` | `builder_overview`, `builder_inspect`, `builder_scan` | `builder_build`, `builder_cleanup` |
| `gateway` | `gateway_status` | `gateway_control`, `gateway_routes` |
| `cluster` | `cluster_list`, `cluster_inspect`, `cluster_resources`, `cluster_logs` | `cluster_lifecycle`, `cluster_networking`, `cluster_workload_mutate`, `cluster_delete` |
| `helm` | `helm_query` | `helm_manage` |";

/// Full Markdown guide served by `hsx2dock://guide`.
pub fn guide_markdown() -> String {
    format!(
        "# Hsx2Dock MCP Agent Guide\n\n{}\n\n{DOMAIN_REFERENCE}\n\n## Operating Rules\n\n{OPERATING_RULES}\n",
        super::INSTRUCTIONS
    )
}

/// Single source of truth for the Skill Prompt displayed in `McpPage.tsx`.
pub fn skill_prompt() -> String {
    format!(
        "You have the Hsx2Dock MCP server connected (50 cohesive tools across 12 domains: \
engine, endpoint, registry, container, image, volume, network, compose, builder, \
gateway, cluster, helm).\n\n\
{OPERATING_RULES}\n\n\
Read `hsx2dock://guide` for the full domain map, and use the built-in prompts \
(`diagnose-engine`, `container-health`, `cluster-audit`, `plan-environment`, \
`expose-local-https`, `compose-audit-and-upgrade`) when the request matches."
    )
}

pub fn messages(
    name: &str,
    args: &serde_json::Map<String, serde_json::Value>,
) -> Option<Vec<PromptMessage>> {
    let opt_str = |k: &str| {
        args.get(k)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let text = match name {
        "diagnose-engine" => {
            let mut t = String::from(
                "Diagnose this machine's Docker engine.\n\n\
                 Do this in order:\n\
                 1. Call `engine_overview` with `include_disk_usage: true`, \
                 `include_toolchain: true`, and `include_doctor: true`.\n\
                 2. Inspect every doctor check (including passing ones) and toolchain status.\n\
                 3. Only if a check is auto-repairable, call \
                 `engine_control(action: \"repair\", check_ids: [...])`. Never repair a check \
                 that requires manual intervention.\n\
                 4. Re-run `engine_overview(include_doctor: true)` to confirm the repair took.\n\n\
                 Report: what was wrong, what you changed, and what still needs the user.\n",
            );
            if let Some(s) = opt_str("symptom") {
                t.push_str(&format!("\nThe user reported: {s}\n"));
            }
            t.push('\n');
            t.push_str(OPERATING_RULES);
            t
        }
        "container-health" => format!(
            "Audit container health on this machine.\n\n\
             Do this in order:\n\
             1. `container_list(all: true, include_sizes: true, include_groups: true)`.\n\
             2. For anything restarting, exited unexpectedly, or unhealthy, call \
             `container_inspect(id, include_stats: true, include_health: true, logs_tail: 100)` \
             in 1 turn — read the exit code, health probe history, and last logs.\n\
             3. Flag containers publishing ports on `0.0.0.0` (exposure risk) and containers \
             with no CPU/memory limits.\n\
             4. Summarise as a table: container, problem, evidence, suggested fix. Do not \
             restart or remove anything without asking.\n\n\
             {OPERATING_RULES}"
        ),
        "cluster-audit" => {
            let target = match opt_str("cluster") {
                Some(c) => format!("the cluster `{c}`"),
                None => "every kind cluster (`cluster_list` first)".to_string(),
            };
            format!(
                "Audit {target}.\n\n\
                 Per cluster, in this order:\n\
                 1. `cluster_inspect(cluster, include_nodes: true, include_metrics: true, include_alerts: true)`.\n\
                 2. `cluster_resources(cluster, kind: \"pods\")` and `cluster_resources(cluster, kind: \"events\")`.\n\
                 3. `cluster_resources(cluster, kind: \"deployments\")` / `statefulsets` for replica shortfalls.\n\
                 4. `cluster_logs(cluster, namespace, pod: ...)` or `workload_kind`/`workload_name` for crash-looping workloads.\n\n\
                 Report findings only. Mutating/deleting resources requires confirmation.\n\n\
                 {OPERATING_RULES}"
            )
        }
        "plan-environment" => {
            let description = opt_str("description").unwrap_or_default();
            format!(
                "Plan and stand up this environment: {description}\n\n\
                 Work in this order:\n\
                 1. `engine_overview` — ensure the engine is `Running`.\n\
                 2. Inspect existing state (`container_list`, `image_list`, `volume_list`, `network_list`).\n\
                 3. Write a numbered plan: networks & volumes (`network_ops`, `volume_ops`), \
                 images (`image_transfer` / `builder_build`), then containers (`container_run`) \
                 or Compose (`compose_write` + `compose_apply(action: \"up\")`), and optional \
                 local HTTPS (`gateway_routes` + `gateway_control`).\n\
                 4. Execute in order, confirming destructive steps with the user.\n\
                 5. Verify with `container_list` (and `gateway_status` if exposed).\n\n\
                 {OPERATING_RULES}"
            )
        }
        "expose-local-https" => {
            let target = opt_str("target")
                .map(|t| format!(" for `{t}`"))
                .unwrap_or_default();
            format!(
                "Expose a local service over HTTPS{target} using Hsx2Dock's Caddy Gateway.\n\n\
                 1. Inspect `container_list(all: false)` and `gateway_status(probe_upstreams: true)`.\n\
                 2. Identify the loopback upstream `127.0.0.1:<host_port>` and choose a clean \
                 `*.localhost` domain (no `/etc/hosts` edit or pkexec needed).\n\
                 3. Ask the user to confirm, then call `gateway_routes(action: \"upsert\", \
                 route: {{...}}, confirm: true)`.\n\
                 4. Ensure Caddy is running with `gateway_control(action: \"start\")` and verify \
                 upstream connectivity via `gateway_status(probe_upstreams: true)`.\n\n\
                 {OPERATING_RULES}"
            )
        }
        "compose-audit-and-upgrade" => {
            let file_path = opt_str("file_path").unwrap_or_default();
            format!(
                "Audit and safely prepare an upgrade for Compose stack `{file_path}`.\n\n\
                 1. Call `compose_inspect(file_path: \"{file_path}\", read_file: true, \
                 validate: true, read_env: true, check_image_updates: true, include_volumes: true, \
                 logs_tail: 50)`.\n\
                 2. Review validation issues, which services have newer images (`status: \"update\"`), \
                 and which volumes hold stateful data.\n\
                 3. Before pulling/recreating, offer to back up stateful volumes with \
                 `volume_ops(action: \"backup\", name: \"...\")`.\n\
                 4. Only after user approval, run `compose_ops(action: \"pull\")` and \
                 `compose_apply(action: \"up\", confirm: true)`.\n\n\
                 {OPERATING_RULES}"
            )
        }
        _ => return None,
    };
    Some(vec![PromptMessage::new(
        Role::User,
        rmcp::model::ContentBlock::text(text),
    )])
}
