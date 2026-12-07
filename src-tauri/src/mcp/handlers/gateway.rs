//! Handlers for `gateway_*` tools (Caddy local HTTPS reverse proxy).

use std::collections::HashSet;

use rmcp::model::CallToolResult;
use serde_json::json;

use crate::docker::caddy::GatewayRoute;
use crate::mcp::args::Args;
use crate::mcp::server::{done, fail, ok, McpServer};
use crate::mcp::tools::ToolSpec;

/// Validates that an agent-created/updated gateway route only targets local
/// loopback addresses and local development hostnames (`localhost`, `*.localhost`,
/// `*.test`, `*.local`, `*.internal`) so public domains or external hosts cannot
/// be hijacked.
pub(crate) fn validate_agent_gateway_route(route: &GatewayRoute) -> Result<(), String> {
    let raw_domain = route
        .domain
        .trim()
        .trim_start_matches("http://")
        .trim_start_matches("https://");
    let host = raw_domain
        .split('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let domain_ok = host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".test")
        || host.ends_with(".local")
        || host.ends_with(".internal");
    if !domain_ok {
        return Err(format!(
            "domain '{}' is not allowed for MCP gateway routes (must be localhost or *.localhost / *.test / *.local / *.internal)",
            route.domain.trim()
        ));
    }

    let raw_target = route
        .target
        .trim()
        .trim_start_matches("http://")
        .trim_start_matches("https://")
        .trim_end_matches('/');
    let Some((t_host, t_port)) = raw_target.rsplit_once(':') else {
        return Err(format!(
            "target '{}' must be loopback host:port (e.g. 127.0.0.1:8080)",
            route.target.trim()
        ));
    };
    let port_ok = t_port.parse::<u16>().is_ok_and(|p| p > 0);
    let host_ok = matches!(
        t_host.trim().to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "[::1]" | "::1"
    );
    if !host_ok || !port_ok {
        return Err(format!(
            "target '{}' is not allowed: MCP gateway routes may only target loopback (127.0.0.1:<port>, localhost:<port>, or [::1]:<port>)",
            route.target.trim()
        ));
    }
    Ok(())
}

impl McpServer {
    pub(crate) async fn handle_gateway_domain(
        &self,
        spec: &ToolSpec,
        args: &Args,
    ) -> CallToolResult {
        match spec.name {
            "gateway_status" => self.h_gateway_status(args).await,
            "gateway_control" => self.h_gateway_control(args).await,
            "gateway_routes" => self.h_gateway_routes(args).await,
            _ => fail(format!("unhandled tool '{}'", spec.name)),
        }
    }

    async fn h_gateway_status(&self, args: &Args) -> CallToolResult {
        let include_routes = match args.bool_or("include_routes", true) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let probe_upstreams = match args.bool_or("probe_upstreams", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };
        let include_orphans = match args.bool_or("include_orphans", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };

        let status = match crate::commands::gateway::gateway_status_core(&self.state).await {
            Ok(s) => s,
            Err(e) => return fail(e),
        };
        let routes = self.state.config.read().await.gateway_routes.clone();
        let mut out = json!({ "status": status });

        if include_routes {
            out["routes"] = json!(routes);
        }
        if probe_upstreams {
            out["upstream_probes"] = json!(crate::docker::caddy::probe_upstreams(&routes).await);
        }
        if include_orphans {
            match self.state.get_client().await {
                Ok(client) => match client.list_containers(true).await {
                    Ok(containers) => {
                        let orphan_ids =
                            crate::commands::gateway::orphan_route_ids(&routes, &containers);
                        out["orphan_route_ids"] = json!(orphan_ids);
                    }
                    Err(e) => out["orphans_error"] = json!(e.to_string()),
                },
                Err(e) => out["orphans_error"] = json!(e),
            }
        }
        ok(out)
    }

    async fn h_gateway_control(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum("action", &["start", "stop", "set_ports", "set_options"]) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };
        match action.as_str() {
            "start" | "stop" => {
                let enable = action == "start";
                done(
                    crate::commands::gateway::toggle_gateway_core(&self.state, enable)
                        .await
                        .map(|running| json!({ "running": running })),
                )
            }
            "set_ports" => {
                let (http, https) = match (args.req_u16("http_port"), args.req_u16("https_port")) {
                    (Ok(h), Ok(s)) => (h, s),
                    (Err(e), _) | (_, Err(e)) => return fail(e.to_string()),
                };
                done(
                    crate::commands::gateway::set_gateway_ports_core(&self.state, http, https)
                        .await
                        .map(|()| json!({ "http_port": http, "https_port": https })),
                )
            }
            "set_options" => {
                let auto_start = match args.opt_bool("auto_start") {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                let auto_clear = match args.opt_bool("auto_clear_orphans") {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                if auto_start.is_none() && auto_clear.is_none() {
                    return fail("pass at least one of 'auto_start' or 'auto_clear_orphans'");
                }
                done(
                    crate::commands::gateway::set_gateway_options_core(
                        &self.state,
                        auto_start,
                        auto_clear,
                    )
                    .await
                    .map(|()| json!({ "ok": true })),
                )
            }
            _ => fail(format!("unknown action '{action}'")),
        }
    }

    async fn h_gateway_routes(&self, args: &Args) -> CallToolResult {
        let action = match args.req_enum("action", &["upsert", "toggle", "remove", "clear_orphans"]) {
            Ok(a) => a,
            Err(e) => return fail(e.to_string()),
        };
        let sync_hosts = match args.bool_or("sync_hosts", false) {
            Ok(v) => v,
            Err(e) => return fail(e.to_string()),
        };

        match action.as_str() {
            "upsert" => {
                let Some(val) = args.opt_value("route") else {
                    return fail("missing required argument 'route'");
                };
                #[derive(serde::Deserialize)]
                struct RouteInput {
                    #[serde(default)]
                    id: String,
                    domain: String,
                    target: String,
                    #[serde(default)]
                    path: Option<String>,
                    #[serde(default)]
                    strip_prefix: Option<bool>,
                    #[serde(default)]
                    container_name: Option<String>,
                    #[serde(default)]
                    group_name: Option<String>,
                    #[serde(default)]
                    note: Option<String>,
                    #[serde(default = "default_true")]
                    enabled: bool,
                }
                fn default_true() -> bool {
                    true
                }
                let parsed: RouteInput = match serde_json::from_value(val) {
                    Ok(r) => r,
                    Err(e) => return fail(format!("argument 'route' is invalid: {e}")),
                };
                let id = if parsed.id.trim().is_empty() {
                    uuid::Uuid::new_v4().to_string()
                } else {
                    parsed.id.trim().to_string()
                };
                let route = GatewayRoute {
                    id: id.clone(),
                    domain: parsed.domain,
                    target: parsed.target,
                    path: parsed.path,
                    strip_prefix: parsed.strip_prefix,
                    container_name: parsed.container_name,
                    group_name: parsed.group_name,
                    note: parsed.note,
                    enabled: parsed.enabled,
                    auto_detected: false,
                };
                if let Err(e) = validate_agent_gateway_route(&route) {
                    return fail(e);
                }
                done(
                    crate::commands::gateway::update_gateway_routes_opts(
                        &self.state,
                        sync_hosts,
                        move |mut routes| {
                            if let Some(slot) = routes.iter_mut().find(|r| r.id == id) {
                                *slot = route;
                            } else {
                                routes.push(route);
                            }
                            Ok(routes)
                        },
                    )
                    .await
                    .map(|routes| json!({ "routes": routes })),
                )
            }
            "toggle" => {
                let ids: HashSet<String> = match args.id_or_ids("id", "ids") {
                    Ok(v) => v.into_iter().collect(),
                    Err(e) => return fail(e.to_string()),
                };
                let enabled = match args.req_bool("enabled") {
                    Ok(v) => v,
                    Err(e) => return fail(e.to_string()),
                };
                done(
                    crate::commands::gateway::update_gateway_routes_opts(
                        &self.state,
                        sync_hosts,
                        move |mut routes| {
                            let mut matched = false;
                            for r in &mut routes {
                                if ids.contains(&r.id) {
                                    r.enabled = enabled;
                                    matched = true;
                                }
                            }
                            if !matched {
                                return Err("no matching route id found".into());
                            }
                            Ok(routes)
                        },
                    )
                    .await
                    .map(|routes| json!({ "routes": routes })),
                )
            }
            "remove" => {
                let ids: HashSet<String> = match args.id_or_ids("id", "ids") {
                    Ok(v) => v.into_iter().collect(),
                    Err(e) => return fail(e.to_string()),
                };
                done(
                    crate::commands::gateway::update_gateway_routes_opts(
                        &self.state,
                        sync_hosts,
                        move |routes| {
                            let before = routes.len();
                            let kept: Vec<_> =
                                routes.into_iter().filter(|r| !ids.contains(&r.id)).collect();
                            if kept.len() == before {
                                return Err("no matching route id found".into());
                            }
                            Ok(kept)
                        },
                    )
                    .await
                    .map(|routes| json!({ "routes": routes })),
                )
            }
            "clear_orphans" => done(
                crate::commands::gateway::clear_orphan_gateway_routes_core(&self.state).await,
            ),
            _ => fail(format!("unknown action '{action}'")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(domain: &str, target: &str) -> GatewayRoute {
        GatewayRoute {
            id: "r1".into(),
            domain: domain.into(),
            target: target.into(),
            path: None,
            strip_prefix: None,
            container_name: None,
            group_name: None,
            note: None,
            enabled: true,
            auto_detected: false,
        }
    }

    #[test]
    fn gateway_policy_allows_local_domains_and_loopback_targets_only() {
        assert!(validate_agent_gateway_route(&route("api.localhost", "127.0.0.1:8080")).is_ok());
        assert!(validate_agent_gateway_route(&route("web.test", "localhost:3000")).is_ok());
        assert!(validate_agent_gateway_route(&route("app.internal", "[::1]:5173")).is_ok());

        assert!(validate_agent_gateway_route(&route("google.com", "127.0.0.1:8080")).is_err());
        assert!(validate_agent_gateway_route(&route("api.localhost", "192.168.1.50:8080")).is_err());
        assert!(validate_agent_gateway_route(&route("api.localhost", "127.0.0.1")).is_err());
    }
}
