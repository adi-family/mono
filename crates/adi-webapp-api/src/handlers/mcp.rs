//! `GET /api/mcp` and its mutations — MCP server definitions under `~/.adi/mono/mcp`, the thing
//! `agents save --mcp <id>` attaches to an agent.
//!
//! A definition never carries a secret's value, only the name it needs (see
//! [`McpValueDto::Secret`](crate::types::McpValueDto::Secret)) — `required_secrets`/
//! `missing_secrets` on [`McpServerDto`] are this surface's whole answer to "which secrets does
//! this server still need", read fresh off this machine's secrets store on every list/show, never
//! stored.

use std::time::Duration;

use adi_agents::mcp_client;
use adi_mcp::{Error as McpStoreError, Manifest, McpServers, Transport, Value};
use adi_secrets::Secrets;

use crate::types::{
    McpAppAgentCatalogReq, McpAppAgentCatalogResp, McpAppCallReq, McpAppCspDto, McpAppResourceReq,
    McpAppResourceResp, McpAppRpcResp, McpAppServerCatalogDto, McpAppToolDto, McpAppToolsReq,
    McpAppToolsResp, McpOAuthRef, McpOAuthStarted, McpOAuthStatusDto, McpServerDto, McpServerRef,
    McpServersState, McpTransportDto, McpValueDto, SaveMcpServer,
};

use super::response::{FromBody, Response, error, mutate, ok_json};

/// `GET /api/mcp` — every registered server, with its own secret requirements read fresh and
/// optional per-agent OAuth connection status when `agent` is named.
#[must_use]
pub fn mcp_servers(store: &McpServers) -> Response {
    mcp_servers_for_agent(store, None)
}

