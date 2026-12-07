//! Handlers for `engine_*`, `endpoint_*`, and `registry_*` tools.

use rmcp::model::CallToolResult;
use serde_json::{json, Value};

use crate::docker::models::EndpointInput;
use crate::mcp::args::Args;
use crate::mcp::server::{done, done_unit, fail, ok, McpServer, AGENT_LOCKED_CONFIG_KEYS};
use crate::mcp::tools::ToolSpec;

impl McpServer {
    pub(crate) async fn handle_engine_domain(
        &self,
        spec: &ToolSpec,
        args: &Args,
    ) -> CallToolResult {
        match spec.name {
            "engine_overview" => self.h_engine_overview(args).await,
            "engine_config_get" => self.h_engine_config_get(args).await,
            "engine_control" => self.h_engine_control(args).await,
            "engine_stop" => {
                let res = self.set_engine_running(Some(false)).await;
                if res.is_ok() {
                    self.emit_ui("engine-state-changed", self.state.daemon_state());
                }
                done(res)
            }
            "engine_config_set" => match args.req_object("config") {
                Ok(patch) => done_unit(self.patch_config(patch).await),
                Err(e) => fail(e.to_string()),
            },
            "engine_maintenance" => self.h_engine_maintenance(args).await,

            // ------------------------------------------------ endpoint
            "endpoint_list" => {
                if let Some(v) = args.opt_value("test") {
                    return match serde_json::from_value::<EndpointInput>(v) {
                        Ok(ep) => done(crate::commands::endpoints::test_endpoint(ep).await),
                        Err(e) => fail(format!("argument 'test' is not an EndpointInput: {e}")),
                    };
                }
                done(self.list_endpoints().await)
            }
            "endpoint_manage" => self.h_endpoint_manage(args).await,

            // ------------------------------------------------ registry
            "registry_list" => {
                if let Some(v) = args.opt_value("test") {
                    return match serde_json::from_value::<crate::commands::registries::RegistryInput>(v) {
                        Ok(input) => done(
                            crate::commands::registries::test_registry_auth_core(&self.state, input)
                                .await,
                        ),
                        Err(e) => fail(format!("argument 'test' is not a RegistryInput: {e}")),
                    };
                }
                done(self.list_registries().await)
            }
            "registry_manage" => self.h_registry_manage(args).await,

            _ => fail(format!("unhandled tool '{}'", spec.name)),
        }
    }

