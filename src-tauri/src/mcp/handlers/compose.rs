//! Handlers for `compose_*` tools.

use std::path::Path;

use rmcp::model::CallToolResult;
use serde_json::json;

use crate::mcp::args::Args;
use crate::mcp::server::{
    check_yaml_size, done, done_unit, fail, ok, truncate_tail, McpServer, MAX_TOOL_TEXT,
};
use crate::mcp::tools::ToolSpec;

impl McpServer {
    pub(crate) async fn handle_compose_domain(
        &self,
        spec: &ToolSpec,
        args: &Args,
    ) -> CallToolResult {
        match spec.name {
            "compose_list" => self.h_compose_list(args).await,
            "compose_inspect" => self.h_compose_inspect(args).await,
            "compose_ops" => self.h_compose_ops(args).await,
            "compose_write" => self.h_compose_write(args).await,
            "compose_apply" => self.h_compose_apply(args).await,
            _ => fail(format!("unhandled tool '{}'", spec.name)),
        }
    }

    async fn h_compose_list(&self, args: &Args) -> CallToolResult {
        let scan_dir = match args.opt_str("scan_dir") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let depth = match args.opt_u32("depth") {
            Ok(v) => v.map(|d| d.min(6)),
            Err(e) => return fail(e.to_string()),
        };
        let include_alerts = match args.bool_or("include_alerts", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };

        let projects = match crate::commands::compose::list_compose_projects_core(&self.state).await
        {
            Ok(p) => p,
            Err(e) => return fail(e),
        };
        let mut out = json!({ "projects": projects });

        if let Some(dir) = scan_dir {
            match crate::commands::compose::compose_scan_core(&dir, depth).await {
                Ok(found) => out["scanned"] = json!(found),
                Err(e) => out["scan_error"] = json!(e),
            }
        }
        if include_alerts {
            out["alerts"] = json!(crate::commands::compose_watch::compose_recent_alerts());
        }
        ok(out)
    }