/// `GET /api/mcp?agent=<name>` — every registered server with OAuth status resolved for `agent`.
#[must_use]
pub fn mcp_servers_for_agent(store: &McpServers, agent: Option<&str>) -> Response {
    let secrets = Secrets::with_config(store.config().clone());
    let agent = agent.map(str::trim).filter(|a| !a.is_empty());
    match store.list() {
        Ok(list) => ok_json(&McpServersState {
            servers: list
                .into_iter()
                .map(|s| server_dto(store, s, &secrets, agent))
                .collect(),
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/mcp/save` — create or replace a server definition, then report the fresh list.
#[must_use]
pub fn save_mcp_server(store: &McpServers, body: &[u8]) -> Response {
    mutate(
        body,
        |req: SaveMcpServer| {
            let mut manifest = Manifest::new(req.name, from_dto(req.transport));
            if let Some(description) = req.description {
                manifest = manifest.with_description(description);
            }
            if let Some(project) = req.project {
                manifest = manifest.with_project(project);
            }
            store.save(req.id.trim(), manifest)
        },
        || mcp_servers(store),
    )
}

/// `POST /api/mcp/remove` — permanently delete a server definition. An agent that still names it
/// in its own `mcp` list is not followed here — the same dangling-id tolerance a deleted tool
/// already gets.
#[must_use]
pub fn remove_mcp_server(store: &McpServers, body: &[u8]) -> Response {
    mutate(
        body,
        |req: McpServerRef| store.delete(req.id.trim()),
        || mcp_servers(store),
    )
}

/// `POST /api/mcp/oauth/start` — discover OAuth 2.1 metadata, register a loopback client via DCR,
/// start a background callback listener (global when `agent` is omitted, per-agent override when
/// set), and return the `authorize_url`.
#[must_use]
pub fn start_mcp_oauth(store: &McpServers, body: &[u8]) -> Response {
    let req: McpOAuthRef = match super::response::require(body) {
        Ok(req) => req,
        Err(resp) => return resp,
    };
    let agent = req
        .agent
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty());
    match store.start_oauth_flow(req.id.trim(), agent) {
        Ok(started) => ok_json(&McpOAuthStarted {
            authorize_url: started.authorize_url,
            redirect_uri: started.redirect_uri,
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/mcp/oauth/disconnect` — clear stored OAuth credentials (global or per-agent
/// override) and return the refreshed server list.
#[must_use]
pub fn disconnect_mcp_oauth(store: &McpServers, body: &[u8]) -> Response {
    let req: McpOAuthRef = match super::response::require(body) {
        Ok(req) => req,
        Err(resp) => return resp,
    };
    let agent = req
        .agent
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .map(str::to_string);
    match store.delete_oauth(req.id.trim(), agent.as_deref()) {
        Ok(_) => mcp_servers_for_agent(store, agent.as_deref()),
        Err(e) => Response::from(&e),
    }
}

const MCP_APP_TIMEOUT: Duration = Duration::from_secs(30);
const MCP_APP_CALL_TIMEOUT: Duration = Duration::from_secs(45);

impl From<&mcp_client::McpClientError> for Response {
    fn from(e: &mcp_client::McpClientError) -> Self {
        let status = match e {
            mcp_client::McpClientError::BadRequest(_) => 400,
            mcp_client::McpClientError::Forbidden(_) => 403,
            mcp_client::McpClientError::NotFound(_) => 404,
            mcp_client::McpClientError::Upstream(_) => 502,
        };
        error(status, e.message())
    }
}

fn tool_to_dto(tool: mcp_client::McpAppToolInfo) -> McpAppToolDto {
    McpAppToolDto {
        name: tool.name,
        title: tool.title,
        description: tool.description,
        input_schema: tool.input_schema,
        ui_resource_uri: tool.ui_resource_uri,
        visibility: tool.visibility,
        read_only: tool.read_only,
    }
}

/// `POST /api/mcp/app/tools` — list tools and MCP App UI bindings on one registered MCP server.
#[must_use]
pub fn mcp_app_tools(store: &McpServers, body: &[u8]) -> Response {
    let req: McpAppToolsReq = match super::response::require(body) {
        Ok(req) => req,
        Err(resp) => return resp,
    };
    let server_id = req.server_id.trim();
    if server_id.is_empty() {
        return error(400, "missing server_id");
    }
    match mcp_client::list_tools(
        store.config(),
        server_id,
        req.agent.as_deref(),
        req.refresh,
        MCP_APP_TIMEOUT,
    ) {
        Ok(tools) => ok_json(&McpAppToolsResp {
            server_id: server_id.to_string(),
            tools: tools.into_iter().map(tool_to_dto).collect(),
        }),
        Err(err) => Response::from(&err),
    }
}

/// `POST /api/mcp/app/resources` — list resources declared by one registered MCP server
/// (`resources/list`).
#[must_use]
pub fn mcp_app_resources(store: &McpServers, body: &[u8]) -> Response {
    let req: McpAppToolsReq = match super::response::require(body) {
        Ok(req) => req,
        Err(resp) => return resp,
    };
    let server_id = req.server_id.trim();
    if server_id.is_empty() {
        return error(400, "missing server_id");
    }
    match mcp_client::list_resources(
        store.config(),
        server_id,
        req.agent.as_deref(),
        MCP_APP_TIMEOUT,
    ) {
        Ok(result) => ok_json(&McpAppRpcResp { result }),
        Err(err) => Response::from(&err),
    }
}

/// `POST /api/mcp/app/agent-catalog` — list UI-enabled tools across every MCP server attached to
/// an agent.
#[must_use]
pub fn mcp_app_agent_catalog(store: &McpServers, body: &[u8]) -> Response {
    let req: McpAppAgentCatalogReq = match super::response::require(body) {
        Ok(req) => req,
        Err(resp) => return resp,
    };
    let agent = req.agent.trim();
    match mcp_client::agent_app_catalog(store.config(), agent, MCP_APP_TIMEOUT) {
        Ok(servers) => ok_json(&McpAppAgentCatalogResp {
            agent: agent.to_string(),
            servers: servers
                .into_iter()
                .map(|s| McpAppServerCatalogDto {
                    server_id: s.server_id,
                    tools: s.tools.into_iter().map(tool_to_dto).collect(),
                    error: s.error,
                })
                .collect(),
        }),
        Err(err) => Response::from(&err),
    }
}

/// `POST /api/mcp/app/resource` — fetch and validate a `ui://` HTML resource from an MCP server.
#[must_use]
pub fn mcp_app_resource(store: &McpServers, body: &[u8]) -> Response {
    let req: McpAppResourceReq = match super::response::require(body) {
        Ok(req) => req,
        Err(resp) => return resp,
    };
    let server_id = req.server_id.trim();
    let uri = req.uri.trim();
    match mcp_client::read_ui_resource(
        store.config(),
        server_id,
        uri,
        req.agent.as_deref(),
        MCP_APP_TIMEOUT,
    ) {
        Ok(res) => ok_json(&McpAppResourceResp {
            uri: res.uri,
            mime_type: res.mime_type,
            html: res.html,
            prefers_border: res.prefers_border,
            csp: McpAppCspDto {
                connect_domains: res.csp.connect_domains,
                resource_domains: res.csp.resource_domains,
                frame_domains: res.csp.frame_domains,
                base_uri_domains: res.csp.base_uri_domains,
            },
            permissions: res.permissions,
            domain: res.domain,
        }),
        Err(err) => Response::from(&err),
    }
}

/// `POST /api/mcp/app/resource/raw` — read a non-UI resource on the owning MCP server.
#[must_use]
pub fn mcp_app_resource_raw(store: &McpServers, body: &[u8]) -> Response {
    let req: McpAppResourceReq = match super::response::require(body) {
        Ok(req) => req,
        Err(resp) => return resp,
    };
    let server_id = req.server_id.trim();
    let uri = req.uri.trim();
    match mcp_client::read_resource_raw(
        store.config(),
        server_id,
        uri,
        req.agent.as_deref(),
        MCP_APP_TIMEOUT,
    ) {
        Ok(result) => ok_json(&McpAppRpcResp { result }),
        Err(err) => Response::from(&err),
    }
}

/// `POST /api/mcp/app/call` — execute an app-visible tool on the owning MCP server.
#[must_use]
pub fn mcp_app_call(store: &McpServers, body: &[u8]) -> Response {
    let req: McpAppCallReq = match super::response::require(body) {
        Ok(req) => req,
        Err(resp) => return resp,
    };
    let server_id = req.server_id.trim();
    let tool = req.tool.trim();
    let arguments = if req.arguments.is_null() {
        serde_json::json!({})
    } else {
        req.arguments
    };
    match mcp_client::call_app_tool(
        store.config(),
        server_id,
        tool,
        &arguments,
        req.agent.as_deref(),
        MCP_APP_CALL_TIMEOUT,
    ) {
        Ok(result) => ok_json(&McpAppRpcResp { result }),
        Err(err) => Response::from(&err),
    }
}

/// One server's definition, with its secret requirements resolved against this machine's own
/// store — global plus this server's own project scope, the same precedence
/// `adi_secrets::Secrets::resolve` already gives a run.
fn server_dto(
    store: &McpServers,
    server: adi_mcp::McpServer,
    secrets: &Secrets,
    agent: Option<&str>,
) -> McpServerDto {
    let required = server.manifest.transport.required_secrets();
    let set = secrets
        .resolve(server.manifest.project.as_deref())
        .unwrap_or_default();
    let missing = required
        .iter()
        .filter(|name| !set.contains_key(name.as_str()))
        .cloned()
        .collect();
    let oauth = store
        .oauth_status(&server.id, agent)
        .ok()
        .flatten()
        .map(|s| McpOAuthStatusDto {
            connected: s.connected,
            source: match s.source {
                adi_mcp::OAuthScope::Global => "global".to_string(),
                adi_mcp::OAuthScope::Agent => "agent".to_string(),
            },
            expires_at: s.expires_at,
            has_refresh: s.has_refresh,
            scope: s.scope,
        });
    McpServerDto {
        id: server.id,
        name: server.manifest.name,
        description: server.manifest.description,
        project: server.manifest.project,
        transport: to_dto(server.manifest.transport),
        required_secrets: required.into_iter().collect(),
        missing_secrets: missing,
        oauth,
        created_at: server.manifest.created_at,
        updated_at: server.manifest.updated_at,
    }
}

fn to_dto(transport: Transport) -> McpTransportDto {
    match transport {
        Transport::Http { url, headers } => McpTransportDto::Http {
            url,
            headers: headers
                .into_iter()
                .map(|(k, v)| (k, value_to_dto(v)))
                .collect(),
        },
        Transport::Stdio { command, args, env } => McpTransportDto::Stdio {
            command,
            args,
            env: env.into_iter().map(|(k, v)| (k, value_to_dto(v))).collect(),
        },
    }
}

fn value_to_dto(value: Value) -> McpValueDto {
    match value {
        Value::Literal(text) => McpValueDto::Literal(text),
        Value::Secret { secret, prefix } => McpValueDto::Secret { secret, prefix },
    }
}

fn from_dto(transport: McpTransportDto) -> Transport {
    match transport {
        McpTransportDto::Http { url, headers } => Transport::Http {
            url,
            headers: headers
                .into_iter()
                .map(|(k, v)| (k, value_from_dto(v)))
                .collect(),
        },
        McpTransportDto::Stdio { command, args, env } => Transport::Stdio {
            command,
            args,
            env: env
                .into_iter()
                .map(|(k, v)| (k, value_from_dto(v)))
                .collect(),
        },
    }
}

fn value_from_dto(value: McpValueDto) -> Value {
    match value {
        McpValueDto::Literal(text) => Value::Literal(text),
        McpValueDto::Secret { secret, prefix } => Value::Secret { secret, prefix },
    }
}

// Map an mcp-store error to an HTTP status: bad id → 400, missing definition → 404, anything else
// (a store I/O or TOML failure) → 500 — the same three-way split `ToolStoreError` already gets.
impl From<&McpStoreError> for Response {
    fn from(e: &McpStoreError) -> Self {
        let status = match e {
            McpStoreError::InvalidId(_) => 400,
            McpStoreError::NotFound(_) => 404,
            McpStoreError::OAuth(_) => 502,
            McpStoreError::Config(_) => 500,
        };
        error(status, &e.to_string())
    }
}

impl FromBody for SaveMcpServer {
    const EXPECTED: &'static str =
        "expected JSON body { \"id\": \"…\", \"transport\": { \"kind\": \"http\"|\"stdio\", … } }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for McpServerRef {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for McpOAuthRef {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\", \"agent\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for McpAppToolsReq {
    const EXPECTED: &'static str =
        "expected JSON body { \"server_id\": \"…\", \"agent\"?: \"…\", \"refresh\"?: bool }";

    fn is_complete(&self) -> bool {
        !self.server_id.trim().is_empty()
    }
}

impl FromBody for McpAppAgentCatalogReq {
    const EXPECTED: &'static str = "expected JSON body { \"agent\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.agent.trim().is_empty()
    }
}

impl FromBody for McpAppResourceReq {
    const EXPECTED: &'static str =
        "expected JSON body { \"server_id\": \"…\", \"uri\": \"ui://…\", \"agent\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.server_id.trim().is_empty() && !self.uri.trim().is_empty()
    }
}

impl FromBody for McpAppCallReq {
    const EXPECTED: &'static str = "expected JSON body { \"server_id\": \"…\", \"tool\": \"…\", \"arguments\": {}, \"agent\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.server_id.trim().is_empty() && !self.tool.trim().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use adi_config::Config;
    use std::collections::BTreeMap;

    fn scratch(tag: &str) -> McpServers {
        let dir = std::env::temp_dir().join(format!(
            "adi-webapp-api-mcp-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&dir);
        McpServers::with_config(Config::with_root(dir))
    }

    fn http_body(id: &str, url: &str, secret: Option<&str>) -> Vec<u8> {
        let headers: BTreeMap<String, McpValueDto> = match secret {
            Some(name) => BTreeMap::from([(
                "Authorization".to_string(),
                McpValueDto::Secret {
                    secret: name.to_string(),
                    prefix: String::new(),
                },
            )]),
            None => BTreeMap::new(),
        };
        serde_json::to_vec(&SaveMcpServer {
            id: id.to_string(),
            name: String::new(),
            description: None,
            project: None,
            transport: McpTransportDto::Http {
                url: url.to_string(),
                headers,
            },
        })
        .expect("serialize")
    }

    #[test]
    fn save_then_list_round_trips_and_a_blank_name_falls_back_to_the_id() {
        let store = scratch("round-trip");
        let saved = save_mcp_server(&store, &http_body("n8n", "http://n8n.adi/mcp/", None));
        assert_eq!(saved.status, 200, "{}", saved.body);
        let state: McpServersState = serde_json::from_str(&saved.body).expect("state");
        assert_eq!(state.servers.len(), 1);
        assert_eq!(state.servers[0].id, "n8n");
        assert_eq!(state.servers[0].name, "n8n");
    }

    #[test]
    fn a_bearer_prefix_round_trips_through_save_and_list() {
        let store = scratch("bearer-prefix");
        let headers = BTreeMap::from([(
            "Authorization".to_string(),
            McpValueDto::Secret {
                secret: "N8N_MCP_ACCESS_TOKEN".to_string(),
                prefix: "Bearer ".to_string(),
            },
        )]);
        let body = serde_json::to_vec(&SaveMcpServer {
            id: "n8n".to_string(),
            name: String::new(),
            description: None,
            project: None,
            transport: McpTransportDto::Http {
                url: "http://n8n.adi/mcp-server/http".to_string(),
                headers,
            },
        })
        .expect("serialize");
        let saved = save_mcp_server(&store, &body);
        assert_eq!(saved.status, 200, "{}", saved.body);

        let res = mcp_servers(&store);
        let state: McpServersState = serde_json::from_str(&res.body).expect("state");
        let McpTransportDto::Http { headers, .. } = &state.servers[0].transport else {
            panic!("http");
        };
        assert_eq!(
            headers.get("Authorization"),
            Some(&McpValueDto::Secret {
                secret: "N8N_MCP_ACCESS_TOKEN".to_string(),
                prefix: "Bearer ".to_string()
            })
        );
        assert_eq!(
            state.servers[0].required_secrets,
            vec!["N8N_MCP_ACCESS_TOKEN".to_string()]
        );
    }

    #[test]
    fn required_and_missing_secrets_are_read_fresh_not_stored() {
        let store = scratch("missing");
        let _ = save_mcp_server(
            &store,
            &http_body("n8n", "http://n8n.adi/mcp/", Some("N8N_TOKEN")),
        );

        let res = mcp_servers(&store);
        let state: McpServersState = serde_json::from_str(&res.body).expect("state");
        assert_eq!(
            state.servers[0].required_secrets,
            vec!["N8N_TOKEN".to_string()]
        );
        assert_eq!(
            state.servers[0].missing_secrets,
            vec!["N8N_TOKEN".to_string()]
        );

        Secrets::with_config(store.config().clone())
            .set(None, "N8N_TOKEN", "sekret", None)
            .expect("set secret");
        let res = mcp_servers(&store);
        let state: McpServersState = serde_json::from_str(&res.body).expect("state");
        assert!(state.servers[0].missing_secrets.is_empty());
    }

    #[test]
    fn remove_deletes_it_and_an_unknown_id_404s() {
        let store = scratch("remove");
        let _ = save_mcp_server(&store, &http_body("n8n", "http://n8n.adi/mcp/", None));

        let body = serde_json::to_vec(&McpServerRef {
            id: "n8n".to_string(),
        })
        .expect("ser");
        let res = remove_mcp_server(&store, &body);
        assert_eq!(res.status, 200, "{}", res.body);
        let state: McpServersState = serde_json::from_str(&res.body).expect("state");
        assert!(state.servers.is_empty());

        let res = Response::from(&McpStoreError::NotFound("nope".to_string()));
        assert_eq!(res.status, 404);
    }

    #[test]
    fn a_blank_id_is_refused_with_400_before_touching_the_store() {
        let store = scratch("blank-id");
        let body = http_body("  ", "http://x", None);
        let res = save_mcp_server(&store, &body);
        assert_eq!(res.status, 400, "{}", res.body);
    }

    #[test]
    fn mcp_app_endpoints_return_semantic_http_status_codes() {
        let store = scratch("app-status-codes");
        let _ = save_mcp_server(&store, &http_body("demo", "http://demo.adi/mcp/", None));

        // Missing server → 404.
        let missing_srv = serde_json::to_vec(&McpAppToolsReq {
            server_id: "ghost".to_string(),
            agent: None,
            refresh: false,
        })
        .expect("ser");
        assert_eq!(mcp_app_tools(&store, &missing_srv).status, 404);

        // Missing agent → 404.
        let missing_agent = serde_json::to_vec(&McpAppAgentCatalogReq {
            agent: "no-such-agent".to_string(),
        })
        .expect("ser");
        assert_eq!(mcp_app_agent_catalog(&store, &missing_agent).status, 404);

        // Unattached server for an existing agent → 403.
        let agents = adi_agents::Agents::with_config(store.config().clone());
        let manifest: adi_agents::StoredAgentManifest = serde_json::from_value(serde_json::json!({
            "backend": "harness:adi",
            "created_at": 1,
            "updated_at": 1
        }))
        .expect("manifest");
        agents.save("planner", manifest).expect("save agent");
        let unattached = serde_json::to_vec(&McpAppToolsReq {
            server_id: "demo".to_string(),
            agent: Some("planner".to_string()),
            refresh: false,
        })
        .expect("ser");
        assert_eq!(mcp_app_tools(&store, &unattached).status, 403);

        // Non-ui:// URI on /resource → 400.
        let bad_ui_uri = serde_json::to_vec(&McpAppResourceReq {
            server_id: "demo".to_string(),
            uri: "https://evil.example/app.html".to_string(),
            agent: None,
        })
        .expect("ser");
        assert_eq!(mcp_app_resource(&store, &bad_ui_uri).status, 400);

        // Disallowed scheme on /resource/raw → 400.
        let bad_raw_uri = serde_json::to_vec(&McpAppResourceReq {
            server_id: "demo".to_string(),
            uri: "javascript:alert(1)".to_string(),
            agent: None,
        })
        .expect("ser");
        assert_eq!(mcp_app_resource_raw(&store, &bad_raw_uri).status, 400);
    }
}
