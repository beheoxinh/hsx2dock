//! Domain-grouped MCP tool handlers.
//!
//! Each submodule implements one or more of the 12 canonical domains so
//! `server.rs` stays a clean `ServerHandler` + security sandbox without
//! turning into a 3,000-line monolith.

pub mod builder;
pub mod compose;
pub mod engine;
pub mod gateway;
pub mod kubernetes;
pub mod workloads;

use rmcp::model::CallToolResult;
use rmcp::ErrorData as McpError;
use serde_json::Value;

use crate::mcp::args::Args;
use crate::mcp::server::{fail, McpServer};
use crate::mcp::tools::ToolSpec;

impl McpServer {
    pub(crate) fn emit_ui<T: serde::Serialize + Clone>(&self, event: &str, payload: T) {
        if let Some(app) = self.app_ref() {
            let _ = tauri::Emitter::emit(app, event, payload);
        }
    }

    pub(crate) async fn dispatch_domain(
        &self,
        spec: &ToolSpec,
        args: &Args,
    ) -> Result<CallToolResult, McpError> {
        let res = match spec.domain {
            "engine" | "endpoint" | "registry" => self.handle_engine_domain(spec, args).await,
            "container" | "image" | "volume" | "network" => {
                self.handle_workloads_domain(spec, args).await
            }
            "compose" => self.handle_compose_domain(spec, args).await,
            "builder" => self.handle_builder_domain(spec, args).await,
            "gateway" => self.handle_gateway_domain(spec, args).await,
            "cluster" | "helm" => self.handle_kubernetes_domain(spec, args).await,
            other => fail(format!("unknown tool domain '{other}' for '{}'", spec.name)),
        };
        Ok(res)
    }
}

/// Deserializes a tool's snake_case arguments into a camelCase request struct.
pub(crate) fn camel_args<T: serde::de::DeserializeOwned>(args: &Args) -> Result<T, String> {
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
    serde_json::from_value(Value::Object(m)).map_err(|e| format!("invalid arguments: {e}"))
}
