//! Handlers for `cluster_*` and `helm_*` tools (kind, Kubernetes, Helm).

use rmcp::model::CallToolResult;
use serde_json::json;

use crate::commands::{kind, kind_access};
use crate::mcp::args::Args;
use crate::mcp::handlers::camel_args;
use crate::mcp::server::{
    agent_cluster_create_allowed, check_yaml_size, done, done_unit, fail, ok, truncate_tail,
    McpServer, MAX_TOOL_TEXT,
};
use crate::mcp::tools::ToolSpec;

impl McpServer {
    pub(crate) async fn handle_kubernetes_domain(
        &self,
        spec: &ToolSpec,
        args: &Args,
    ) -> CallToolResult {
        match spec.name {
            "cluster_list" => self.h_cluster_list(args).await,
            "cluster_inspect" => self.h_cluster_inspect(args).await,
            "cluster_resources" => self.h_cluster_resources(args).await,
            "cluster_logs" => self.h_cluster_logs(args).await,
            "cluster_lifecycle" => self.h_cluster_lifecycle(args).await,
            "cluster_networking" => self.h_cluster_networking(args).await,
            "cluster_workload_mutate" => self.h_cluster_workload_mutate(args).await,
            "cluster_delete" => self.h_cluster_delete(args).await,
            "helm_query" => self.h_helm_query(args).await,
            "helm_manage" => self.h_helm_manage(args).await,
            _ => fail(format!("unhandled tool '{}'", spec.name)),
        }
    }

    async fn h_cluster_list(&self, args: &Args) -> CallToolResult {
        let include_node_images = args.bool_or("include_node_images", false).unwrap_or(false);
        let include_snapshots = args.bool_or("include_snapshots", false).unwrap_or(false);
        let include_orphans = args.bool_or("include_orphans", false).unwrap_or(false);
        let include_registry = args.bool_or("include_registry", false).unwrap_or(false);
        let include_portforwards = args.bool_or("include_portforwards", false).unwrap_or(false);

        let clusters = match kind::list_kind_clusters_core(&self.state).await {
            Ok(c) => c,
            Err(e) => return fail(e),
        };
        let mut out = json!({
            "kind_status": crate::docker::kind::kind_status(&self.state.kind),
            "k8s_tools": crate::commands::k8s_tools::k8s_tools_status(),
            "clusters": clusters,
        });

        if include_node_images {
            out["node_images"] =
                json!(crate::commands::kind_spec::list_kind_node_images_core(&self.state).await);
        }
        if include_snapshots {
            match crate::commands::kind_snapshots::list_cluster_snapshots_core(None) {
                Ok(s) => out["snapshots"] = json!(s),
                Err(e) => out["snapshots_error"] = json!(e),
            }
        }
        if include_orphans {
            match kind::kind_orphan_states_core(&self.state).await {
                Ok(o) => out["orphan_states"] = json!(o),
                Err(e) => out["orphan_states_error"] = json!(e),
            }
        }
        if include_registry {
            match crate::commands::kind_registry::registry_status_core(&self.state).await {
                Ok(r) => out["local_registry"] = json!(r),
                Err(e) => out["local_registry_error"] = json!(e),
            }
        }
        if include_portforwards {
            out["portforwards"] =
                json!(crate::commands::kind_portforward::list_port_forwards_core(None));
        }
        ok(out)
    }