    async fn h_engine_overview(&self, args: &Args) -> CallToolResult {
        let include_disk = match args.bool_or("include_disk_usage", true) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let include_toolchain = match args.bool_or("include_toolchain", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let include_doctor = match args.bool_or("include_doctor", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };

        let status = self.state.daemon_state();
        let info = self.engine_info().await.ok().flatten();
        let cli_bridge = self.cli_bridge_status().await;
        let cli_status = crate::commands::system::check_docker_cli_core(&self.state)
            .await
            .ok();

        let mut out = json!({
            "state": status,
            "installed": self.state.engine.is_installed(),
            "installed_version": self.state.engine.installed_version(),
            "socket": self.state.engine.socket().display().to_string(),
            "socket_live": self.state.engine.socket_live(),
            "info": info,
            "cli_bridge": cli_bridge,
            "cli": cli_status,
        });

        if include_disk {
            match self.disk_usage().await {
                Ok(du) => out["disk_usage"] = json!(du),
                Err(e) => out["disk_usage_error"] = json!(e),
            }
        }
        if include_toolchain {
            match crate::commands::system::embedded_binaries_core(&self.state).await {
                Ok(bins) => out["toolchain"] = json!(bins),
                Err(e) => out["toolchain_error"] = json!(e),
            }
        }
        if include_doctor {
            match self.state.engine_control_guard().await {
                Ok(()) => out["doctor"] = json!(self.diagnose()),
                Err(e) => out["doctor_unavailable"] = json!(e),
            }
        }
        ok(out)
    }

    async fn h_engine_config_get(&self, args: &Args) -> CallToolResult {
        let section = match args.opt_enum(
            "section",
            &[
                "all",
                "engine",
                "cli",
                "gateway",
                "kind",
                "notifications",
                "autostart",
            ],
        ) {
            Ok(s) => s.unwrap_or_else(|| "all".to_string()),
            Err(e) => return fail(e.to_string()),
        };
        let cfg = self.app_config().await;
        let out = match section.as_str() {
            "all" => cfg,
            "engine" => json!({
                "data_root": cfg["data_root"],
                "auto_start_daemon": cfg["auto_start_daemon"],
                "engine_cpu_limit": cfg["engine_cpu_limit"],
                "engine_memory_limit_mb": cfg["engine_memory_limit_mb"],
            }),
            "cli" => json!({
                "cli_mode": cfg["cli_mode"],
                "cli_bridge_enabled": cfg["cli_bridge_enabled"],
                "cli_shim_enabled": cfg["cli_shim_enabled"],
            }),
            "gateway" => json!({
                "gateway_enabled": cfg["gateway_enabled"],
                "gateway_auto_start": cfg["gateway_auto_start"],
                "gateway_auto_clear_orphans": cfg["gateway_auto_clear_orphans"],
                "gateway_http_port": cfg["gateway_http_port"],
                "gateway_https_port": cfg["gateway_https_port"],
                "gateway_routes": cfg["gateway_routes"],
            }),
            "kind" => json!({
                "kind_default_image": cfg["kind_default_image"],
                "kind_default_nodes": cfg["kind_default_nodes"],
                "kind_cluster_prefs": cfg["kind_cluster_prefs"],
            }),
            "notifications" => json!({
                "notifications": cfg["notifications"],
            }),
            "autostart" => json!({
                "auto_start_on_boot": cfg["auto_start_on_boot"],
                "start_minimized": cfg["start_minimized"],
                "close_to_tray": cfg["close_to_tray"],
            }),
            _ => cfg,
        };
        ok(out)
    }

    async fn h_engine_control(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &[
                "start",
                "repair",
                "apply_limits",
                "set_cli_bridge",
                "set_cli_shim",
                "check_storage_path",
                "install_tool",
            ],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "start" => {
                let res = self.set_engine_running(Some(true)).await;
                if res.is_ok() {
                    self.emit_ui("engine-state-changed", self.state.daemon_state());
                }
                done(res)
            }
            "repair" => {
                let ids = match args.opt_str_vec("check_ids") {
                    Ok(ids) => ids,
                    Err(e) => return fail(e.to_string()),
                };
                if let Some(ref requested) = ids {
                    for id in requested {
                        if !crate::mcp::server::KNOWN_REPAIR_CHECK_IDS.contains(&id.as_str()) {
                            return fail(format!("invalid check_id '{id}'"));
                        }
                    }
                }
                ok(json!(self.repair(ids)))
            }
            "apply_limits" => done(self.apply_resource_limits().await),
            "set_cli_bridge" => match args.req_bool("enabled") {
                Ok(enabled) => done(self.set_cli_bridge(enabled).await),
                Err(e) => fail(e.to_string()),
            },
            "set_cli_shim" => match args.req_bool("enabled") {
                Ok(enabled) => done(
                    crate::commands::system::toggle_cli_shim_core(&self.state, enabled).await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "check_storage_path" => match args.req_str("path") {
                Ok(path) => done(
                    crate::commands::system::check_data_root_path_core(&self.state, path).await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "install_tool" => {
                let tool = match args.req_enum(
                    "tool",
                    &[
                        "engine",
                        "cli",
                        "compose",
                        "buildx",
                        "caddy",
                        "trivy",
                        "kind",
                        "k8s_tools",
                    ],
                ) {
                    Ok(t) => t,
                    Err(e) => return fail(e.to_string()),
                };
                let version = match args.opt_str("version") {
                    Ok(v) => v.unwrap_or_default(),
                    Err(e) => return fail(e.to_string()),
                };
                let app = self.app_ref();
                match tool.as_str() {
                    "engine" => done(
                        crate::commands::system::install_engine_core(app, &self.state, version)
                            .await
                            .map(|v| json!({ "tool": "engine", "installed": v })),
                    ),
                    "cli" => done(
                        crate::commands::system::install_cli_core(app, &self.state, version)
                            .await
                            .map(|v| json!({ "tool": "cli", "installed": v })),
                    ),
                    "compose" => done(
                        crate::commands::system::install_compose_core(app, &self.state, version)
                            .await
                            .map(|v| json!({ "tool": "compose", "installed": v })),
                    ),
                    "buildx" => done(
                        crate::commands::system::install_buildx_core(app, &self.state, version)
                            .await
                            .map(|v| json!({ "tool": "buildx", "installed": v })),
                    ),
                    "caddy" => done(
                        crate::commands::gateway::install_caddy_core(app, &self.state, version)
                            .await
                            .map(|v| json!({ "tool": "caddy", "installed": v })),
                    ),
                    "trivy" => done(
                        crate::commands::system::install_trivy_core(
                            app.cloned(),
                            &self.state,
                            version,
                        )
                        .await
                        .map(|v| json!({ "tool": "trivy", "installed": v })),
                    ),
                    "kind" => done(
                        crate::commands::kind::install_kind_core(
                            app,
                            &self.state.kind,
                            Some(&version),
                        )
                        .await
                        .map(|v| json!({ "tool": "kind", "installed": v })),
                    ),
                    "k8s_tools" => done(
                        crate::commands::k8s_tools::install_k8s_tools()
                            .await
                            .map(|tools| json!({ "tool": "k8s_tools", "tools": tools })),
                    ),
                    _ => fail(format!("unknown tool '{tool}'")),
                }
            }
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_engine_maintenance(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum("action", &["system_prune", "migrate_data_root"]) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };
        match action.as_str() {
            "system_prune" => done(self.prune_system().await.map(|reclaimed| {
                json!({ "reclaimed_bytes": reclaimed })
            })),
            "migrate_data_root" => match (
                args.req_str("target_path"),
                args.bool_or("move_data", true),
                args.bool_or("clear_old", false),
                args.bool_or("confirm_clear_old", false),
            ) {
                (Ok(_), Ok(_), Ok(true), Ok(false)) => fail(
                    "clear_old deletes the old data root permanently; pass confirm_clear_old=true to allow it",
                ),
                (Ok(target_path), Ok(move_data), Ok(clear_old), Ok(_)) => done_unit(
                    crate::commands::system::migrate_data_root_core(
                        &self.state,
                        target_path,
                        move_data,
                        clear_old,
                    )
                    .await,
                ),
                (Err(e), ..)
                | (_, Err(e), ..)
                | (_, _, Err(e), _)
                | (.., Err(e)) => fail(e.to_string()),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_endpoint_manage(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum("action", &["set_active", "save", "remove"]) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };
        match action.as_str() {
            "set_active" => match args.req_str("id") {
                Ok(id) => done_unit(self.set_active_endpoint(id).await),
                Err(e) => fail(e.to_string()),
            },
            "save" => match args.opt_value("endpoint") {
                Some(v) => match serde_json::from_value::<EndpointInput>(v) {
                    Ok(ep) => done_unit(self.save_endpoint(ep).await),
                    Err(e) => fail(format!("argument 'endpoint' is not an EndpointInput: {e}")),
                },
                None => fail("missing required argument 'endpoint'"),
            },
            "remove" => match args.req_str("id") {
                Ok(id) => done_unit(self.remove_endpoint(&id).await),
                Err(e) => fail(e.to_string()),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_registry_manage(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum("action", &["save", "set_default", "remove"]) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };
        match action.as_str() {
            "save" => match args.opt_value("input") {
                Some(v) => match serde_json::from_value(v) {
                    Ok(input) => done_unit(self.save_registry(input).await),
                    Err(e) => fail(format!("argument 'input' is not a RegistryInput: {e}")),
                },
                None => fail("missing required argument 'input'"),
            },
            "set_default" => match args.opt_str("id") {
                Ok(id) => done_unit(self.set_default_registry(id.unwrap_or_default()).await),
                Err(e) => fail(e.to_string()),
            },
            "remove" => match args.req_str("id") {
                Ok(id) => done_unit(self.remove_registry(&id).await),
                Err(e) => fail(e.to_string()),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    pub(crate) async fn patch_config_checked(&self, patch: Value) -> Result<(), String> {
        let Value::Object(map) = patch else {
            return Err("argument 'config' must be an object".into());
        };
        if let Some(key) = AGENT_LOCKED_CONFIG_KEYS
            .iter()
            .find(|k| map.contains_key(**k))
        {
            return Err(format!(
                "'{key}' is managed by dedicated tools/app and cannot be changed through engine_config_set"
            ));
        }
        self.sync_mcp_settings_from_disk().await;
        crate::commands::system::patch_app_config_core(&self.state, map).await
    }
}
