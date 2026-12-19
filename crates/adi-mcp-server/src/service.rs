//! Stable addresses for the local Hive-managed MCP daemon (`mcp.<domain>`), the local
//! `app.<domain>` API (used to reuse `adi-app`'s resident embedding weights), and the hosted
//! Cloudflare MCP gateway (`https://mcp.withadi.dev`).

/// Default hosted MCP gateway URL. Overridable via `ADI_MCP_ROUTER_URL`.
pub const DEFAULT_ROUTER_URL: &str = "https://mcp.withadi.dev";

/// Environment variable overriding the hosted MCP gateway URL.
pub const ROUTER_URL_ENV: &str = "ADI_MCP_ROUTER_URL";

/// Environment variable overriding the local `adi-app` base URL (defaults to the `app`/`http`
/// ports-manager lease on `127.0.0.1`).
pub const APP_URL_ENV: &str = "ADI_APP_URL";

const APP_PORT_SERVICE: &str = "app";
const APP_PORT_KEY: &str = "http";
const DEFAULT_APP_PORT: u16 = 8090;

/// The service hostname Hive routes for `adi-mcpd`, honoring `ADI_DOMAIN`.
#[must_use]
pub fn host() -> String {
    format!("mcp.{}", adi_config::Flavor::current().domain)
}

/// The full local URL for `adi-mcpd`, honoring `ADI_DOMAIN`.
#[must_use]
pub fn url() -> String {
    format!("http://{}", host())
}

/// The local Hive supervisor HTTP listener. Connect here with [`host`] in the `Host` header so
/// Hive resolves the leased port without requiring system DNS.
#[must_use]
pub fn transport_url() -> String {
    format!(
        "http://127.0.0.1:{}",
        adi_config::Flavor::current().supervisor_port
    )
}

/// The internal hostname for `adi-app` (`app.<domain>`).
#[must_use]
pub fn app_host() -> String {
    format!("app.{}", adi_config::Flavor::current().domain)
}

/// Direct loopback base URL for `adi-app` (`http://127.0.0.1:<port>`), resolved from
/// `ADI_APP_URL` or the `app`/`http` ports-manager lease (matching `adi-core`'s control-panel
/// service). Do not send `app.<domain>` to [`transport_url`] — the user Hive supervisor only
/// serves Hive-managed services (`mcp.<domain>`, `channels.<domain>`, dashboards), not `adi-app`.
#[must_use]
pub fn app_transport_url() -> String {
    if let Ok(raw) = std::env::var(APP_URL_ENV) {
        let trimmed = raw.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let port = adi_ports_manager::Ports::new()
        .get(APP_PORT_SERVICE, APP_PORT_KEY)
        .ok()
        .flatten()
        .unwrap_or(DEFAULT_APP_PORT);
    format!("http://127.0.0.1:{port}")
}

/// Resolve the MCP router URL from `ADI_MCP_ROUTER_URL`, falling back to [`DEFAULT_ROUTER_URL`].
#[must_use]
pub fn router_url() -> String {
    std::env::var(ROUTER_URL_ENV)
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_ROUTER_URL.to_string())
}

/// Best-effort human-friendly name for this machine (`ADI_MCP_NODE_NAME`, else `HOSTNAME`, else
/// `"adi-node"`).
#[must_use]
pub fn default_node_name() -> String {
    for var in ["ADI_MCP_NODE_NAME", "HOSTNAME", "COMPUTERNAME"] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    "adi-node".to_string()
}
