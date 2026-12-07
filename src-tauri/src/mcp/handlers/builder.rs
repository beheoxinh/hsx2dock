//! Handlers for `builder_*` tools (BuildKit, Bake, Dockerfile lint, Trivy).

use rmcp::model::CallToolResult;
use serde_json::{json, Value};

use crate::mcp::args::Args;
use crate::mcp::server::{
    agent_project_paths_allowed, agent_project_read_paths_allowed, done, done_unit, fail,
    object_arg, ok, truncate_tail, McpServer, MAX_TOOL_TEXT,
};
use crate::mcp::tools::ToolSpec;

impl McpServer {
    pub(crate) async fn handle_builder_domain(
        &self,
        spec: &ToolSpec,
        args: &Args,
    ) -> CallToolResult {
        match spec.name {
            "builder_overview" => self.h_builder_overview(args).await,
            "builder_inspect" => self.h_builder_inspect(args).await,
            "builder_scan" => self.h_builder_scan(args).await,
            "builder_build" => self.h_builder_build(args).await,
            "builder_cleanup" => self.h_builder_cleanup(args).await,
            _ => fail(format!("unhandled tool '{}'", spec.name)),
        }
    }

    async fn h_builder_overview(&self, args: &Args) -> CallToolResult {
        let include_projects = match args.bool_or("include_projects", true) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let include_history = match args.bool_or("include_history", true) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let project_arg = match args.opt_str("project") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let history_limit = match args.u64_or("history_limit", 20) {
            Ok(v) => v.min(1000) as usize,
            Err(e) => return fail(e.to_string()),
        };
        let include_instances = match args.bool_or("include_instances", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let include_cache = match args.bool_or("include_cache", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let builder_name = match args.opt_str("builder") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let cache_top = match args.u64_or("cache_top", 20) {
            Ok(v) => v.min(500) as usize,
            Err(e) => return fail(e.to_string()),
        };

        let status = match crate::commands::builder::status_core(self.state.clone()).await {
            Ok(s) => s,
            Err(e) => return fail(e),
        };
        let mut out = json!({ "status": status });

        if include_projects {
            match self.load_builder_projects_masked().await {
                Ok(list) => out["projects"] = json!(list),
                Err(e) => out["projects_error"] = json!(e),
            }
        }
        if include_history {
            let project_id = match project_arg {
                Some(k) => match self.find_builder_project(&k).await {
                    Some(p) => Some(p.id),
                    None => return fail(format!("No build project '{k}'")),
                },
                None => None,
            };
            match self
                .load_builder_runs(project_id.as_deref(), history_limit)
                .await
            {
                Ok(runs) => out["history"] = json!(runs),
                Err(e) => out["history_error"] = json!(e),
            }
        }
        if include_instances {
            let inst = crate::commands::builder_tools::instances_core(&self.state).await;
            let binfmt = crate::commands::builder_tools::binfmt_status_core(&self.state).await;
            match (inst, binfmt) {
                (Ok(i), Ok(b)) => out["buildx"] = json!({ "builders": i, "emulation": b }),
                (Err(e), _) | (_, Err(e)) => out["buildx_error"] = json!(e),
            }
        }
        if include_cache {
            match crate::commands::builder_tools::cache_usage_core(&self.state, builder_name).await
            {
                Ok(mut u) => {
                    let records = u.records.len();
                    u.records.truncate(cache_top);
                    out["cache"] = json!({
                        "total": u.total,
                        "reclaimable": u.reclaimable,
                        "shared": u.shared,
                        "record_count": records,
                        "by_type": u.by_type,
                        "largest": u.records,
                    });
                }
                Err(e) => out["cache_error"] = json!(e),
            }
        }
        ok(out)
    }

    async fn h_builder_inspect(&self, args: &Args) -> CallToolResult {
        if let Ok(Some(run_id)) = args.opt_str("run_id") {
            let tail = match args.u64_or("tail", 200) {
                Ok(v) => v.min(5000) as usize,
                Err(e) => return fail(e.to_string()),
            };
            return match crate::commands::builder::builder_run_detail(run_id).await {
                Ok(d) => {
                    let n = d.logs.len();
                    let raw_logs: Vec<String> = d
                        .logs
                        .iter()
                        .skip(n.saturating_sub(tail))
                        .map(|l| l.text.clone())
                        .collect();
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
            };
        }

        let project_key = match args.opt_str("project") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let mut context_dir = match args.opt_str("context_dir") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let mut dockerfile = match args.opt_str("dockerfile") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let mut bake_files = match args.opt_str_vec("bake_files") {
            Ok(v) => v.unwrap_or_default(),
            Err(e) => return fail(e.to_string()),
        };
        let content = match args.opt_str("content") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };

        if let Some(ref key) = project_key {
            let Some(p) = self.find_builder_project(key).await else {
                return fail(format!("No build project '{key}'"));
            };
            if let Err(e) = agent_project_read_paths_allowed(&p) {
                return fail(e);
            }
            if context_dir.is_none() {
                context_dir = Some(p.context_dir);
            }
            if dockerfile.is_none() {
                dockerfile = Some(p.dockerfile);
            }
            if bake_files.is_empty() {
                bake_files = p.bake_files;
            }
        }

        let want_lint = args.bool_or("lint", false).unwrap_or(false);
        let want_ctx = args.bool_or("context_size", false).unwrap_or(false);
        let want_stages = args.bool_or("stages", false).unwrap_or(false);
        let want_bake = args.bool_or("bake_plan", false).unwrap_or(false);

        if !want_lint && !want_ctx && !want_stages && !want_bake {
            return fail(
                "pass 'run_id', or set at least one of 'lint', 'context_size', 'stages', or 'bake_plan'",
            );
        }

        let mut out = json!({});
        let df_name = dockerfile.unwrap_or_else(|| "Dockerfile".to_string());

        if want_lint {
            if let Some(ref raw) = content {
                out["lint"] = json!(crate::commands::builder::builder_lint_dockerfile(raw.clone()));
            } else if let Some(ref dir) = context_dir {
                match crate::commands::builder::builder_read_file(dir.clone(), df_name.clone())
                    .await
                {
                    Ok(f) => {
                        out["lint"] =
                            json!(crate::commands::builder::builder_lint_dockerfile(f.content));
                    }
                    Err(e) => out["lint_error"] = json!(e),
                }
            } else {
                out["lint_error"] = json!("lint requires 'content', 'project', or 'context_dir'");
            }
        }

        if want_ctx {
            if let Some(ref dir) = context_dir {
                match crate::commands::builder::builder_context_size(dir.clone(), df_name.clone())
                    .await
                {
                    Ok(sz) => out["context_size"] = json!(sz),
                    Err(e) => out["context_size_error"] = json!(e),
                }
            } else {
                out["context_size_error"] =
                    json!("context_size requires 'project' or 'context_dir'");
            }
        }

        if want_stages {
            if let Some(ref raw) = content {
                out["stages"] = json!(crate::docker::buildx::parse_stages(raw));
            } else if let Some(ref dir) = context_dir {
                match crate::commands::builder::builder_dockerfile_stages(
                    dir.clone(),
                    df_name.clone(),
                )
                .await
                {
                    Ok(s) => out["stages"] = json!(s),
                    Err(e) => out["stages_error"] = json!(e),
                }
            } else {
                out["stages_error"] = json!("stages requires 'content', 'project', or 'context_dir'");
            }
        }

        if want_bake {
            if let Some(ref dir) = context_dir {
                match crate::commands::builder_tools::bake_plan_core(
                    &self.state,
                    dir.clone(),
                    bake_files,
                )
                .await
                {
                    Ok(plan) => out["bake_plan"] = json!(plan),
                    Err(e) => out["bake_plan_error"] = json!(e),
                }
            } else {
                out["bake_plan_error"] = json!("bake_plan requires 'project' or 'context_dir'");
            }
        }
        ok(out)
    }

    async fn h_builder_scan(&self, args: &Args) -> CallToolResult {
        let image = match args.req_str("image") {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let cached_only = match args.bool_or("cached_only", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let top = match args.u64_or("top", 30) {
            Ok(v) => v.min(500) as usize,
            Err(e) => return fail(e.to_string()),
        };

        if cached_only {
            return match crate::commands::builder_tools::builder_last_scan(image).await {
                Ok(Some(mut r)) => {
                    r.vulnerabilities.truncate(top);
                    ok(json!(r))
                }
                Ok(None) => ok(json!({ "cached": null })),
                Err(e) => fail(e),
            };
        }

        match crate::commands::builder_tools::scan_core(
            self.app_ref(),
            &self.state,
            &image,
            Vec::new(),
        )
        .await
        {
            Ok(mut r) => {
                r.vulnerabilities.truncate(top);
                done(Ok(r))
            }
            Err(e) => fail(e),
        }
    }

    async fn h_builder_build(&self, args: &Args) -> CallToolResult {
        let action = match args.opt_enum(
            "action",
            &[
                "start",
                "cancel",
                "save_project",
                "instance_create",
                "instance_use",
                "instance_bootstrap",
                "instance_stop",
            ],
        ) {
            Ok(Some(a)) => a,
            Ok(None) => "start".to_string(),
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "cancel" => match args.req_str("run_id") {
                Ok(id) => done_unit(
                    crate::commands::builder::cancel_core(self.app_ref(), &self.state, &id).await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "save_project" => match object_arg::<crate::commands::builder::BuildProject>(
                args,
                "project_spec",
            ) {
                Ok(p) => match agent_project_paths_allowed(&p) {
                    Err(e) => fail(e),
                    Ok(()) => {
                        let r = tokio::task::spawn_blocking(move || {
                            crate::commands::builder::save_project_core(p)
                        })
                        .await
                        .map_err(|e| e.to_string())
                        .and_then(|r| r);
                        if r.is_ok() {
                            if let Some(app) = self.app_ref() {
                                crate::commands::builder::sync_watches(Some(app), &self.state);
                                self.emit_ui("builder-projects-changed", ());
                            }
                        }
                        done(r)
                    }
                },
                Err(e) => fail(e),
            },
            "instance_create" => {
                let Some(val) = args.opt_value("instance") else {
                    return fail("missing required argument 'instance'");
                };
                match serde_json::from_value::<crate::commands::builder_tools::CreateInstance>(val)
                {
                    Ok(o) => done(
                        crate::commands::builder_tools::instance_create_core(&self.state, o).await,
                    ),
                    Err(e) => fail(format!("argument 'instance' is invalid: {e}")),
                }
            }
            "instance_use" | "instance_bootstrap" | "instance_stop" => {
                let name = match args.req_str("instance_name") {
                    Ok(n) => n,
                    Err(e) => return fail(e.to_string()),
                };
                let act = action.strip_prefix("instance_").unwrap_or(&action);
                done(
                    crate::commands::builder_tools::instance_action_core(&self.state, &name, act)
                        .await,
                )
            }
            "start" => {
                let no_cache = match args.opt_bool("no_cache") {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                let pull = match args.opt_bool("pull") {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                let wait = match args.bool_or("wait", false) {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };

                let run_res = if let Some(spec_val) = args.opt_value("project_spec") {
                    match serde_json::from_value::<crate::commands::builder::BuildProject>(spec_val)
                    {
                        Ok(mut p) => {
                            if p.id.is_empty() {
                                p.id = format!("adhoc-{}", uuid::Uuid::new_v4());
                            }
                            if p.name.trim().is_empty() {
                                p.name = "adhoc".into();
                            }
                            if let Err(e) = agent_project_paths_allowed(&p) {
                                return fail(e);
                            }
                            crate::commands::builder::start_project_core(
                                self.app_ref(),
                                &self.state,
                                p,
                                no_cache,
                                pull,
                                "mcp",
                            )
                            .await
                        }
                        Err(e) => return fail(format!("argument 'project_spec' is invalid: {e}")),
                    }
                } else if let Ok(Some(key)) = args.opt_str("project") {
                    let Some(p) = self.find_builder_project(&key).await else {
                        return fail(format!("No build project '{key}'"));
                    };
                    if let Err(e) = agent_project_paths_allowed(&p) {
                        return fail(e);
                    }
                    crate::commands::builder::start_core(
                        self.app_ref(),
                        &self.state,
                        &p.id,
                        no_cache,
                        pull,
                        "mcp",
                    )
                    .await
                } else if let Ok(Some(ctx)) = args.opt_str("context_dir") {
                    let tags = match args.req_str_vec("tags") {
                        Ok(t) => t,
                        Err(e) => return fail(e.to_string()),
                    };
                    let df = args
                        .opt_str("dockerfile")
                        .ok()
                        .flatten()
                        .unwrap_or_else(|| "Dockerfile".into());
                    let build_args = args
                        .req_str_map("build_args")
                        .unwrap_or_default()
                        .into_iter()
                        .map(|(key, value)| crate::docker::models::BuildArg { key, value })
                        .collect();
                    let target = args.opt_str("target").ok().flatten().unwrap_or_default();
                    let platforms = args.opt_str_vec("platforms").ok().flatten().unwrap_or_default();
                    let p = crate::commands::builder::BuildProject {
                        id: format!("adhoc-{}", uuid::Uuid::new_v4()),
                        name: "adhoc".into(),
                        context_dir: ctx,
                        dockerfile: df,
                        tags,
                        build_args,
                        target,
                        platforms,
                        kind: "dockerfile".into(),
                        output: "load".into(),
                        ..Default::default()
                    };
                    if let Err(e) = agent_project_paths_allowed(&p) {
                        return fail(e);
                    }
                    crate::commands::builder::start_project_core(
                        self.app_ref(),
                        &self.state,
                        p,
                        no_cache,
                        pull,
                        "mcp",
                    )
                    .await
                } else {
                    return fail("pass 'project', 'project_spec', or 'context_dir' + 'tags'");
                };

                match run_res {
                    Err(e) => fail(e),
                    Ok(run) if !wait => done(Ok::<_, String>(run)),
                    Ok(run) => {
                        let fin = crate::commands::builder::wait_for(
                            &run.id,
                            std::time::Duration::from_secs(1800),
                        )
                        .await
                        .unwrap_or(run);
                        let mut out = json!({ "run": fin });
                        if fin.status == crate::commands::builder::RunStatus::Failed {
                            if let Ok(d) =
                                crate::commands::builder::builder_run_detail(fin.id.clone()).await
                            {
                                let tail: Vec<String> = d
                                    .logs
                                    .iter()
                                    .rev()
                                    .take(60)
                                    .rev()
                                    .map(|l| l.text.clone())
                                    .collect();
                                out["log_tail"] = json!(tail);
                            }
                        }
                        ok(out)
                    }
                }
            }
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_builder_cleanup(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &[
                "delete_project",
                "delete_run",
                "clear_history",
                "prune_cache",
                "remove_instance",
                "export_sbom",
            ],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "delete_project" => {
                let key = match args.req_str("project") {
                    Ok(k) => k,
                    Err(e) => return fail(e.to_string()),
                };
                let Some(p) = self.find_builder_project(&key).await else {
                    return fail(format!("No build project '{key}'"));
                };
                let res = crate::commands::builder::delete_project_core(p.id).await;
                if res.is_ok() {
                    if let Some(app) = self.app_ref() {
                        crate::commands::builder::sync_watches(Some(app), &self.state);
                        self.emit_ui("builder-projects-changed", ());
                    }
                }
                done_unit(res)
            }
            "delete_run" => match args.req_str("run_id") {
                Ok(id) => done_unit(crate::commands::builder::builder_delete_run(id).await),
                Err(e) => fail(e.to_string()),
            },
            "clear_history" => {
                let proj_id = match args.opt_str("project") {
                    Ok(Some(k)) => match self.find_builder_project(&k).await {
                        Some(p) => Some(p.id),
                        None => return fail(format!("No build project '{k}'")),
                    },
                    Ok(None) => None,
                    Err(e) => return fail(e.to_string()),
                };
                done(
                    crate::commands::builder::builder_clear_history(proj_id)
                        .await
                        .map(|removed| json!({ "removed": removed })),
                )
            }
            "prune_cache" => {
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
                    Ok(o) => done(
                        crate::commands::builder_tools::cache_prune_core(&self.state, o)
                            .await
                            .map(|b| json!({ "reclaimed_bytes": b })),
                    ),
                    Err(e) => fail(e.to_string()),
                }
            }
            "remove_instance" => match args.req_str("instance_name") {
                Ok(name) => done(
                    crate::commands::builder_tools::instance_action_core(
                        &self.state,
                        &name,
                        "remove",
                    )
                    .await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "export_sbom" => match (
                args.req_str("image"),
                args.req_str("dest"),
                args.opt_str("format"),
            ) {
                (Ok(image), Ok(dest), Ok(format)) => {
                    let format = format.unwrap_or_else(|| "cyclonedx".to_string());
                    done(
                        crate::commands::builder_tools::sbom_core(
                            &self.state,
                            &image,
                            &format,
                            &dest,
                        )
                        .await
                        .map(|path| json!({ "written": path })),
                    )
                }
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }
}
