//! `adi-mcp-server` — ADI's remote MCP server library for `ChatGPT` Apps / Connectors and other
//! external MCP clients.
//!
//! Exposes a Streamable HTTP JSON-RPC 2.0 server over ADI's agents, tasks, knowledge bases, and
//! status surfaces, gated by per-client deny-by-default [`GrantManifest`] policies.

pub mod bridge;
pub mod error;
pub mod grant;
pub mod knowledge;
pub mod node_api;
pub mod node_id;
pub mod protocol;
pub mod server;
pub mod service;
mod tls;
pub mod token;
pub mod tools;
pub mod turn;
pub mod widgets;
mod ws;

pub use bridge::{
    AuthorizeSessionInfo, BridgeClient, GrantNodeInfo, InviteResponse, JoinResponse, LiveBridge,
    PairResponse, approve_session_with_router, detach_grant_node_on_router,
    fetch_authorize_session, invite_node_on_router, join_grant_on_router,
    list_grant_nodes_on_router, pair_with_router, revoke_on_router,
};

pub use error::{Error, Result};
pub use grant::{Capability, Grant, GrantManifest, Grants, ScopeList, new_grant_id};
pub use knowledge::{AppKnowledgeClient, KnowledgeClient};
pub use protocol::{
    CallToolResult, DEFAULT_PROTOCOL_VERSION, JsonRpcRequest, JsonRpcResponse, NodeRpcFrame,
    RouterRpcFrame, ToolAnnotations, ToolDefinition,
};
pub use server::{HttpOutcome, McpServer};

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use adi_config::Config;
    use serde_json::{Value, json};

    use super::*;

    #[derive(Debug)]
    struct StubKnowledge;

    impl KnowledgeClient for StubKnowledge {
        fn list_bases(&self) -> Result<Vec<Value>> {
            Ok(vec![
                json!({ "id": "project:adi/practices", "notes": 2 }),
                json!({ "id": "agent:adi-agent/memory", "notes": 5 }),
            ])
        }

        fn list_notes(
            &self,
            base: &str,
            _tags: Option<&[String]>,
            _limit: Option<usize>,
        ) -> Result<Value> {
            Ok(json!({
                "base": base,
                "notes": [{
                    "id": "n1",
                    "base": base,
                    "title": "MCP Architecture",
                    "tags": ["mcp", "architecture"]
                }]
            }))
        }

        fn search(
            &self,
            query: &str,
            bases: &[String],
            _limit: usize,
            text_only: bool,
        ) -> Result<Value> {
            Ok(json!({
                "query": query,
                "semantic": !text_only,
                "bases": bases,
                "hits": [{
                    "id": "n1",
                    "base": bases.first().cloned().unwrap_or_default(),
                    "title": "MCP Architecture",
                    "body": "Notes about ChatGPT MCP integration.",
                    "score": 0.91,
                    "chunk": 0
                }]
            }))
        }

        fn get_note(&self, base: &str, id: &str) -> Result<Value> {
            Ok(json!({
                "id": id,
                "base": base,
                "title": "MCP Architecture",
                "body": "Full body of note."
            }))
        }

        fn add_note(
            &self,
            base: &str,
            title: &str,
            body: &str,
            tags: &[String],
            _source: Option<&str>,
        ) -> Result<Value> {
            Ok(json!({ "base": base, "title": title, "body": body, "tags": tags }))
        }

        fn edit_note(
            &self,
            base: &str,
            id: &str,
            title: Option<&str>,
            body: Option<&str>,
            _tags: Option<&[String]>,
            _source: Option<&str>,
        ) -> Result<Value> {
            Ok(json!({ "base": base, "id": id, "title": title, "body": body }))
        }
    }

    fn server() -> (tempfile::TempDir, McpServer) {
        let dir = tempfile::tempdir().expect("tempdir");
        let srv = McpServer::with_config(Config::with_root(dir.path()), Arc::new(StubKnowledge));
        (dir, srv)
    }

    #[test]
    fn initialize_and_notifications_follow_streamable_http() {
        let (_dir, srv) = server();
        let grant = GrantManifest::local_dev();

        let init = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2025-03-26" }
            }),
            &grant,
        );
        assert_eq!(init.status, 200);
        let body = init.body.expect("body");
        assert_eq!(body["result"]["protocolVersion"], "2025-03-26");

        let notif = srv.handle_json(
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            &grant,
        );
        assert_eq!(notif.status, 202);
        assert!(notif.body.is_none());
    }

    #[test]
    fn every_tool_carries_openai_boolean_annotations() {
        let (_dir, srv) = server();
        let res = srv.handle_json(
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
            &GrantManifest::local_dev(),
        );
        let tools = res.body.expect("body")["result"]["tools"]
            .as_array()
            .expect("tools array")
            .clone();
        assert!(!tools.is_empty());
        for tool in tools {
            let ann = &tool["annotations"];
            assert!(
                ann.get("title")
                    .and_then(Value::as_str)
                    .is_some_and(|t| !t.trim().is_empty()),
                "missing annotations.title on {tool}"
            );
            assert!(ann["readOnlyHint"].is_boolean(), "{tool}");
            assert!(ann["destructiveHint"].is_boolean(), "{tool}");
            assert!(ann["openWorldHint"].is_boolean(), "{tool}");
            assert!(ann["idempotentHint"].is_boolean(), "{tool}");
            if let Some(props) = tool["inputSchema"]["properties"].as_object() {
                for (param, schema) in props {
                    assert!(
                        schema
                            .get("type")
                            .and_then(Value::as_str)
                            .is_some_and(|t| !t.is_empty()),
                        "missing type on parameter {param} of {}",
                        tool["name"]
                    );
                }
            }
        }
    }

    #[test]
    fn grant_enforces_knowledge_base_isolation_and_read_only_scope() {
        let (_dir, srv) = server();
        let grant = GrantManifest {
            label: "ChatGPT ReadOnly".into(),
            client: "chatgpt".into(),
            capabilities: [Capability::KnowledgeRead].into_iter().collect(),
            allowed_knowledge_bases: ScopeList::Allow {
                ids: vec!["project:adi/practices".into()],
            },
            ..GrantManifest::default()
        };

        // Only allowed base is returned.
        let list = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "adi_knowledge_list_bases", "arguments": {} }
            }),
            &grant,
        );
        let bases = list.body.expect("body")["result"]["structuredContent"]["bases"]
            .as_array()
            .expect("bases")
            .clone();
        assert_eq!(bases.len(), 1);
        assert_eq!(bases[0]["id"], "project:adi/practices");

        // Private agent memory is refused.
        let denied = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "adi_knowledge_get",
                    "arguments": { "base": "agent:adi-agent/memory", "id": "secret" }
                }
            }),
            &grant,
        );
        assert_eq!(denied.body.expect("body")["result"]["isError"], true);

        // Write tool is refused.
        let write_denied = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "adi_tasks_create",
                    "arguments": { "title": "Should fail" }
                }
            }),
            &grant,
        );
        assert_eq!(write_denied.body.expect("body")["result"]["isError"], true);
    }

    #[test]
    fn tasks_create_list_and_complete_round_trip() {
        let (_dir, srv) = server();
        let grant = GrantManifest::local_dev();

        let created = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "adi_tasks_create",
                    "arguments": { "title": "Ship ChatGPT MCP", "project": "adi" }
                }
            }),
            &grant,
        );
        let task_id = created.body.expect("body")["result"]["structuredContent"]["task"]["id"]
            .as_str()
            .expect("task id")
            .to_string();

        let done = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "adi_tasks_complete",
                    "arguments": { "id": task_id, "result": { "ok": true } }
                }
            }),
            &grant,
        );
        assert_eq!(
            done.body.expect("body")["result"]["structuredContent"]["task"]["status"],
            "done"
        );
    }

    #[test]
    fn mcp_app_resources_list_read_and_capabilities() {
        let (_dir, srv) = server();
        let grant = GrantManifest::local_dev();

        let init = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 19,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {
                        "extensions": {
                            "io.modelcontextprotocol/ui": {
                                "mimeTypes": ["text/html;profile=mcp-app"]
                            }
                        }
                    }
                }
            }),
            &grant,
        );
        let init_body = init.body.expect("init body");
        assert_eq!(
            init_body["result"]["capabilities"]["extensions"][widgets::MCP_APP_EXTENSION]["mimeTypes"]
                [0],
            widgets::MCP_APP_MIME
        );

        let tools_res = srv.handle_json(
            &json!({ "jsonrpc": "2.0", "id": 18, "method": "tools/list" }),
            &grant,
        );
        let tools_arr = tools_res.body.expect("tools body")["result"]["tools"]
            .as_array()
            .expect("tools")
            .clone();
        let tasks_tool = tools_arr
            .iter()
            .find(|t| t["name"] == "adi_tasks_list")
            .expect("adi_tasks_list");
        assert_eq!(tasks_tool["_meta"]["ui"]["resourceUri"], widgets::URI_TASKS);
        assert_eq!(
            tasks_tool["_meta"]["openai/outputTemplate"],
            widgets::URI_TASKS
        );

        let list = srv.handle_json(
            &json!({ "jsonrpc": "2.0", "id": 20, "method": "resources/list" }),
            &grant,
        );
        let resources = list.body.expect("body")["result"]["resources"]
            .as_array()
            .expect("resources")
            .clone();
        assert_eq!(resources.len(), 3);
        for res in &resources {
            assert_eq!(res["mimeType"], widgets::MCP_APP_MIME);
            assert_eq!(res["_meta"]["ui"]["prefersBorder"], true);
            assert!(res["_meta"]["ui"]["csp"]["connectDomains"].is_array());
        }

        let read = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 21,
                "method": "resources/read",
                "params": { "uri": widgets::URI_AGENT_RUN }
            }),
            &grant,
        );
        let contents = read.body.expect("body")["result"]["contents"]
            .as_array()
            .expect("contents")
            .clone();
        assert_eq!(contents[0]["mimeType"], widgets::MCP_APP_MIME);
        let html = contents[0]["text"].as_str().unwrap();
        assert!(html.contains("ui/initialize"));
        assert!(html.contains("ui/notifications/tool-result"));
        assert!(html.contains("window.openai"));
    }

    #[test]
    fn list_and_search_tools_include_items_in_text_content() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cfg = Config::with_root(dir.path());
        let agents = adi_agents::Agents::with_config(cfg.clone());
        agents
            .save(
                "research-bot",
                adi_agents::StoredAgentManifest {
                    project: Some("adi".into()),
                    tags: vec!["research".into()],
                    ..Default::default()
                },
            )
            .expect("save agent");

        let srv = McpServer::with_config(cfg, Arc::new(StubKnowledge));
        let grant = GrantManifest::local_dev();

        // Create a task and verify adi_tasks_list text contains ID and title
        let created = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 30,
                "method": "tools/call",
                "params": {
                    "name": "adi_tasks_create",
                    "arguments": { "title": "Verify MCP text output", "project": "adi" }
                }
            }),
            &grant,
        );
        let task_id = created.body.expect("body")["result"]["structuredContent"]["task"]["id"]
            .as_str()
            .expect("task id")
            .to_string();

        let tasks_list = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 31,
                "method": "tools/call",
                "params": { "name": "adi_tasks_list", "arguments": {} }
            }),
            &grant,
        );
        let tasks_text = tasks_list.body.expect("body")["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(tasks_text.contains(&task_id), "{tasks_text}");
        assert!(
            tasks_text.contains("Verify MCP text output"),
            "{tasks_text}"
        );

        // Verify adi_agents_list text contains the agent's name, project, and tags
        let agents_list = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 32,
                "method": "tools/call",
                "params": { "name": "adi_agents_list", "arguments": {} }
            }),
            &grant,
        );
        let agents_text = agents_list.body.expect("body")["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(agents_text.contains("research-bot"), "{agents_text}");
        assert!(agents_text.contains("project=adi"), "{agents_text}");

        // Verify knowledge bases & search text include actual base ids and hit titles
        let bases = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 33,
                "method": "tools/call",
                "params": { "name": "adi_knowledge_list_bases", "arguments": {} }
            }),
            &grant,
        );
        let bases_text = bases.body.expect("body")["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(bases_text.contains("project:adi/practices"), "{bases_text}");

        let search = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 34,
                "method": "tools/call",
                "params": { "name": "adi_knowledge_search", "arguments": { "query": "MCP" } }
            }),
            &grant,
        );
        let search_text = search.body.expect("body")["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(search_text.contains("MCP Architecture"), "{search_text}");
    }

    #[test]
    fn negotiates_skybridge_mime_for_legacy_clients_and_mcp_app_for_ui_clients() {
        let (_dir, srv) = server();
        let legacy_grant = GrantManifest {
            client: "chatgpt-legacy".into(),
            ..GrantManifest::local_dev()
        };
        let init_legacy = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 40,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {}
                }
            }),
            &legacy_grant,
        );
        assert!(init_legacy.body.expect("init")["result"]["capabilities"]["extensions"].is_null());

        let list_legacy = srv.handle_json(
            &json!({ "jsonrpc": "2.0", "id": 41, "method": "resources/list" }),
            &legacy_grant,
        );
        assert_eq!(
            list_legacy.body.expect("list")["result"]["resources"][0]["mimeType"],
            widgets::SKYBRIDGE_MIME
        );

        let read_legacy = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 42,
                "method": "resources/read",
                "params": { "uri": widgets::URI_TASKS }
            }),
            &legacy_grant,
        );
        assert_eq!(
            read_legacy.body.expect("read")["result"]["contents"][0]["mimeType"],
            widgets::SKYBRIDGE_MIME
        );
    }

    #[test]
    fn project_scoping_new_tools_and_tasks_only_search_work() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cfg = Config::with_root(dir.path());
        let agents = adi_agents::Agents::with_config(cfg.clone());
        let mut args_a = adi_agents::RawAgentArguments::new();
        args_a.insert(
            "system_prompt".into(),
            json!("Helps maintain the ADI project.\nSecond line."),
        );
        agents
            .save(
                "adi-bot",
                adi_agents::StoredAgentManifest {
                    project: Some("adi".into()),
                    arguments: args_a,
                    ..Default::default()
                },
            )
            .expect("save adi-bot");
        agents
            .save(
                "secret-bot",
                adi_agents::StoredAgentManifest {
                    project: Some("other".into()),
                    ..Default::default()
                },
            )
            .expect("save secret-bot");

        let srv = McpServer::with_config(cfg, Arc::new(StubKnowledge));
        let scoped = GrantManifest {
            label: "Scoped".into(),
            client: "chatgpt".into(),
            capabilities: Capability::all(),
            allowed_agents: ScopeList::All,
            allowed_knowledge_bases: ScopeList::Allow {
                ids: vec!["project:adi/practices".into()],
            },
            allowed_projects: ScopeList::Allow {
                ids: vec!["adi".into()],
            },
            ..GrantManifest::default()
        };

        // Unscoped project rejected under Allow { ["adi"] }
        assert!(scoped.require_project(None).is_err());
        assert!(scoped.require_project(Some("other")).is_err());
        assert!(scoped.require_project(Some("adi")).is_ok());

        // adi_agents_list filters by allowed_projects and includes description
        let agents_res = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 50,
                "method": "tools/call",
                "params": { "name": "adi_agents_list", "arguments": {} }
            }),
            &scoped,
        );
        let agents_arr = agents_res.body.expect("body")["result"]["structuredContent"]["agents"]
            .as_array()
            .expect("agents")
            .clone();
        assert_eq!(agents_arr.len(), 1);
        assert_eq!(agents_arr[0]["name"], "adi-bot");
        assert_eq!(
            agents_arr[0]["description"],
            "Helps maintain the ADI project."
        );

        // adi_knowledge_list_notes works
        let notes_res = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 51,
                "method": "tools/call",
                "params": {
                    "name": "adi_knowledge_list_notes",
                    "arguments": { "base": "project:adi/practices" }
                }
            }),
            &scoped,
        );
        assert_eq!(
            notes_res.body.expect("body")["result"]["structuredContent"]["notes"][0]["title"],
            "MCP Architecture"
        );

        // adi_agent_runs without agent works across permitted agents
        let runs_res = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 52,
                "method": "tools/call",
                "params": { "name": "adi_agent_runs", "arguments": {} }
            }),
            &scoped,
        );
        assert_ne!(runs_res.body.expect("body")["result"]["isError"], true);

        // Parent task + subtask filter + status update via adi_tasks_update
        let parent = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 53,
                "method": "tools/call",
                "params": {
                    "name": "adi_tasks_create",
                    "arguments": { "title": "Parent task", "project": "adi" }
                }
            }),
            &scoped,
        );
        let parent_id = parent.body.expect("body")["result"]["structuredContent"]["task"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let child = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 54,
                "method": "tools/call",
                "params": {
                    "name": "adi_tasks_create",
                    "arguments": { "title": "Subtask alpha", "parent": parent_id }
                }
            }),
            &scoped,
        );
        let child_id = child.body.expect("body")["result"]["structuredContent"]["task"]["id"]
            .as_str()
            .unwrap()
            .to_string();

        let sub_list = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 55,
                "method": "tools/call",
                "params": {
                    "name": "adi_tasks_list",
                    "arguments": { "parent": parent_id }
                }
            }),
            &scoped,
        );
        let sub_arr = sub_list.body.expect("body")["result"]["structuredContent"]["tasks"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(sub_arr.len(), 1);
        assert_eq!(sub_arr[0]["id"], child_id);

        // Update status to done then back to open via adi_tasks_update
        let mark_done = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 56,
                "method": "tools/call",
                "params": {
                    "name": "adi_tasks_update",
                    "arguments": { "id": child_id, "status": "done" }
                }
            }),
            &scoped,
        );
        assert_eq!(
            mark_done.body.expect("body")["result"]["structuredContent"]["task"]["status"],
            "done"
        );
        let reopen = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 57,
                "method": "tools/call",
                "params": {
                    "name": "adi_tasks_update",
                    "arguments": { "id": child_id, "status": "open" }
                }
            }),
            &scoped,
        );
        assert_eq!(
            reopen.body.expect("body")["result"]["structuredContent"]["task"]["status"],
            "open"
        );

        // TasksRead-only grant can call `search` (tasks only)
        let tasks_only = GrantManifest {
            capabilities: [Capability::TasksRead].into_iter().collect(),
            allowed_projects: ScopeList::Allow {
                ids: vec!["adi".into()],
            },
            ..GrantManifest::default()
        };
        let search_tasks = srv.handle_json(
            &json!({
                "jsonrpc": "2.0",
                "id": 58,
                "method": "tools/call",
                "params": { "name": "search", "arguments": { "query": "Subtask alpha" } }
            }),
            &tasks_only,
        );
        let results = search_tasks.body.expect("body")["result"]["structuredContent"]["results"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(results.len(), 1);
        assert!(results[0]["id"].as_str().unwrap().starts_with("task:"));
    }
}