    async fn h_cluster_inspect(&self, args: &Args) -> CallToolResult {
        let cluster = match args.req_str("cluster") {
            Ok(c) => c,
            Err(e) => return fail(e.to_string()),
        };
        let include_nodes = args.bool_or("include_nodes", true).unwrap_or(true);
        let include_metrics = args.bool_or("include_metrics", false).unwrap_or(false);
        let include_alerts = args.bool_or("include_alerts", true).unwrap_or(true);
        let history_range = args.opt_str("history_range").ok().flatten();
        let include_addons = args.bool_or("include_addons", false).unwrap_or(false);
        let include_dashboard_token =
            args.bool_or("include_dashboard_token", false).unwrap_or(false);
        let include_access = args.bool_or("include_access", false).unwrap_or(false);
        let include_kubeconfig = args.bool_or("include_kubeconfig", false).unwrap_or(false);
        let include_links = args.bool_or("include_links", false).unwrap_or(false);
        let check_link_ns = args.opt_str("check_link_namespace").ok().flatten();
        let check_link_name = args.opt_str("check_link_name").ok().flatten();

        let summary = match kind::get_cluster_summary_core(&self.state, cluster.clone()).await {
            Ok(s) => s,
            Err(e) => return fail(e),
        };
        let prefs = kind::get_cluster_prefs_core(&self.state, &cluster).await;
        let mut out = json!({
            "cluster": cluster,
            "summary": summary,
            "prefs": prefs,
        });

        if include_nodes {
            match kind::get_cluster_nodes_core(&self.state, cluster.clone()).await {
                Ok(n) => out["nodes"] = json!(n),
                Err(e) => out["nodes_error"] = json!(e),
            }
        }
        if include_metrics {
            match kind::get_cluster_metrics_core(&self.state, cluster.clone()).await {
                Ok(m) => out["metrics"] = json!(m),
                Err(e) => out["metrics_error"] = json!(e),
            }
        }
        if include_alerts {
            out["alerts"] =
                json!(crate::commands::kind_watch::scan_cluster_alerts(&self.state, Some(&cluster)).await);
        }
        if let Some(range) = history_range {
            match crate::commands::kind_watch::cluster_history_core(&cluster, &range) {
                Ok(h) => out["history"] = json!(h),
                Err(e) => out["history_error"] = json!(e),
            }
        }
        if include_addons {
            match crate::commands::kind_addons::list_cluster_addons_core(&self.state, &cluster)
                .await
            {
                Ok(a) => out["addons"] = json!(a),
                Err(e) => out["addons_error"] = json!(e),
            }
            match kind::metrics_server_status_core(&self.state, cluster.clone()).await {
                Ok(ms) => out["metrics_server"] = json!(ms),
                Err(e) => out["metrics_server_error"] = json!(e),
            }
        }
        if include_dashboard_token {
            match crate::commands::kind_addons::dashboard_token_core(&self.state, &cluster).await {
                Ok(tok) => out["dashboard_token"] = json!(tok),
                Err(e) => out["dashboard_token_error"] = json!(e),
            }
        }
        if include_access {
            match kind_access::get_cluster_access_core(&self.state, &cluster).await {
                Ok(a) => out["access"] = json!(a),
                Err(e) => out["access_error"] = json!(e),
            }
        }
        if include_kubeconfig {
            match kind::get_kind_kubeconfig_core(&self.state, cluster.clone()).await {
                Ok(kc) => out["kubeconfig"] = json!(kc),
                Err(e) => out["kubeconfig_error"] = json!(e),
            }
        }
        if include_links {
            match crate::commands::kind_links::list_service_links_core(&self.state, &cluster).await
            {
                Ok(l) => out["service_links"] = json!(l),
                Err(e) => out["service_links_error"] = json!(e),
            }
        }
        if let (Some(ns), Some(name)) = (check_link_ns, check_link_name) {
            match crate::commands::kind_links::check_service_link_core(
                &self.state,
                &cluster,
                &ns,
                &name,
            )
            .await
            {
                Ok(c) => out["link_check"] = json!(c),
                Err(e) => out["link_check_error"] = json!(e),
            }
        }
        ok(out)
    }