    async fn h_compose_inspect(&self, args: &Args) -> CallToolResult {
        if let Ok(Some(ids)) = args.opt_str_vec("from_container_ids") {
            if !ids.is_empty() {
                let project = match args.opt_str("project") {
                    Ok(Some(p)) => p,
                    Ok(None) => "generated-stack".to_string(),
                    Err(e) => return fail(e.to_string()),
                };
                return done(
                    crate::commands::compose_extra::compose_from_containers_core(
                        &self.state,
                        ids,
                        project,
                    )
                    .await
                    .map(|yaml| json!({ "generated_yaml": yaml })),
                );
            }
        }

        let file_path = match args.opt_str("file_path") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let read_file = match args.bool_or("read_file", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let validate = match args.bool_or("validate", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let merged_config = match args.bool_or("merged_config", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let content = match args.opt_str("content") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let read_env = match args.bool_or("read_env", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let env_file = match args.opt_str("env_file") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let reveal_env = match args.bool_or("reveal_env", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let check_updates = match args.bool_or("check_image_updates", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let force_update = match args.bool_or("force_update_check", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let include_volumes = match args.bool_or("include_volumes", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let project = match args.opt_str("project") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let logs_tail = match args.opt_u64("logs_tail") {
            Ok(v) => v.map(|n| n.min(5000) as usize),
            Err(e) => return fail(e.to_string()),
        };
        let services = match args.opt_str_vec("services") {
            Ok(v) => v.unwrap_or_default(),
            Err(e) => return fail(e.to_string()),
        };

        if let Some(ref yaml) = content {
            if let Err(e) = check_yaml_size(yaml, "compose YAML") {
                return fail(e);
            }
        }

        // If only `project` + `include_volumes` is requested without `file_path`.
        if file_path.is_none() {
            if include_volumes {
                if let Some(proj) = project {
                    return done(
                        crate::commands::compose_extra::compose_project_volumes_core(
                            &self.state,
                            proj,
                        )
                        .await
                        .map(|volumes| json!({ "volumes": volumes })),
                    );
                }
            }
            return fail("missing required argument 'file_path' (or 'from_container_ids')");
        }
        let path = file_path.unwrap();

        let default_read = !read_file
            && !validate
            && !merged_config
            && !read_env
            && !check_updates
            && !include_volumes
            && logs_tail.is_none();

        let mut out = json!({ "file_path": path });

        if read_file || default_read {
            match crate::commands::compose::compose_read_file(path.clone()).await {
                Ok(text) => out["file_content"] = json!(truncate_tail(text, MAX_TOOL_TEXT)),
                Err(e) => out["file_error"] = json!(e),
            }
        }
        if validate {
            match crate::commands::compose::compose_validate_core(
                &path,
                content,
                env_file.as_deref(),
            )
            .await
            {
                Ok(v) => out["validation"] = json!(v),
                Err(e) => out["validation_error"] = json!(e),
            }
        }
        if merged_config {
            match crate::commands::compose_extra::compose_merged_config_core(
                &self.state,
                path.clone(),
                env_file.clone(),
            )
            .await
            {
                Ok(yaml) => out["merged_config"] = json!(truncate_tail(yaml, MAX_TOOL_TEXT)),
                Err(e) => out["merged_config_error"] = json!(e),
            }
        }
        if read_env {
            match crate::commands::compose::compose_read_env(path.clone(), env_file).await {
                Ok(info) => {
                    let values: serde_json::Map<String, serde_json::Value> =
                        crate::commands::compose_extra::env_entries(&info.content)
                            .into_iter()
                            .map(|(k, v)| {
                                let shown = if !reveal_env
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
                    out["env"] = json!({ "path": info.path, "exists": info.exists, "values": values });
                }
                Err(e) => out["env_error"] = json!(e),
            }
        }
        if check_updates {
            match crate::commands::compose_extra::compose_image_updates_core(
                &self.state,
                path.clone(),
                Some(force_update),
            )
            .await
            {
                Ok(u) => out["image_updates"] = json!(u),
                Err(e) => out["image_updates_error"] = json!(e),
            }
        }
        if include_volumes {
            let proj_name = match project {
                Some(p) => Some(p),
                None => Path::new(&path)
                    .parent()
                    .and_then(|p| p.file_name())
                    .map(|n| n.to_string_lossy().into_owned()),
            };
            if let Some(proj) = proj_name {
                match crate::commands::compose_extra::compose_project_volumes_core(
                    &self.state,
                    proj,
                )
                .await
                {
                    Ok(v) => out["volumes"] = json!(v),
                    Err(e) => out["volumes_error"] = json!(e),
                }
            }
        }
        if let Some(tail) = logs_tail {
            match crate::commands::compose::compose_logs_core(&path, tail, &services).await {
                Ok(logs) => out["logs"] = json!(truncate_tail(logs, MAX_TOOL_TEXT)),
                Err(e) => out["logs_error"] = json!(e),
            }
        }
        ok(out)
    }

    async fn h_compose_ops(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &["pin", "unpin", "pull", "build", "export", "clear_alerts"],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "pin" | "unpin" => match args.req_str("file_path") {
                Ok(path) => done(
                    crate::commands::compose::compose_pin_core(
                        &self.state,
                        &path,
                        action == "pin",
                    )
                    .await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "pull" => {
                let path = match args.req_str("file_path") {
                    Ok(p) => p,
                    Err(e) => return fail(e.to_string()),
                };
                let services = match args.opt_str_vec("services") {
                    Ok(s) => s.unwrap_or_default(),
                    Err(e) => return fail(e.to_string()),
                };
                let ignore_pull_failures = match args.bool_or("ignore_pull_failures", false) {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                let opts = crate::docker::compose::PullOptions {
                    services,
                    ignore_failures: ignore_pull_failures,
                };
                done(
                    crate::commands::compose_extra::compose_pull_core(
                        &self.state,
                        path,
                        Some(opts),
                        None,
                    )
                    .await,
                )
            }
            "build" => {
                let path = match args.req_str("file_path") {
                    Ok(p) => p,
                    Err(e) => return fail(e.to_string()),
                };
                let services = match args.opt_str_vec("services") {
                    Ok(s) => s.unwrap_or_default(),
                    Err(e) => return fail(e.to_string()),
                };
                let no_cache = match args.bool_or("no_cache", false) {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                let pull = match args.bool_or("pull", false) {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                let opts = crate::docker::compose::BuildOptions {
                    services,
                    no_cache,
                    pull,
                };
                done(
                    crate::commands::compose_extra::compose_build_core(
                        &self.state,
                        path,
                        Some(opts),
                        None,
                    )
                    .await,
                )
            }
            "export" => match (
                args.req_str("file_path"),
                args.opt_str("dest_dir"),
                args.bool_or("include_env", true),
                args.bool_or("mask_secrets", true),
            ) {
                (Ok(path), Ok(dest_dir), Ok(include_env), Ok(mask_secrets)) => done(
                    crate::commands::compose_extra::compose_export_core(
                        &self.state,
                        path,
                        dest_dir,
                        include_env,
                        mask_secrets,
                    )
                    .await
                    .map(|archive| json!({ "archive": archive })),
                ),
                (Err(e), ..)
                | (_, Err(e), ..)
                | (_, _, Err(e), _)
                | (.., Err(e)) => fail(e.to_string()),
            },
            "clear_alerts" => match args.opt_str("project") {
                Ok(project) => {
                    crate::commands::compose_watch::compose_clear_alerts(project);
                    ok(json!({ "ok": true }))
                }
                Err(e) => fail(e.to_string()),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_compose_write(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &[
                "save_file",
                "set_env",
                "create_project",
                "from_containers",
                "import",
            ],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "save_file" => match (
                args.req_str("file_path"),
                args.req_str("content"),
                args.opt_str("original"),
            ) {
                (Ok(path), Ok(content), Ok(original)) => {
                    if let Err(e) = check_yaml_size(&content, "compose YAML") {
                        return fail(e);
                    }
                    if let Some(ref o) = original {
                        if let Err(e) = check_yaml_size(o, "original compose YAML") {
                            return fail(e);
                        }
                    }
                    let original = match original {
                        Some(o) => Ok(o),
                        None => crate::commands::compose::compose_read_file(path.clone()).await,
                    };
                    match original {
                        Ok(original) => done_unit(
                            crate::commands::compose::compose_save_file(path, content, original)
                                .await,
                        ),
                        Err(e) => fail(e),
                    }
                }
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "set_env" => match (
                args.req_str("file_path"),
                args.req_str_map("set"),
                args.opt_str("env_file"),
                args.opt_str_vec("unset"),
            ) {
                (Ok(path), Ok(set), Ok(env), Ok(unset)) => {
                    let unset = unset.unwrap_or_default();
                    let set: std::collections::BTreeMap<String, String> = set.into_iter().collect();
                    let res = async {
                        let info =
                            crate::commands::compose::compose_read_env(path.clone(), env.clone())
                                .await?;
                        let next =
                            crate::commands::compose_extra::env_apply(&info.content, &set, &unset)?;
                        let original = info.exists.then_some(info.content);
                        crate::commands::compose::compose_save_env(path, env, next, original).await
                    }
                    .await;
                    done_unit(res)
                }
                (Err(e), ..)
                | (_, Err(e), ..)
                | (_, _, Err(e), _)
                | (.., Err(e)) => fail(e.to_string()),
            },
            "create_project" => match (
                args.req_str("dir"),
                args.req_str("content"),
                args.opt_str("env_content"),
            ) {
                (Ok(dir), Ok(content), Ok(env)) => {
                    if let Err(e) = check_yaml_size(&content, "compose YAML") {
                        return fail(e);
                    }
                    done(
                        crate::commands::compose_extra::compose_create_project_core(
                            &self.state,
                            dir,
                            content,
                            env,
                        )
                        .await
                        .map(|file_path| json!({ "file_path": file_path })),
                    )
                }
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "from_containers" => match (args.req_str_vec("container_ids"), args.req_str("project"))
            {
                (Ok(ids), Ok(project)) => done(
                    crate::commands::compose_extra::compose_from_containers_core(
                        &self.state,
                        ids,
                        project,
                    )
                    .await
                    .map(|yaml| json!({ "yaml": yaml })),
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "import" => match (args.req_str("archive"), args.req_str("dest_dir")) {
                (Ok(archive), Ok(dest_dir)) => done(
                    crate::commands::compose_extra::compose_import_core(
                        &self.state,
                        archive,
                        dest_dir,
                    )
                    .await
                    .map(|file_path| json!({ "file_path": file_path })),
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_compose_apply(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &["up", "down", "start", "stop", "restart", "scale", "rm_service"],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "up" => {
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
                    Ok((
                        path,
                        profiles,
                        env_file,
                        skip_override,
                        force_recreate,
                        remove_orphans,
                        services,
                    )) => {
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
            "down" => match (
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
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "start" | "stop" | "restart" | "scale" | "rm_service" => {
                let svc_action = if action == "rm_service" {
                    "rm"
                } else {
                    action.as_str()
                };
                match (
                    args.req_str("project"),
                    args.req_str("service"),
                    args.opt_str("file_path"),
                    args.opt_u32("replicas"),
                ) {
                    (Ok(project), Ok(service), Ok(file), Ok(replicas)) => done(
                        crate::commands::compose::compose_service_action_core(
                            &project,
                            file.as_deref(),
                            &service,
                            svc_action,
                            replicas,
                            None,
                        )
                        .await,
                    ),
                    (Err(e), ..)
                    | (_, Err(e), ..)
                    | (_, _, Err(e), _)
                    | (.., Err(e)) => fail(e.to_string()),
                }
            }
            _ => fail(format!("unknown action '{action}'")),
        }
    }
}
