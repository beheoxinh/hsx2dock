//! Handlers for `container_*`, `image_*`, `volume_*`, and `network_*` tools.

use rmcp::model::CallToolResult;
use serde_json::{json, Value};

use crate::docker::models::{ResourceLimits, RunConfig};
use crate::mcp::args::Args;
use crate::mcp::server::{
    agent_run_config_allowed, done, done_unit, fail, object_arg, ok, truncate_tail, McpServer,
    MAX_MCP_LOG_BYTES, MAX_TOOL_TEXT,
};
use crate::mcp::tools::ToolSpec;

impl McpServer {
    pub(crate) async fn handle_workloads_domain(
        &self,
        spec: &ToolSpec,
        args: &Args,
    ) -> CallToolResult {
        match spec.name {
            // ------------------------------------------------ container
            "container_list" => self.h_container_list(args).await,
            "container_inspect" => self.h_container_inspect(args).await,
            "container_logs" => self.h_container_logs(args).await,
            "container_lifecycle" => self.h_container_lifecycle(args).await,
            "container_run" => self.h_container_run(args).await,
            "container_exec" => match (args.req_str("id"), args.req_str_vec("cmd")) {
                (Ok(id), Ok(cmd)) => self.exec(&id, cmd).await,
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "container_remove" => self.h_container_remove(args).await,

            // ------------------------------------------------ image
            "image_list" => self.h_image_list(args).await,
            "image_search" => match args.req_str("term") {
                Ok(term) => done(self.search_images(&term).await),
                Err(e) => fail(e.to_string()),
            },
            "image_transfer" => self.h_image_transfer(args).await,
            "image_remove" => self.h_image_remove(args).await,

            // ------------------------------------------------ volume
            "volume_list" => match args.opt_str("project") {
                Ok(Some(project)) => done(
                    crate::commands::compose_extra::compose_project_volumes_core(
                        &self.state,
                        project,
                    )
                    .await,
                ),
                Ok(None) => done(crate::commands::volumes::list_volumes_core(&self.state).await),
                Err(e) => fail(e.to_string()),
            },
            "volume_ops" => self.h_volume_ops(args).await,
            "volume_remove" => self.h_volume_remove(args).await,

            // ------------------------------------------------ network
            "network_list" => done(crate::commands::networks::list_networks_core(&self.state).await),
            "network_ops" => self.h_network_ops(args).await,
            "network_remove" => self.h_network_remove(args).await,

            _ => fail(format!("unhandled tool '{}'", spec.name)),
        }
    }

    async fn h_container_list(&self, args: &Args) -> CallToolResult {
        let all = match args.bool_or("all", true) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let state_filter = match args.opt_str("state") {
            Ok(v) => v.map(|s| s.to_ascii_lowercase()),
            Err(e) => return fail(e.to_string()),
        };
        let search = match args.opt_str("search") {
            Ok(v) => v.map(|s| s.to_ascii_lowercase()),
            Err(e) => return fail(e.to_string()),
        };
        let compose_project = match args.opt_str("compose_project") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let group = match args.opt_str("group") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let include_sizes = match args.bool_or("include_sizes", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let include_groups = match args.bool_or("include_groups", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };

        let mut containers = match self.list_containers(all).await {
            Ok(c) => c,
            Err(e) => return fail(e),
        };
        let groups = self.groups().await;

        let group_members: Option<Vec<String>> = group.as_deref().map(|key| {
            groups
                .iter()
                .find(|g| g.id == key || g.name.eq_ignore_ascii_case(key))
                .map(|g| g.container_ids.clone())
                .unwrap_or_default()
        });

        containers.retain(|c| {
            if let Some(ref st) = state_filter {
                if !c.state.to_ascii_lowercase().contains(st) {
                    return false;
                }
            }
            if let Some(ref q) = search {
                let hit = c.name.to_ascii_lowercase().contains(q)
                    || c.image.to_ascii_lowercase().contains(q)
                    || c.id.to_ascii_lowercase().starts_with(q);
                if !hit {
                    return false;
                }
            }
            if let Some(ref cp) = compose_project {
                if c.compose_project.as_deref() != Some(cp.as_str()) {
                    return false;
                }
            }
            if let Some(ref members) = group_members {
                let name = c.name.trim_start_matches('/');
                if !members.iter().any(|m| m == &c.id || m == name || m == &c.short_id) {
                    return false;
                }
            }
            true
        });

        let mut out = json!({ "containers": containers });
        if include_sizes {
            if let Ok(sizes) = self.container_sizes().await {
                out["sizes"] = json!(sizes);
            }
        }
        if include_groups {
            out["groups"] = json!(groups);
        }
        ok(out)
    }

    async fn h_container_inspect(&self, args: &Args) -> CallToolResult {
        let id = match args.req_str("id") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let include_stats = match args.bool_or("include_stats", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let include_health = match args.bool_or("include_health", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let logs_tail = match args.opt_u64("logs_tail") {
            Ok(v) => v.map(|n| n.min(2000) as usize),
            Err(e) => return fail(e.to_string()),
        };

        let client = match self.state.get_client().await {
            Ok(c) => c,
            Err(e) => return fail(e),
        };
        let inspect = match client.inspect_container(&id).await {
            Ok(i) => i,
            Err(e) => return fail(e.to_string()),
        };

        if !include_stats && !include_health && logs_tail.is_none() {
            return ok(json!(inspect));
        }

        let mut out = json!({ "inspect": inspect });
        if include_stats {
            match self.state.container_stats(&client, &id).await {
                Ok(s) => out["stats"] = json!(s),
                Err(e) => out["stats_error"] = json!(e.to_string()),
            }
        }
        if include_health {
            match crate::commands::compose_extra::container_health_core(&self.state, id.clone())
                .await
            {
                Ok(h) => out["health"] = json!(h),
                Err(e) => out["health_error"] = json!(e),
            }
        }
        if let Some(tail) = logs_tail {
            match self.container_logs(&id, tail).await {
                Ok(logs) => out["logs"] = json!(logs),
                Err(e) => out["logs_error"] = json!(e),
            }
        }
        ok(out)
    }

    async fn h_container_logs(&self, args: &Args) -> CallToolResult {
        let id = match args.req_str("id") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let tail = match args.u64_or("tail", 200) {
            Ok(v) => v.min(5000) as usize,
            Err(e) => return fail(e.to_string()),
        };
        let timestamps = match args.bool_or("timestamps", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let since_ts = match args.opt_str("since") {
            Ok(Some(raw)) => match parse_since_timestamp(&raw) {
                Ok(ts) => Some(ts),
                Err(e) => return fail(e),
            },
            Ok(None) => None,
            Err(e) => return fail(e.to_string()),
        };

        let client = match self.state.get_client().await {
            Ok(c) => c,
            Err(e) => return fail(e),
        };
        done(
            client
                .container_logs_capped(
                    &id,
                    &tail.to_string(),
                    timestamps,
                    since_ts,
                    MAX_MCP_LOG_BYTES,
                )
                .await
                .map(|logs| truncate_tail(logs, MAX_TOOL_TEXT))
                .map_err(|e| e.to_string()),
        )
    }

    async fn h_container_lifecycle(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &[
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
            ],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "start" | "stop" | "restart" | "pause" | "unpause" => {
                let ids = match args.id_or_ids("id", "ids") {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                let client = match self.state.get_client().await {
                    Ok(c) => c,
                    Err(e) => return fail(e),
                };
                if ids.len() == 1 {
                    let id = &ids[0];
                    let r = match action.as_str() {
                        "start" => client.start_container(id).await,
                        "stop" => client.stop_container(id).await,
                        "restart" => client.restart_container(id).await,
                        "pause" => client.pause_container(id).await,
                        _ => client.unpause_container(id).await,
                    };
                    return done_unit(r.map_err(|e| e.to_string()));
                }
                let mut results = Vec::with_capacity(ids.len());
                for id in &ids {
                    let r = match action.as_str() {
                        "start" => client.start_container(id).await,
                        "stop" => client.stop_container(id).await,
                        "restart" => client.restart_container(id).await,
                        "pause" => client.pause_container(id).await,
                        _ => client.unpause_container(id).await,
                    };
                    results.push(match r {
                        Ok(()) => json!({ "id": id, "ok": true }),
                        Err(e) => json!({ "id": id, "ok": false, "error": e.to_string() }),
                    });
                }
                ok(json!({ "action": action, "results": results }))
            }
            "rename" => self.rename_container(args).await,
            "update_resources" => {
                match (args.req_str("id"), object_arg::<ResourceLimits>(args, "limits")) {
                    (Ok(id), Ok(limits)) => done_unit(self.update_limits(&id, &limits).await),
                    (Err(e), _) => fail(e.to_string()),
                    (_, Err(e)) => fail(e),
                }
            }
            "repair_network" => {
                let id = match args.req_str("id") {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                let old_network = args.opt_str("old_network").ok().flatten().unwrap_or_default();
                let target_network = args
                    .opt_str("target_network")
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| "bridge".into());
                let recreate = args.bool_or("recreate_if_missing", true).unwrap_or(true);
                done(
                    crate::commands::networks::repair_container_network_core(
                        &self.state,
                        &id,
                        &old_network,
                        &target_network,
                        recreate,
                    )
                    .await,
                )
            }
            "group_start" | "group_stop" => {
                let key = match args.opt_str("group_id") {
                    Ok(Some(g)) => g,
                    Ok(None) => match args.req_str("id") {
                        Ok(g) => g,
                        Err(e) => return fail(e.to_string()),
                    },
                    Err(e) => return fail(e.to_string()),
                };
                let start = action == "group_start";
                done(self.set_group_power(&key, start).await)
            }
            "group_save" => match args.opt_value("groups") {
                Some(v) => match serde_json::from_value(v) {
                    Ok(groups) => {
                        let r = self.save_groups(groups).await;
                        if r.is_ok() {
                            self.emit_ui("groups-changed", ());
                        }
                        done_unit(r)
                    }
                    Err(e) => fail(format!("argument 'groups' is not a group list: {e}")),
                },
                None => fail("missing required argument 'groups'"),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_container_run(&self, args: &Args) -> CallToolResult {
        let recreate_id = match args.opt_str("recreate_id") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let config = match object_arg::<RunConfig>(args, "config") {
            Ok(c) => c,
            Err(e) => return fail(e),
        };
        if let Err(e) = agent_run_config_allowed(&config) {
            return fail(e);
        }
        if let Some(id) = recreate_id {
            done(
                crate::commands::containers::recreate_container_core(&self.state, &id, config)
                    .await
                    .map(|new_id| json!({ "id": new_id, "recreated_from": id })),
            )
        } else {
            done(self.run_container(config).await.map(|id| json!({ "id": id })))
        }
    }

    async fn h_container_remove(&self, args: &Args) -> CallToolResult {
        let prune = match args.bool_or("prune_stopped", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        if prune {
            return done(
                self.prune_containers()
                    .await
                    .map(|reclaimed| json!({ "pruned": true, "reclaimed_bytes": reclaimed })),
            );
        }
        let ids = match args.id_or_ids("id", "ids") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let force = match args.bool_or("force", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        if ids.len() == 1 {
            return done_unit(self.remove_container(&ids[0], force).await);
        }
        let mut results = Vec::with_capacity(ids.len());
        for id in &ids {
            results.push(match self.remove_container(id, force).await {
                Ok(()) => json!({ "id": id, "ok": true }),
                Err(e) => json!({ "id": id, "ok": false, "error": e }),
            });
        }
        ok(json!({ "results": results }))
    }

    async fn h_image_list(&self, args: &Args) -> CallToolResult {
        let search = match args.opt_str("search") {
            Ok(v) => v.map(|s| s.to_ascii_lowercase()),
            Err(e) => return fail(e.to_string()),
        };
        let history_of = match args.opt_str("history_of") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let mut images = match self.list_images().await {
            Ok(imgs) => imgs,
            Err(e) => return fail(e),
        };
        if let Some(ref q) = search {
            images.retain(|img| {
                img.tags.iter().any(|t| t.to_ascii_lowercase().contains(q))
                    || img.id.to_ascii_lowercase().contains(q)
            });
        }
        if let Some(target) = history_of {
            let history = self.image_history(&target).await;
            return match history {
                Ok(h) => ok(json!({ "images": images, "history_of": target, "history": h })),
                Err(e) => ok(json!({ "images": images, "history_of": target, "history_error": e })),
            };
        }
        ok(json!(images))
    }

    async fn h_image_transfer(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum("action", &["pull", "push", "tag"]) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };
        match action.as_str() {
            "pull" => {
                let images = match args.id_or_ids("image", "images") {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                if images.len() == 1 {
                    return done_unit(
                        crate::commands::images::pull_image_core(
                            &self.state,
                            self.app_ref(),
                            images.into_iter().next().unwrap(),
                        )
                        .await,
                    );
                }
                let mut results = Vec::with_capacity(images.len());
                for img in images {
                    let r = crate::commands::images::pull_image_core(
                        &self.state,
                        self.app_ref(),
                        img.clone(),
                    )
                    .await;
                    results.push(match r {
                        Ok(()) => json!({ "image": img, "ok": true }),
                        Err(e) => json!({ "image": img, "ok": false, "error": e }),
                    });
                }
                ok(json!({ "results": results }))
            }
            "push" => match args.req_str("image") {
                Ok(img) => done_unit(
                    crate::commands::images::push_image_core(&self.state, self.app_ref(), img)
                        .await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "tag" => match (
                args.req_str("id"),
                args.req_str("repo"),
                args.req_str("tag"),
            ) {
                (Ok(id), Ok(repo), Ok(tag)) => done_unit(self.tag_image(&id, &repo, &tag).await),
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_image_remove(&self, args: &Args) -> CallToolResult {
        let prune = match args.bool_or("prune", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        if prune {
            return done(self.prune_images().await);
        }
        let ids = match args.id_or_ids("id", "ids") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let force = match args.bool_or("force", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        if ids.len() == 1 {
            return done_unit(self.remove_image(&ids[0], force).await);
        }
        let mut results = Vec::with_capacity(ids.len());
        for id in &ids {
            results.push(match self.remove_image(id, force).await {
                Ok(()) => json!({ "id": id, "ok": true }),
                Err(e) => json!({ "id": id, "ok": false, "error": e }),
            });
        }
        ok(json!({ "results": results }))
    }

    async fn h_volume_ops(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum("action", &["create", "backup"]) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };
        match action.as_str() {
            "create" => done_unit(self.create_volume(args).await),
            "backup" => match (args.req_str("name"), args.opt_str("dest_dir")) {
                (Ok(name), Ok(dest_dir)) => done(
                    crate::commands::compose_extra::volume_backup_core(
                        &self.state,
                        name,
                        dest_dir,
                        None,
                    )
                    .await
                    .map(|archive| json!({ "archive": archive })),
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_volume_remove(&self, args: &Args) -> CallToolResult {
        let prune_flag = match args.bool_or("prune", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let action = match args.opt_enum("action", &["remove", "prune", "restore"]) {
            Ok(Some(a)) => a,
            Ok(None) => {
                if prune_flag {
                    "prune".to_string()
                } else {
                    "remove".to_string()
                }
            }
            Err(e) => return fail(e.to_string()),
        };
        match action.as_str() {
            "prune" => done(crate::commands::volumes::prune_volumes_core(&self.state).await),
            "restore" => match (args.req_str("name"), args.req_str("archive")) {
                (Ok(name), Ok(archive)) => done_unit(
                    crate::commands::compose_extra::volume_restore_core(
                        &self.state,
                        name,
                        archive,
                        None,
                    )
                    .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "remove" => {
                let names = match args.id_or_ids("name", "names") {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                let force = match args.bool_or("force", false) {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                if names.len() == 1 {
                    return done_unit(
                        crate::commands::volumes::remove_volume_core(&self.state, &names[0], force)
                            .await,
                    );
                }
                let mut results = Vec::with_capacity(names.len());
                for name in &names {
                    let r =
                        crate::commands::volumes::remove_volume_core(&self.state, name, force)
                            .await;
                    results.push(match r {
                        Ok(()) => json!({ "name": name, "ok": true }),
                        Err(e) => json!({ "name": name, "ok": false, "error": e }),
                    });
                }
                ok(json!({ "results": results }))
            }
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_network_ops(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum("action", &["create", "repair_container"]) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };
        match action.as_str() {
            "create" => done_unit(self.create_network(args).await),
            "repair_container" => {
                let id = match args.req_str("container_id") {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                let old_network = args.opt_str("old_network").ok().flatten().unwrap_or_default();
                let target_network = args
                    .opt_str("target_network")
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| "bridge".into());
                let recreate = args.bool_or("recreate_if_missing", true).unwrap_or(true);
                done(
                    crate::commands::networks::repair_container_network_core(
                        &self.state,
                        &id,
                        &old_network,
                        &target_network,
                        recreate,
                    )
                    .await,
                )
            }
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_network_remove(&self, args: &Args) -> CallToolResult {
        let prune = match args.bool_or("prune", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        if prune {
            return done(crate::commands::networks::prune_networks_core(&self.state).await);
        }
        let ids = match args.id_or_ids("id", "ids") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        if ids.len() == 1 {
            return done_unit(
                crate::commands::networks::remove_network_core(&self.state, &ids[0]).await,
            );
        }
        let mut results = Vec::with_capacity(ids.len());
        for id in &ids {
            let r = crate::commands::networks::remove_network_core(&self.state, id).await;
            results.push(match r {
                Ok(()) => json!({ "id": id, "ok": true }),
                Err(e) => json!({ "id": id, "ok": false, "error": e }),
            });
        }
        ok(json!({ "results": results }))
    }

    #[allow(dead_code)]
    fn _keep_value_import(_: Value) {}
}

fn parse_since_timestamp(raw: &str) -> Result<i64, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("since must not be empty".into());
    }
    if let Ok(ts) = s.parse::<i64>() {
        return Ok(ts);
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_secs() as i64;
    let (num_part, mult) = if let Some(n) = s.strip_suffix('s') {
        (n, 1)
    } else if let Some(n) = s.strip_suffix('m') {
        (n, 60)
    } else if let Some(n) = s.strip_suffix('h') {
        (n, 3600)
    } else if let Some(n) = s.strip_suffix('d') {
        (n, 86400)
    } else {
        return Err(format!(
            "invalid since '{s}': expected unix seconds or duration like '10m', '1h', '2d'"
        ));
    };
    let n: i64 = num_part
        .trim()
        .parse()
        .map_err(|_| format!("invalid since duration '{s}'"))?;
    Ok(now.saturating_sub(n.saturating_mul(mult)))
}