    async fn h_cluster_resources(&self, args: &Args) -> CallToolResult {
        let cluster = match args.req_str("cluster") {
            Ok(c) => c,
            Err(e) => return fail(e.to_string()),
        };
        let res_kind = match args.req_enum(
            "kind",
            &[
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
            ],
        ) {
            Ok(k) => k,
            Err(e) => return fail(e.to_string()),
        };

        let ns = args.opt_str("namespace").ok().flatten();
        let name = args.opt_str("name").ok().flatten();

        match res_kind.as_str() {
            "pods" => done(kind::get_cluster_pods_core(&self.state, cluster, ns).await),
            "workloads" => done(kind::get_cluster_workloads_core(&self.state, cluster).await),
            "deployments" | "statefulsets" | "daemonsets" => {
                let want = match res_kind.as_str() {
                    "deployments" => "Deployment",
                    "statefulsets" => "StatefulSet",
                    _ => "DaemonSet",
                };
                done(
                    kind::get_cluster_workloads_core(&self.state, cluster)
                        .await
                        .map(|ws| {
                            ws.into_iter()
                                .filter(|w| w.kind.eq_ignore_ascii_case(want))
                                .collect::<Vec<_>>()
                        }),
                )
            }
            "jobs" | "cronjobs" => {
                done(kind::get_cluster_jobs_core(&self.state, cluster, &res_kind).await)
            }
            "services" => done(kind::get_cluster_services_core(&self.state, cluster).await),
            "ingresses" => done(kind::get_cluster_ingresses_core(&self.state, cluster).await),
            "namespaces" => done(kind::get_cluster_namespaces_core(&self.state, cluster).await),
            "pvcs" => done(kind::get_cluster_pvcs_core(&self.state, cluster).await),
            "pvs" => done(kind::get_cluster_pvs_core(&self.state, cluster).await),
            "nodes" => done(kind::get_cluster_nodes_core(&self.state, cluster).await),
            "config_resources" => {
                let include_secrets = args.bool_or("include_secrets", false).unwrap_or(false);
                done(
                    kind::get_cluster_config_resources_core(
                        &self.state,
                        cluster,
                        Some(include_secrets),
                    )
                    .await,
                )
            }
            "events" => {
                if let (Some(n), Some(obj_name)) = (ns, name) {
                    done(kind::get_resource_events_core(&self.state, cluster, n, obj_name).await)
                } else {
                    done(kind::get_cluster_events_core(&self.state, cluster).await)
                }
            }
            "yaml" => {
                let target_kind = match args.req_str("target_kind") {
                    Ok(k) => k,
                    Err(e) => return fail(e.to_string()),
                };
                let obj_name = match args.req_str("name") {
                    Ok(n) => n,
                    Err(e) => return fail(e.to_string()),
                };
                done(
                    kind::get_resource_yaml_core(&self.state, cluster, target_kind, ns, obj_name)
                        .await
                        .map(|yaml| truncate_tail(yaml, MAX_TOOL_TEXT)),
                )
            }
            "diff_yaml" => match args.req_str("yaml") {
                Ok(yaml) => match check_yaml_size(&yaml, "manifest YAML") {
                    Ok(()) => {
                        done(kind_access::diff_cluster_yaml_core(&self.state, &cluster, &yaml).await)
                    }
                    Err(e) => fail(e),
                },
                Err(e) => fail(e.to_string()),
            },
            _ => fail(format!("unknown kind '{res_kind}'")),
        }
    }

    async fn h_cluster_logs(&self, args: &Args) -> CallToolResult {
        let cluster = match args.req_str("cluster") {
            Ok(c) => c,
            Err(e) => return fail(e.to_string()),
        };
        let namespace = match args.req_str("namespace") {
            Ok(n) => n,
            Err(e) => return fail(e.to_string()),
        };
        let tail = match args.opt_u32("tail") {
            Ok(t) => t,
            Err(e) => return fail(e.to_string()),
        };
        let pod = args.opt_str("pod").ok().flatten();
        let container = args.opt_str("container").ok().flatten();
        let workload_kind = args.opt_str("workload_kind").ok().flatten();
        let workload_name = args.opt_str("workload_name").ok().flatten();
        let selector = args.opt_str("selector").ok().flatten();
        let since_time = args.opt_str("since_time").ok().flatten();

        if let Some(pod_name) = pod {
            return done(
                kind::get_pod_logs_core(
                    &self.state,
                    cluster,
                    namespace,
                    pod_name,
                    tail,
                    container.as_deref(),
                )
                .await
                .map(|logs| truncate_tail(logs, MAX_TOOL_TEXT)),
            );
        }

        if selector.is_some() || since_time.is_some() {
            return done(
                kind_access::get_selector_logs_core(
                    &self.state,
                    &cluster,
                    &namespace,
                    selector,
                    workload_kind.zip(workload_name),
                    tail,
                    since_time,
                )
                .await
                .map(|mut res| {
                    res.lines = truncate_tail(res.lines, MAX_TOOL_TEXT);
                    res
                }),
            );
        }

        if let (Some(wk), Some(wn)) = (workload_kind, workload_name) {
            return done(
                kind::get_workload_logs_core(&self.state, cluster, wk, namespace, wn, tail)
                    .await
                    .map(|logs| truncate_tail(logs, MAX_TOOL_TEXT)),
            );
        }

        fail("pass 'pod', 'workload_kind' + 'workload_name', or 'selector'")
    }

    async fn h_cluster_lifecycle(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &[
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
            ],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };

        let cluster_or_name = || {
            args.opt_str("cluster")
                .ok()
                .flatten()
                .or_else(|| args.opt_str("name").ok().flatten())
                .ok_or_else(|| "missing required argument 'cluster' (or 'name')".to_string())
        };

