//! MCP (Model Context Protocol) front-end.
//!
//! Exposes the whole app to AI agents via 50 cohesive tools across 12 domains,
//! 16 read-only resources, and 6 workflow prompts.
//!
//! Two front-ends share one implementation: an in-process server (served over
//! stdio by the `hsx2dock-mcp` binary, or streamable HTTP when enabled in
//! Settings). Both build on [`server::McpServer`], which holds an
//! [`Arc<AppState>`] and therefore sees the same engine, config, and endpoints
//! the GUI does.

pub mod args;
pub mod handlers;
pub mod http;
pub mod prompts;
pub mod resources;
pub mod server;
pub mod stdio;
pub mod tools;

/// Identity advertised to clients on `initialize`.
pub const SERVER_NAME: &str = "hsx2dock";
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Instructions shown to the agent on connect. Kept concise: prepended to
/// the model's context on every session.
pub const INSTRUCTIONS: &str = "\
Hsx2Dock controls a bundled rootless Docker engine (and optional remote endpoints), \
Docker Compose stacks, BuildKit/Trivy image builds, a Caddy local HTTPS gateway, \
and kind/Kubernetes + Helm clusters through 50 cohesive tools across 12 domains.

Conventions:
- Start with `engine_overview` to verify engine state, disk usage, and toolchain.
- `*_overview`, `*_list`, `*_inspect`, `*_status`, `*_resources`, `*_logs`, `builder_scan`, \
and `helm_query` are read-only (`readOnlyHint: true`). Use 1-turn `*_inspect` / `*_overview` \
tools with `include_*` flags instead of many small calls.
- Batch-capable tools accept `ids` / `names` / `images` arrays.
- Destructive tools require `confirm: true`; ask the user before setting it. In read-only \
mode only read tools are listed or permitted.
- Engine-only tools (`engine_control`, `engine_stop`, `compose_*`, `builder_build`, \
`builder_scan`, `gateway_control`, `gateway_routes`, `cluster_*`) refuse while a remote \
endpoint is active — call `endpoint_list` and `endpoint_manage` to switch back first.
- Read `hsx2dock://guide` for the complete domain map and operating rules.";