        match action.as_str() {
            "create" => {
                let name = match cluster_or_name() {
                    Ok(n) => n,
                    Err(e) => return fail(e),
                };
                let image = args.opt_str("image").ok().flatten();
                let nodes = args.opt_u32("nodes").ok().flatten();
                let config = args.opt_str("config").ok().flatten();
                let spec = match args.opt_value("spec") {
                    Some(v) => match serde_json::from_value::<crate::commands::kind_spec::ClusterSpec>(v) {
                        Ok(s) => s,
                        Err(e) => return fail(format!("spec: {e}")),
                    },
                    None => crate::commands::kind_spec::ClusterSpec::simple(image, nodes),
                };
                if let Err(e) = agent_cluster_create_allowed(&spec, config.as_deref()) {
                    return fail(e);
                }
                done_unit(
                    kind::create_kind_cluster_core(&self.state, self.app_ref(), name, spec, config)
                        .await,
                )
            }
            "start" | "stop" => match cluster_or_name() {
                Ok(name) => done_unit(
                    kind::set_cluster_power(
                        self.app_ref(),
                        &self.state,
                        &name,
                        action == "start",
                    )
                    .await,
                ),
                Err(e) => fail(e),
            },
            "clone" => match (
                args.req_str("cluster"),
                args.req_str("snapshot_id"),
                args.req_str("new_name"),
            ) {
                (Ok(cluster), Ok(id), Ok(new_name)) => done(
                    crate::commands::kind_snapshots::restore_cluster_snapshot_core(
                        &self.state,
                        self.app_ref(),
                        crate::commands::kind_snapshots::RestoreRequest {
                            cluster,
                            id,
                            new_name: Some(new_name),
                        },
                    )
                    .await,
                ),
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "snapshot_create" => match (args.req_str("cluster"), args.opt_str("note")) {
                (Ok(c), Ok(note)) => done(
                    crate::commands::kind_snapshots::create_cluster_snapshot_core(
                        &self.state,
                        self.app_ref(),
                        &c,
                        note,
                    )
                    .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "add_worker" => match args.req_str("cluster") {
                Ok(c) => done(
                    crate::commands::kind_nodes::add_cluster_worker_core(
                        &self.state,
                        self.app_ref(),
                        &c,
                    )
                    .await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "set_node_schedulable" => match (
                args.req_str("cluster"),
                args.req_str("node"),
                args.req_bool("schedulable"),
            ) {
                (Ok(c), Ok(n), Ok(s)) => {
                    done_unit(kind::set_node_schedulable_core(&self.state, c, n, s).await)
                }
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "set_prefs" => match (args.req_str("cluster"), args.opt_value("prefs")) {
                (Ok(c), Some(v)) => match serde_json::from_value(v) {
                    Ok(prefs) => done_unit(kind::set_cluster_prefs_core(&self.state, &c, prefs).await),
                    Err(e) => fail(format!("argument 'prefs' is not a prefs object: {e}")),
                },
                (Err(e), _) => fail(e.to_string()),
                (_, None) => fail("missing required argument 'prefs'"),
            },
            "load_image" => match (args.req_str("cluster"), args.req_str("image")) {
                (Ok(c), Ok(img)) => done_unit(
                    kind::load_image_to_cluster_core(&self.state, self.app_ref(), c, img).await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "addon_install" => match (args.req_str("cluster"), args.req_str("addon")) {
                (Ok(c), Ok(a)) => done_unit(
                    crate::commands::kind_addons::addon_op_wait(
                        &self.state,
                        self.app_ref(),
                        &c,
                        &a,
                        true,
                    )
                    .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "install_metrics_server" => match args.req_str("cluster") {
                Ok(c) => done(kind::install_metrics_server_core(&self.state, c).await),
                Err(e) => fail(e.to_string()),
            },
            "create_namespace" => {
                let cluster = match args.req_str("cluster") {
                    Ok(c) => c,
                    Err(e) => return fail(e.to_string()),
                };
                let ns = match args
                    .opt_str("namespace")
                    .ok()
                    .flatten()
                    .or_else(|| args.opt_str("name").ok().flatten())
                {
                    Some(n) => n,
                    None => return fail("missing required argument 'namespace' (or 'name')"),
                };
                done_unit(kind::create_namespace_core(&self.state, cluster, ns).await)
            }
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_cluster_networking(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &[
                "portforward_start",
                "portforward_stop",
                "expose_ingress",
                "registry_start",
                "registry_push",
                "registry_connect",
                "link_service",
            ],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "portforward_start" => {
                let fwd_val = args
                    .opt_value("forward")
                    .unwrap_or_else(|| serde_json::Value::Object(args.raw().clone()));
                match serde_json::from_value::<crate::commands::kind_portforward::ForwardSpec>(
                    fwd_val,
                ) {
                    Ok(fwd) => done(
                        crate::commands::kind_portforward::start_port_forward_core(
                            self.state.clone(),
                            fwd,
                        )
                        .await,
                    ),
                    Err(e) => fail(format!("invalid 'forward' spec: {e}")),
                }
            }
            "portforward_stop" => match (args.req_str("id"), args.bool_or("forget", false)) {
                (Ok(id), Ok(forget)) => done_unit(
                    crate::commands::kind_portforward::stop_port_forward_core(&id, forget),
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "expose_ingress" => match (
                args.req_str("cluster"),
                args.req_str("host"),
                args.bool_or("expose", true),
            ) {
                (Ok(c), Ok(h), Ok(expose)) => done_unit(
                    crate::commands::kind_addons::expose_ingress_host_core(
                        &self.state,
                        &c,
                        &h,
                        expose,
                    )
                    .await,
                ),
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "registry_start" => match crate::commands::kind_registry::ensure_registry_core(&self.state).await {
                Ok(()) => done(crate::commands::kind_registry::registry_status_core(&self.state).await),
                Err(e) => fail(e),
            },
            "registry_push" => match args.req_str("image") {
                Ok(img) => done(
                    crate::commands::kind_registry::push_to_local_registry_core(
                        &self.state,
                        self.app_ref(),
                        &img,
                    )
                    .await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "registry_connect" => match args.req_str("cluster") {
                Ok(cluster) => {
                    let r = async {
                        crate::commands::kind_registry::ensure_registry_core(&self.state).await?;
                        crate::commands::kind_registry::wire_cluster_core(&self.state, &cluster)
                            .await
                    }
                    .await;
                    done_unit(r)
                }
                Err(e) => fail(e.to_string()),
            },
            "link_service" => {
                if let Some(link_val) = args.opt_value("link") {
                    match serde_json::from_value::<crate::commands::kind_links::LinkRequest>(
                        link_val,
                    ) {
                        Ok(req) => {
                            done(crate::commands::kind_links::link_cluster_service_core(&self.state, req).await)
                        }
                        Err(e) => fail(format!("invalid 'link' spec: {e}")),
                    }
                } else {
                    match camel_args::<crate::commands::kind_links::LinkRequest>(args) {
                        Ok(req) => done(
                            crate::commands::kind_links::link_cluster_service_core(&self.state, req)
                                .await,
                        ),
                        Err(e) => fail(e),
                    }
                }
            }
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_cluster_workload_mutate(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &[
                "apply_yaml",
                "scale",
                "restart",
                "delete_resource",
                "delete_pod",
                "drain_node",
            ],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };
        let cluster = match args.req_str("cluster") {
            Ok(c) => c,
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "apply_yaml" => match args.req_str("yaml") {
                Ok(yaml) => match check_yaml_size(&yaml, "manifest YAML") {
                    Ok(()) => {
                        done(kind_access::apply_cluster_yaml_core(&self.state, &cluster, &yaml).await)
                    }
                    Err(e) => fail(e),
                },
                Err(e) => fail(e.to_string()),
            },
            "scale" => {
                let replicas = match args.req_u32("replicas") {
                    Ok(r) => r,
                    Err(e) => return fail(e.to_string()),
                };
                match (
                    args.req_str("kind"),
                    args.req_str("namespace"),
                    args.req_str("name"),
                ) {
                    (Ok(k), Ok(ns), Ok(name)) => done_unit(
                        kind::scale_workload_core(&self.state, cluster, k, ns, name, replicas)
                            .await,
                    ),
                    (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
                }
            }
            "restart" => match (
                args.req_str("kind"),
                args.req_str("namespace"),
                args.req_str("name"),
            ) {
                (Ok(k), Ok(ns), Ok(name)) => done_unit(
                    kind::restart_workload_core(&self.state, cluster, k, ns, name).await,
                ),
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "delete_resource" => match (
                args.req_str("kind"),
                args.opt_str("namespace"),
                args.req_str("name"),
            ) {
                (Ok(k), Ok(ns), Ok(name)) => done_unit(
                    kind::delete_k8s_resource_core(&self.state, cluster, k, ns, name).await,
                ),
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "delete_pod" => match (args.req_str("namespace"), args.req_str("pod")) {
                (Ok(ns), Ok(pod)) => {
                    done_unit(kind::delete_pod_core(&self.state, cluster, ns, pod, None).await)
                }
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "drain_node" => match args.req_str("node") {
                Ok(node) => done(kind::drain_node_core(&self.state, cluster, node).await),
                Err(e) => fail(e.to_string()),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_cluster_delete(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &[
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
            ],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };

        let cluster_or_name = || {
            args.opt_str("cluster")
                .ok()
                .flatten()
                .or_else(|| args.opt_str("name").ok().flatten())
                .ok_or_else(|| "missing required argument 'cluster' (or 'name')".to_string())
        };

        match action.as_str() {
            "delete_cluster" => match cluster_or_name() {
                Ok(name) => done_unit(
                    kind::delete_kind_cluster_core(&self.state, self.app_ref(), name).await,
                ),
                Err(e) => fail(e),
            },
            "remove_node" => match (args.req_str("cluster"), args.req_str("node")) {
                (Ok(c), Ok(n)) => done_unit(
                    crate::commands::kind_nodes::remove_cluster_node_core(
                        &self.state,
                        self.app_ref(),
                        &c,
                        &n,
                    )
                    .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "snapshot_restore" => match (args.req_str("cluster"), args.req_str("snapshot_id")) {
                (Ok(cluster), Ok(id)) => done(
                    crate::commands::kind_snapshots::restore_cluster_snapshot_core(
                        &self.state,
                        self.app_ref(),
                        crate::commands::kind_snapshots::RestoreRequest {
                            cluster,
                            id,
                            new_name: None,
                        },
                    )
                    .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "snapshot_delete" => match (args.req_str("cluster"), args.req_str("snapshot_id")) {
                (Ok(c), Ok(id)) => done_unit(
                    crate::commands::kind_snapshots::delete_cluster_snapshot_core(
                        &self.state,
                        &c,
                        &id,
                    )
                    .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "addon_uninstall" => match (args.req_str("cluster"), args.req_str("addon")) {
                (Ok(c), Ok(a)) => done_unit(
                    crate::commands::kind_addons::addon_op_wait(
                        &self.state,
                        self.app_ref(),
                        &c,
                        &a,
                        false,
                    )
                    .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "unlink_service" => match (
                args.req_str("cluster"),
                args.req_str("namespace"),
                args.req_str("service_name"),
            ) {
                (Ok(c), Ok(ns), Ok(n)) => done_unit(
                    crate::commands::kind_links::unlink_cluster_service_core(
                        &self.state,
                        &c,
                        &ns,
                        &n,
                    )
                    .await,
                ),
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "registry_remove" => match args.bool_or("delete_data", false) {
                Ok(delete_data) => done_unit(
                    crate::commands::kind_registry::remove_registry_core(&self.state, delete_data)
                        .await,
                ),
                Err(e) => fail(e.to_string()),
            },
            "export_kubeconfig_to_host" => match cluster_or_name() {
                Ok(c) => done(kind_access::export_kubeconfig_to_host_core(&self.state, &c).await),
                Err(e) => fail(e),
            },
            "remove_kubeconfig_from_host" => match cluster_or_name() {
                Ok(c) => done(kind_access::remove_kubeconfig_from_host_core(&self.state, &c).await),
                Err(e) => fail(e),
            },
            "clean_orphan_states" => match args.req_str_vec("orphan_paths") {
                Ok(paths) => done(
                    kind::kind_clean_orphan_states_core(&self.state, paths)
                        .await
                        .map(|removed| json!({ "removed": removed })),
                ),
                Err(e) => fail(e.to_string()),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_helm_query(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &[
                "releases",
                "release_detail",
                "repo_list",
                "search",
                "show_values",
            ],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "releases" => match args.req_str("cluster") {
                Ok(c) => {
                    if let Err(e) = self.state.engine_control_guard().await {
                        return fail(e);
                    }
                    done(crate::commands::kind_helm::helm_list_releases_core(&self.state, &c).await)
                }
                Err(e) => fail(e.to_string()),
            },
            "release_detail" => match (
                args.req_str("cluster"),
                args.req_str("namespace"),
                args.req_str("name"),
            ) {
                (Ok(c), Ok(ns), Ok(n)) => {
                    if let Err(e) = self.state.engine_control_guard().await {
                        return fail(e);
                    }
                    done(
                        crate::commands::kind_helm::helm_release_detail_core(
                            &self.state,
                            &c,
                            &ns,
                            &n,
                        )
                        .await
                        .map(|mut d| {
                            d.values = truncate_tail(d.values, MAX_TOOL_TEXT);
                            d.all_values = truncate_tail(d.all_values, MAX_TOOL_TEXT);
                            d.manifest = truncate_tail(d.manifest, MAX_TOOL_TEXT);
                            d.notes = truncate_tail(d.notes, MAX_TOOL_TEXT);
                            d
                        }),
                    )
                }
                (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
            },
            "repo_list" => done(crate::commands::kind_helm::helm_repo_list().await),
            "search" => match (args.opt_str("query"), args.bool_or("versions", false)) {
                (Ok(q), Ok(versions)) => done(
                    crate::commands::kind_helm::helm_search_core(
                        q.as_deref().unwrap_or(""),
                        versions,
                    )
                    .await,
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            "show_values" => match (args.req_str("chart"), args.opt_str("version")) {
                (Ok(c), Ok(v)) => done(
                    crate::commands::kind_helm::helm_show_values(c, v)
                        .await
                        .map(|text| truncate_tail(text, MAX_TOOL_TEXT)),
                ),
                (Err(e), _) | (_, Err(e)) => fail(e.to_string()),
            },
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_helm_manage(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum(
            "action",
            &[
                "install",
                "rollback",
                "uninstall",
                "repo_add",
                "repo_update",
                "repo_remove",
            ],
        ) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "install" => {
                if let Err(e) = self.state.engine_control_guard().await {
                    return fail(e);
                }
                match camel_args::<crate::commands::kind_helm::HelmInstallRequest>(args) {
                    Ok(req) => {
                        done(crate::commands::kind_helm::helm_install_core(&self.state, req).await)
                    }
                    Err(e) => fail(e),
                }
            }
            "rollback" => {
                if let Err(e) = self.state.engine_control_guard().await {
                    return fail(e);
                }
                match (
                    args.req_str("cluster"),
                    args.req_str("namespace"),
                    args.req_str("name"),
                    args.req_u32("revision"),
                ) {
                    (Ok(c), Ok(ns), Ok(n), Ok(r)) => done_unit(
                        crate::commands::kind_helm::helm_rollback_core(&self.state, &c, &ns, &n, r)
                            .await,
                    ),
                    (Err(e), ..)
                    | (_, Err(e), ..)
                    | (_, _, Err(e), _)
                    | (.., Err(e)) => fail(e.to_string()),
                }
            }
            "uninstall" => {
                if let Err(e) = self.state.engine_control_guard().await {
                    return fail(e);
                }
                match (
                    args.req_str("cluster"),
                    args.req_str("namespace"),
                    args.req_str("name"),
                ) {
                    (Ok(c), Ok(ns), Ok(n)) => done_unit(
                        crate::commands::kind_helm::helm_uninstall_core(&self.state, &c, &ns, &n)
                            .await,
                    ),
                    (Err(e), ..) | (_, Err(e), _) | (.., Err(e)) => fail(e.to_string()),
                }
            }
            "repo_add" => {
                let name = match args
                    .opt_str("repo_name")
                    .ok()
                    .flatten()
                    .or_else(|| args.opt_str("name").ok().flatten())
                {
                    Some(n) => n,
                    None => return fail("missing required argument 'repo_name'"),
                };
                let url = match args.req_str("repo_url") {
                    Ok(u) => u,
                    Err(e) => return fail(e.to_string()),
                };
                done_unit(crate::commands::kind_helm::helm_repo_add_core(&name, &url).await)
            }
            "repo_update" => done(crate::commands::kind_helm::helm_repo_update().await),
            "repo_remove" => {
                let name = match args
                    .opt_str("repo_name")
                    .ok()
                    .flatten()
                    .or_else(|| args.opt_str("name").ok().flatten())
                {
                    Some(n) => n,
                    None => return fail("missing required argument 'repo_name'"),
                };
                done_unit(crate::commands::kind_helm::helm_repo_remove(name).await)
            }
            _ => fail(format!("unknown action '{action}'")),
        }
    }
}
