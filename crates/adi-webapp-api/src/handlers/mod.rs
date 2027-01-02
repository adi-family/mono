//! The `/api/*` server surface: the real backend over the [`adi_ports_manager`] port
//! registry. Each handler returns `(status, json_body)`; the host ([`adi-app`](../adi-app))
//! owns the socket and writes the response. Compiled only with the `server` feature,
//! which pulls in the filesystem-backed registry and so is native-only.

/// Decode a `POST` body into the named type, binding it — or answer the 400 that says what the
/// type wanted, returning from the enclosing handler.
///
/// A macro rather than a function because of that return: a handler answers with a [`Response`],
/// so there is no `?` to lean on, and the four-line `match` this replaces was the same four lines
/// at some sixty endpoints. [`require`] itself is still there for the callers that want the
/// `Result` — [`mutate`] is one.
macro_rules! require {
    ($body:expr, $ty:ty) => {
        match $crate::handlers::response::require::<$ty>($body) {
            Ok(req) => req,
            Err(bad) => return bad,
        }
    };
}

mod acl;
mod agents;
mod channels;
/// Per-viewer chat read cursors and unread message counts (`/api/chats/unread`, `/api/chats/read*`).
mod chat_reads;
mod custom_chats;
mod dashboards;
mod db;
mod diagnostics;
/// The registry of embedding backends the indexer, knowledge and facts stores resolve through.
mod embedding_backends;
mod escalations;
mod files;
mod fleet;
mod fs;
mod guides;
mod health;
mod knowledge;
/// The LLM gateway's journal — every model API call made through `llm.adi`.
mod llm;
/// The registry of LLM backends an agent may answer on, and the shared record of which are spent.
mod llm_backends;
mod marketplace;
mod mcp;
mod mesh;
mod meta;
/// Per-user notifications inbox, settings, and read/dismiss/watch state (`/api/notifications*`).
mod notifications;
mod oauth;
mod ports;
mod projects;
/// Drawing a pairing invite as a QR code. Private: nothing outside answers with one, and the
/// module is a renderer rather than an endpoint.
mod qr;
mod response;
mod secrets;
/// A user's own BYO-credentials scope, and the server's `[user_secrets]` policy.
mod secrets_mine;
mod services;
mod shared_assets;
/// Sibling account resolution and 2-machine confirmation endpoints (`/api/siblings*`).
mod siblings;
/// Auto-detected and manually configured installed software on this machine.
mod software;
mod system;
mod tasks;
mod tools;
mod triggers;
mod update;
mod usage;
/// Bus events `dashboards`/`marketplace`/`fleet` publish for `adi-usage` to pick up
/// (ADI-MONO-157). Internal plumbing, not an endpoint of its own — nothing re-exports it.
mod usage_events;
/// Per-user client-specific configuration (`GET|PUT|POST /api/user/me/config`).
mod user_config;
/// Server-side user personalisation profiles and custom avatars (`/api/user/profile*`, `/api/user/avatar*`).
mod user_profiles;
mod voice;
mod workflows;
mod workspaces;

pub use acl::*;
pub use agents::*;
pub use channels::*;
pub use chat_reads::*;
pub use custom_chats::*;
pub use dashboards::*;
pub use db::*;
pub use diagnostics::*;
pub use embedding_backends::*;
pub use escalations::*;
pub use files::*;
pub use fleet::*;
pub use fs::*;
pub use health::*;
pub use knowledge::*;
pub use llm::*;
pub use llm_backends::*;
pub use marketplace::*;
pub use mcp::*;
pub use mesh::*;
pub use meta::*;
pub use notifications::*;
pub use oauth::*;
pub use ports::*;
pub use projects::*;
pub use response::{Response, error, ok_json};
pub use secrets::*;
pub use secrets_mine::*;
pub use services::*;
pub use shared_assets::*;
pub use siblings::*;
pub use software::*;
pub use system::*;
pub use tasks::*;
pub use tools::*;
pub use triggers::*;
pub use update::*;
pub use usage::*;
pub use user_config::*;
pub use user_profiles::*;
pub use voice::*;
pub use workflows::*;
pub use workspaces::*;

#[cfg(test)]
use adi_agents::Agents;
#[cfg(test)]
use adi_ports_manager::Ports;
#[cfg(test)]
use adi_projects::Projects;
#[cfg(test)]
use adi_tasks::Tasks;
#[cfg(test)]
use adi_triggers::Triggers;
#[cfg(test)]
use std::time::Instant;

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use adi_agents::Backend;
    use adi_agents::runner::Session;
    use adi_agents::store::SessionStore;
    use adi_ports_manager::Config;
    use serde_json::Value;

    use super::*;

    /// No headers — what every direct call site except a real HTTP request passes.
    fn no_headers() -> HashMap<String, String> {
        HashMap::new()
    }

    fn temp_manager() -> Ports {
        // Isolated registry per test so we never touch the real one.
        let path = std::env::temp_dir().join(format!(
            "adi-webapp-api-{}-{:?}/registry.json",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
        Ports::with_config(Config {
            registry_path: path,
            ..Config::default()
        })
    }

    fn temp_agents() -> Agents {
        let root = std::env::temp_dir().join(format!(
            "adi-webapp-api-agents-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Agents::with_config(adi_config::Config::with_root(root))
    }

    /// Seed a live run of `agent`: a session in the store whose runner state names *this* process,
    /// which is exactly what a run in flight looks like to the counter.
    ///
    /// Both halves of the identity, as a real spawn records them. A bare pid does not read as
    /// running and should not — the kernel reissues the number, so a child is named by when it
    /// started as well.
    ///
    /// The `backend` is the record's own, not the agent's: liveness is asked of whichever runner
    /// started the session, so it has to be one something runs.
    fn seed_live_run(store: &Agents, backend: &str, agent: &str) {
        let sessions = SessionStore::new(store.config().module("sessions").dir());
        let record = sessions
            .create(agent, Backend::from(backend), "/tmp", "seeded")
            .expect("open a session");
        let pid = std::process::id();
        sessions
            .session(agent, &record.id)
            .set_state(serde_json::json!({
                "pid": pid,
                "started": adi_osext::process_start_millis(pid).expect("this platform can say"),
            }))
            .expect("record a live pid");
    }

    #[test]
    fn create_service_writes_the_hive_yaml_and_reports_it() {
        let store = temp_projects();
        // The auto `http` port is a ports-manager command the detail read executes, so pin
        // command execution to an isolated registry.
        let Response { status, body } = adi_ports_manager::with_ports(temp_manager(), || {
            create_service(
                &store,
                br#"{"project":"demo","name":"api","run":"bun run start","host":"demo.adi"}"#,
                &[],
            )
        });
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["services"][0]["name"], "api");
        assert_eq!(v["services"][0]["host"], "demo.adi");
        assert_eq!(v["services"][0]["run"], "bun run start");
        let text = std::fs::read_to_string(store.hive_path("demo").unwrap()).unwrap();
        assert!(
            text.contains("bash`ports-manager.get('demo/api', 'http')`"),
            "the auto port is written as a ports-manager command, got: {text}"
        );
        assert!(
            text.contains("version"),
            "fields outside `services` survive the rewrite, got: {text}"
        );
    }

    #[test]
    fn create_service_preserves_existing_entries_and_their_port_commands() {
        let store = temp_projects();
        let path = store.hive_path("demo").unwrap();
        std::fs::write(
            &path,
            "services:\n  web:\n    rollout:\n      recreate:\n        ports:\n          http: bash`ports-manager.get('demo/web', 'http')`\n    runner:\n      script:\n        run: bun serve\n",
        )
        .unwrap();
        let Response { status, body } = adi_ports_manager::with_ports(temp_manager(), || {
            create_service(
                &store,
                br#"{"project":"demo","name":"api","run":"cargo run","port":45112}"#,
                &[],
            )
        });
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["services"].as_array().unwrap().len(), 2);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(
            text.contains("bash`ports-manager.get('demo/web', 'http')`"),
            "the existing entry's port command survives the rewrite, got: {text}"
        );
        assert!(
            text.contains("45112"),
            "the explicit port is written: {text}"
        );
    }

    #[test]
    fn create_service_refuses_duplicates_bad_names_and_unknown_projects() {
        let store = temp_projects();
        let req = br#"{"project":"demo","name":"api","run":"bun start","port":45113}"#;
        let Response { status, .. } = create_service(&store, req, &[]);
        assert_eq!(status, 200);
        let Response { status, .. } = create_service(&store, req, &[]);
        assert_eq!(status, 409, "the same name again is a conflict");
        let Response { status, .. } = create_service(
            &store,
            br#"{"project":"demo","name":"../evil","run":"x"}"#,
            &[],
        );
        assert_eq!(status, 400, "a path-escaping name is rejected");
        let Response { status, .. } = create_service(
            &store,
            br#"{"project":"nope","name":"api","run":"x","port":45114}"#,
            &[],
        );
        assert_eq!(status, 404, "an unregistered project is rejected");
    }

    #[test]
    fn create_service_writes_a_docker_runner() {
        let store = temp_projects();
        let Response { status, body } = adi_ports_manager::with_ports(temp_manager(), || {
            create_service(
                &store,
                br#"{"project":"demo","name":"web","host":"web.adi","port":45120,
                     "docker":{"image":"nginx:1.27","container_port":80,
                       "volumes":["./site:/usr/share/nginx/html:ro",""],
                       "environment":{"LOG_LEVEL":"debug"},"pull":"missing",
                       "args":["--memory=512m"],"command":["nginx","-g","daemon off;"]}}"#,
                &[],
            )
        });
        assert_eq!(status, 200, "{body}");
        // The read-back view shows a docker service by its image as the "command".
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["services"][0]["name"], "web");
        assert_eq!(v["services"][0]["run"], "docker: nginx:1.27");

        let text = std::fs::read_to_string(store.hive_path("demo").unwrap()).unwrap();
        assert!(
            text.contains("docker:"),
            "a docker runner is written: {text}"
        );
        assert!(text.contains("image: nginx:1.27"), "got: {text}");
        assert!(text.contains("http: 80"), "container port mapping: {text}");
        assert!(text.contains("pull: missing"), "got: {text}");
        assert!(text.contains("LOG_LEVEL: debug"), "got: {text}");
        assert!(text.contains("--memory=512m"), "got: {text}");
        assert!(
            !text.contains("script:"),
            "a docker service must not also write a script runner: {text}"
        );
        // Blank volume entries are dropped.
        assert!(
            text.contains("./site:/usr/share/nginx/html:ro"),
            "got: {text}"
        );
    }

    #[test]
    fn create_service_requires_a_run_or_a_docker_image() {
        let store = temp_projects();
        // Neither a run command nor a docker image → 400.
        let Response { status, .. } =
            create_service(&store, br#"{"project":"demo","name":"x"}"#, &[]);
        assert_eq!(status, 400);
        // A docker block with a blank image → 400.
        let Response { status, .. } = create_service(
            &store,
            br#"{"project":"demo","name":"x","docker":{"image":"  "}}"#,
            &[],
        );
        assert_eq!(status, 400);
    }

    /// A local stand-in for the real `plain` template — `seed_defaults` only ever writes a
    /// template folder that is missing, so writing this one first keeps a test that only cares
    /// about archive/delete off the network `bun create` the real one runs. Writes just enough
    /// of a one-origin `hive.yaml` for the archive/restore park-and-return mechanics to have
    /// something to move.
    fn seed_plain_template(cfg: &adi_config::Config) {
        let dir = cfg.module("templates").dir().join("plain");
        std::fs::create_dir_all(&dir).expect("template dir");
        let command = r#"mkdir -p "$ADI_DASHBOARD_DIR/.adi" && printf 'version: "1"\nservices:\n  frontend:\n    proxy:\n      host: %s\n    runner: {type: script, script: {run: "true", working_dir: .}}\n  backend:\n    proxy:\n      host: %s\n      path: /api\n    runner: {type: script, script: {run: "true", working_dir: .}}\n' "$ADI_DASHBOARD_HOST" "$ADI_DASHBOARD_HOST" > "$ADI_DASHBOARD_DIR/.adi/hive.yaml""#;
        let escaped = command.replace('\\', "\\\\").replace('"', "\\\"");
        std::fs::write(
            dir.join("template.toml"),
            format!("label = \"Plain\"\nengine = \"bash\"\ncommand = \"{escaped}\"\n"),
        )
        .expect("template.toml");
    }

    /// An isolated config rooted in a temp dir, so a dashboards test never touches the real store.
    fn temp_dashboards_cfg() -> adi_config::Config {
        let root = std::env::temp_dir().join(format!(
            "adi-webapp-api-dash-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        adi_config::Config::with_root(root)
    }

    #[test]
    fn dashboard_archive_parks_hive_and_restore_returns_it() {
        let cfg = temp_dashboards_cfg();
        let ports = temp_manager();
        seed_plain_template(&cfg);

        // Scaffold one dashboard; its live hive file is what the supervisor globs.
        let Response { status, body } = create_dashboard(&cfg, &ports, br#"{"name":"Metrics"}"#);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let id = v["dashboard"]["id"].as_str().unwrap().to_string();
        let dir = cfg.module("dashboards").dir().join(&id);
        assert!(dir.join(".adi/hive.yaml").is_file());

        let ref_body = format!(r#"{{"id":{}}}"#, serde_json::to_string(&id).unwrap());

        // Archive: manifest records archived_at, the hive file is parked out of the glob, and the
        // fresh listing flags the dashboard.
        let Response { status, body } = archive_dashboard(&cfg, &ports, &[], ref_body.as_bytes());
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let d = &v["dashboards"][0];
        assert_eq!(d["id"], id);
        assert!(
            d["archived_at"].as_u64().is_some(),
            "archived_at set: {body}"
        );
        assert!(
            !dir.join(".adi/hive.yaml").exists(),
            "live hive file is parked"
        );
        assert!(
            dir.join(".adi/hive.yaml.archived").is_file(),
            "parked file present"
        );
        let toml = std::fs::read_to_string(dir.join("config.toml")).unwrap();
        assert!(
            toml.contains("archived_at ="),
            "manifest records archive: {toml}"
        );

        // Restore: the hive file returns to the glob and archived_at clears.
        let Response { status, body } = unarchive_dashboard(&cfg, &ports, &[], ref_body.as_bytes());
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(
            v["dashboards"][0]["archived_at"].is_null(),
            "archived_at cleared: {body}"
        );
        assert!(dir.join(".adi/hive.yaml").is_file(), "hive file restored");
        assert!(
            !dir.join(".adi/hive.yaml.archived").exists(),
            "parked file removed"
        );

        // Bad ids: an unknown or path-escaping id is a 404; a blank or unparseable body is a 400.
        assert_eq!(
            archive_dashboard(&cfg, &ports, &[], br#"{"id":"ghost"}"#).status,
            404
        );
        assert_eq!(
            archive_dashboard(&cfg, &ports, &[], br#"{"id":"../evil"}"#).status,
            404
        );
        assert_eq!(
            archive_dashboard(&cfg, &ports, &[], br#"{"id":""}"#).status,
            400
        );
        assert_eq!(
            archive_dashboard(&cfg, &ports, &[], b"not json").status,
            400
        );
    }

    #[test]
    fn dashboard_delete_requires_archived_then_removes_dir() {
        let cfg = temp_dashboards_cfg();
        let ports = temp_manager();
        seed_plain_template(&cfg);

        let Response { body, .. } = create_dashboard(&cfg, &ports, br#"{"name":"Metrics"}"#);
        let v: Value = serde_json::from_str(&body).unwrap();
        let id = v["dashboard"]["id"].as_str().unwrap().to_string();
        let dir = cfg.module("dashboards").dir().join(&id);
        let ref_body = format!(r#"{{"id":{}}}"#, serde_json::to_string(&id).unwrap());

        // A live dashboard can't be deleted — it must be archived first, so the running servers
        // are never pulled out from under themselves.
        let Response { status, .. } = delete_dashboard(&cfg, &ports, &[], ref_body.as_bytes());
        assert_eq!(status, 409, "delete refused while live");
        assert!(dir.is_dir(), "directory left untouched");

        // Archive, then delete removes the whole directory and drops it from the listing.
        let _ = archive_dashboard(&cfg, &ports, &[], ref_body.as_bytes());
        let Response { status, body } = delete_dashboard(&cfg, &ports, &[], ref_body.as_bytes());
        assert_eq!(status, 200, "{body}");
        assert!(!dir.exists(), "directory removed");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(
            v["dashboards"].as_array().unwrap().is_empty(),
            "listing is empty: {body}"
        );

        assert_eq!(
            delete_dashboard(&cfg, &ports, &[], br#"{"id":"ghost"}"#).status,
            404
        );
        assert_eq!(
            delete_dashboard(&cfg, &ports, &[], br#"{"id":""}"#).status,
            400
        );
    }

    /// An isolated tasks store rooted in a temp dir, so a tasks test never touches the real one.
    fn temp_tasks() -> Tasks {
        let root = std::env::temp_dir().join(format!(
            "adi-webapp-api-tasks-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Tasks::with_config(adi_config::Config::with_root(root))
    }

    #[test]
    fn delete_task_removes_it_and_reparents_children() {
        let store = temp_tasks();

        // A parent with one child.
        let _ = create_task(&store, None, br#"{"title":"parent"}"#);
        let Response { body, .. } = tasks(&store);
        let v: Value = serde_json::from_str(&body).unwrap();
        let parent_id = v["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["title"] == "parent")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let child_body = format!(
            r#"{{"title":"child","parent":{}}}"#,
            serde_json::to_string(&parent_id).unwrap()
        );
        let _ = create_task(&store, None, child_body.as_bytes());

        // Deleting the parent removes it and reparents the child to the root (no dangling link).
        let ref_body = format!(r#"{{"id":{}}}"#, serde_json::to_string(&parent_id).unwrap());
        let Response { status, body } = delete_task(&store, None, ref_body.as_bytes());
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let list = v["tasks"].as_array().unwrap();
        assert!(
            !list.iter().any(|t| t["id"] == parent_id.as_str()),
            "parent is gone: {body}"
        );
        let child = list.iter().find(|t| t["title"] == "child").unwrap();
        assert!(
            child["parent"].is_null(),
            "child reparented to root: {body}"
        );

        assert_eq!(delete_task(&store, None, br#"{"id":"ghost"}"#).status, 404);
        assert_eq!(delete_task(&store, None, br#"{"id":""}"#).status, 400);
    }

    /// Spec section F: the panel's own completion form validates against `output_schema` exactly
    /// like `adi-mono tasks complete --result` does, and names the same offending path on a
    /// mismatch.
    #[test]
    fn complete_task_validates_against_output_schema_like_the_cli_does() {
        let store = temp_tasks();
        let created = store
            .create_full(adi_tasks::NewTask {
                title: "review".into(),
                output_schema: Some(serde_json::json!({
                    "type": "object",
                    "properties": {"ok": {"type": "boolean"}},
                    "required": ["ok"]
                })),
                ..adi_tasks::NewTask::default()
            })
            .expect("create");
        let id = created.task.id.clone();

        let bad = format!(r#"{{"id":"{id}","result":{{"ok":"not a bool"}}}}"#);
        let Response { status, body } = complete_task(&store, bad.as_bytes());
        assert_eq!(status, 400, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["error"].as_str().unwrap().contains("/ok"), "{body}");

        let good = format!(r#"{{"id":"{id}","result":{{"ok":true}}}}"#);
        let Response { status, body } = complete_task(&store, good.as_bytes());
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let row = v["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == id)
            .unwrap();
        assert_eq!(row["status"], "done");
        assert_eq!(row["result"]["ok"], true);

        assert_eq!(complete_task(&store, br#"{"id":"ghost"}"#).status, 404);
        assert_eq!(complete_task(&store, br#"{"id":""}"#).status, 400);
    }

    #[test]
    fn give_up_task_stores_a_fact_without_changing_status() {
        let store = temp_tasks();
        let created = store
            .create("ship it".into(), None, None, None, None, None)
            .expect("create");
        let id = created.task.id.clone();

        let body = format!(r#"{{"id":"{id}","reason":"no API key"}}"#);
        let Response { status, body } = give_up_task(&store, body.as_bytes());
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let row = v["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == id)
            .unwrap();
        assert_eq!(
            row["status"], "open",
            "give-up is a fact, not a status change"
        );
        assert_eq!(row["give_up_reason"], "no API key");

        assert_eq!(
            give_up_task(&store, br#"{"id":"ghost","reason":"x"}"#).status,
            404
        );
        assert_eq!(
            give_up_task(&store, br#"{"id":"t1","reason":""}"#).status,
            400
        );
    }

    #[test]
    fn update_task_edits_fields_and_returns_fresh_tree() {
        let store = temp_tasks();
        let Response { status, body } = create_task(
            &store,
            None,
            br#"{"title":"ship it","assignee":"igor","tag":"v1"}"#,
        );
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let id = v["tasks"][0]["id"].as_str().unwrap().to_string();
        assert_eq!(v["tasks"][0]["assignee"], "igor");

        let patch = format!(
            r#"{{"id":"{id}","title":"ship it now","assignee":"solver","details":"notes"}}"#
        );
        let Response { status, body } = update_task(&store, None, patch.as_bytes());
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let row = &v["tasks"][0];
        assert_eq!(row["title"], "ship it now");
        assert_eq!(row["assignee"], "solver");
        assert_eq!(row["details"], "notes");

        assert_eq!(
            update_task(&store, None, br#"{"id":"ghost","title":"x"}"#).status,
            404
        );
        assert_eq!(update_task(&store, None, br#"{"id":""}"#).status, 400);
    }

    #[test]
    fn task_conversations_and_detail_link_sessions_and_activity() {
        let root = std::env::temp_dir().join(format!(
            "adi-webapp-api-task-detail-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        let cfg = adi_config::Config::with_root(&root);
        let store = Tasks::with_config(cfg.clone());
        let agents_store = Agents::with_config(cfg.clone());
        let events = adi_events::Events::with_config(cfg.clone());

        let parent = store
            .create(
                "Migrate webhooks".into(),
                None,
                Some("billing".into()),
                None,
                None,
                None,
            )
            .expect("parent");
        let child = store
            .create(
                "Update handlers".into(),
                None,
                None,
                None,
                Some(parent.task.id.clone()),
                None,
            )
            .expect("child");
        let _ = store
            .complete(&child.task.id, None)
            .expect("complete child");
        let _ = store.relay_pending_events();

        let sessions = SessionStore::new(cfg.module("sessions").dir());
        let sess = sessions
            .create(
                "solver",
                Backend::from("process:claude"),
                "/tmp",
                &format!("Work task {}: migrate handlers", parent.task.id),
            )
            .expect("session");

        let Response { status, body } = task_conversations(&store, &agents_store);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["counts"][&parent.task.id], 1);
        assert!(v.get("running_agents").is_none());

        let Response { status, body } =
            task_detail(&store, &agents_store, &events, &parent.task.id);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["conversations"].as_array().unwrap().len(), 1);
        assert_eq!(v["conversations"][0]["run_id"], sess.id);
        let activity = v["activity"].as_array().unwrap();
        assert!(activity.iter().any(|a| a["kind"] == "created"));
        assert!(activity.iter().any(|a| a["kind"] == "subtask"));
        assert!(activity.iter().any(|a| a["kind"] == "message"));

        assert_eq!(task_detail(&store, &agents_store, &events, "").status, 400);
        assert_eq!(
            task_detail(&store, &agents_store, &events, "NOPE-999").status,
            404
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn health_reports_ok_and_identity() {
        let Response { status, body } = health("adi-app", "1.2.3", Instant::now());
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["service"], "adi-app");
        assert_eq!(v["version"], "1.2.3");
    }

    #[test]
    fn reserve_then_ports_lists_the_lease() {
        let m = temp_manager();
        let Response { status, body } = reserve(&m, br#"{"service":"web","key":"http"}"#);
        assert_eq!(status, 200);
        let reserved: Value = serde_json::from_str(&body).unwrap();
        let port = reserved["port"].as_u64().unwrap();

        let Response { status, body } = ports(&m);
        assert_eq!(status, 200);
        let listed: Value = serde_json::from_str(&body).unwrap();
        let leases = listed["leases"].as_array().unwrap();
        assert_eq!(leases.len(), 1);
        assert_eq!(leases[0]["service"], "web");
        assert_eq!(leases[0]["port"].as_u64().unwrap(), port);
    }

    #[test]
    fn reserve_is_idempotent_over_the_api() {
        let m = temp_manager();
        let Response { body: first, .. } = reserve(&m, br#"{"service":"web","key":"http"}"#);
        let Response { body: again, .. } = reserve(&m, br#"{"service":"web","key":"http"}"#);
        let a: Value = serde_json::from_str(&first).unwrap();
        let b: Value = serde_json::from_str(&again).unwrap();
        assert_eq!(a["port"], b["port"]);
    }

    #[test]
    fn release_frees_the_lease() {
        let m = temp_manager();
        let _ = reserve(&m, br#"{"service":"web","key":"http"}"#);
        let Response { status, body } = release(&m, br#"{"service":"web","key":"http"}"#);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["freed"].is_number());

        let Response { body, .. } = ports(&m);
        let listed: Value = serde_json::from_str(&body).unwrap();
        assert!(listed["leases"].as_array().unwrap().is_empty());
    }

    #[test]
    fn bad_body_is_a_400() {
        let m = temp_manager();
        assert_eq!(reserve(&m, b"not json").status, 400);
        assert_eq!(reserve(&m, br#"{"service":"","key":"x"}"#).status, 400);
    }

    #[test]
    fn agents_response_includes_form_schema() {
        let store = temp_agents();
        let Response { status, body } = agents(&store);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();

        let backends = v["form"]["backends"].as_array().unwrap();
        assert!(
            backends
                .iter()
                .any(|b| b["id"] == "pty:claude" && b["executor"] == "pty")
        );
        assert!(
            backends
                .iter()
                .any(|b| b["id"] == "pty:antigravity" && b["executor"] == "pty")
        );
        assert!(
            backends
                .iter()
                .any(|b| b["id"] == "process:antigravity" && b["executor"] == "process")
        );
        assert!(
            backends
                .iter()
                .any(|b| b["id"] == "harness:adi" && b["executor"] == "harness")
        );
        // The retired wasm employee backend is gone from the catalog.
        assert!(!backends.iter().any(|b| b["executor"] == "wasm"));

        let fields = v["form"]["fields"].as_array().unwrap();
        assert!(fields.iter().any(|f| f["name"] == "api_key_env"));
        assert!(fields.iter().any(|f| {
            f["name"] == "permission_mode"
                && f["backend_ids"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|id| id == "pty:claude")
        }));
        for name in [
            "effort",
            "mode",
            "dangerously_skip_permissions",
            "terminal_sandbox",
            "sandbox",
            "approval",
            "thinking",
            "num_ctx",
            "max_tokens",
        ] {
            assert!(
                fields.iter().any(|f| f["name"] == name),
                "missing field {name}"
            );
        }
        for (field, excluded_backend) in [
            ("tools", "pty:codex"),
            ("max_turns", "process:claude"),
            ("fallback_model", "pty:claude"),
            ("skip_git_repo_check", "pty:codex"),
        ] {
            let ids = fields.iter().find(|f| f["name"] == field).unwrap()["backend_ids"]
                .as_array()
                .unwrap();
            assert!(!ids.iter().any(|id| id == excluded_backend));
        }
        // Temperature applies only where a non-default value is safe (the Gemini and Ollama
        // providers) — not the reasoning / current-model providers where it 400s.
        let temperature = fields.iter().find(|f| f["name"] == "temperature").unwrap();
        let providers = temperature["providers"].as_array().unwrap();
        assert!(providers.iter().any(|p| p == "ollama"));
        assert!(!providers.iter().any(|p| p == "anthropic"));
    }

    #[test]
    fn agents_report_runnable_for_pty_and_process_backends() {
        let store = temp_agents();
        let _ = save_agent(&store, br#"{"name":"solver","backend":"pty:claude"}"#, None);
        let _ = save_agent(
            &store,
            br#"{"name":"reviewer","backend":"process:codex"}"#,
            None,
        );
        let _ = save_agent(
            &store,
            br#"{"name":"agy-runner","backend":"process:antigravity"}"#,
            None,
        );
        let _ = save_agent(
            &store,
            br#"{"name":"looper","backend":"harness:adi"}"#,
            None,
        );

        let Response { status, body } = agents(&store);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        let list = v["agents"].as_array().unwrap();
        let looper = list.iter().find(|a| a["name"] == "looper").unwrap();
        let reviewer = list.iter().find(|a| a["name"] == "reviewer").unwrap();
        let solver = list.iter().find(|a| a["name"] == "solver").unwrap();
        let agy_runner = list.iter().find(|a| a["name"] == "agy-runner").unwrap();
        assert_eq!(looper["runnable"], false);
        assert_eq!(reviewer["runnable"], true);
        assert_eq!(solver["runnable"], true);
        assert_eq!(agy_runner["runnable"], true);
        assert_eq!(looper["running"], false);
        assert_eq!(reviewer["running"], false);
    }

    #[test]
    fn run_of_a_missing_agent_is_404() {
        let store = temp_agents();
        let Response { status, .. } = run_agent(&store, br#"{"name":"ghost"}"#, None, None);
        assert_eq!(status, 404);
    }

    /// ADI-MONO-182 P3.2: an unknown or voided `X-Adi-Lease` capability is `403`, never a silent
    /// fall-through — `run_agent_leased` has no server-values default to fall back to the way
    /// `missing = "server"` does, because a capability is either right or a bug/forgery.
    #[test]
    fn run_agent_leased_refuses_an_unknown_capability() {
        let store = temp_agents();
        let _ = save_agent(&store, br#"{"name":"solver","backend":"pty:claude"}"#, None);
        let Response { status, body } =
            run_agent_leased(&store, br#"{"name":"solver"}"#, "not-a-real-capability");
        assert_eq!(status, 403);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["error"].as_str().unwrap().contains("lease"), "{body}");
    }

    /// A capability that *does* resolve carries the launch past the capability check and into the
    /// ordinary launch path — `get_agent`'s own `404` for an agent that doesn't exist is what
    /// proves it got that far, as distinct from `run_agent_leased`'s own `403` for the capability
    /// itself. The body's `launched_by` ("human:someone-else") is sent on purpose and must have no
    /// bearing on anything: §11 says this path ignores it outright.
    #[test]
    fn run_agent_leased_with_a_valid_capability_reaches_the_ordinary_launch_path() {
        let store = temp_agents();
        let _ = save_agent(&store, br#"{"name":"runner","backend":"pty:claude"}"#, None);

        let sessions = SessionStore::new(store.config().module("sessions").dir());
        let parent = sessions
            .create("runner", Backend::from("pty:claude"), "/tmp", "go")
            .expect("open a session");
        sessions
            .set_lease(
                "runner",
                &parent.id,
                &adi_agents::LeaseRef {
                    user: "u-igor".to_string(),
                    names: vec![],
                },
            )
            .expect("set lease");
        let capability = sessions
            .lease_capability("runner", &parent.id)
            .expect("mint")
            .expect("a leased session always gets one");

        let Response { status, .. } = run_agent_leased(
            &store,
            br#"{"name":"ghost","launched_by":"human:someone-else"}"#,
            &capability,
        );
        assert_eq!(
            status, 404,
            "the capability resolved; the agent it named did not exist"
        );
    }

    #[test]
    fn peek_reports_not_running_for_a_sessionless_agent() {
        let store = temp_agents();
        let _ = save_agent(&store, br#"{"name":"solver","backend":"pty:claude"}"#, None);

        let Response { status, body } = peek_agent(&store, br#"{"name":"solver"}"#);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["running"], false);
        assert_eq!(v["output"], "");
        // A pty session has no external attach command; the live view is the control panel.
        assert_eq!(v["attach"], "");

        assert_eq!(peek_agent(&store, br#"{"name":"ghost"}"#).status, 404);
    }

    /// ADI-MONO-101: `/api/agents/run/peek`'s `state` tells "waiting" from "finished" where
    /// `running` alone cannot — a stopped run holding a pending await is not done.
    #[test]
    fn peek_run_carries_waiting_then_finished_as_an_await_resolves() {
        let store = temp_agents();
        let _ = save_agent(
            &store,
            br#"{"name":"solver","backend":"process:claude"}"#,
            None,
        );
        let sessions = SessionStore::new(store.config().module("sessions").dir());
        let conv = sessions
            .create(
                "solver",
                Backend::from("process:claude"),
                "/tmp",
                "watch it",
            )
            .expect("open a session")
            .id;
        let pending = adi_agents::awaits::Awaits::with_config(store.config().clone());
        adi_agents::awaits::register(
            &pending,
            "solver",
            &conv,
            &adi_agents::awaits::Request {
                note: "the build".into(),
                every_seconds: Some(30),
                check: Some("true".into()),
                ..adi_agents::awaits::Request::default()
            },
        )
        .expect("register");

        let body = format!(r#"{{"name":"solver","run_id":"{conv}"}}"#);
        let Response { status, body } = peek_run(&store, body.as_bytes());
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["running"], false);
        assert_eq!(v["state"], "waiting");

        let id = pending.for_conversation("solver", &conv)[0].id.clone();
        assert!(pending.claim(&id));

        let body = format!(r#"{{"name":"solver","run_id":"{conv}"}}"#);
        let Response { status, body } = peek_run(&store, body.as_bytes());
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["state"], "finished");
    }

    #[test]
    fn send_keys_validates_body_and_run_state() {
        let store = temp_agents();
        let _ = save_agent(&store, br#"{"name":"solver","backend":"pty:claude"}"#, None);

        assert_eq!(
            send_agent_keys(&store, br#"{"name":"ghost","key":"Enter"}"#).status,
            404
        );
        assert_eq!(send_agent_keys(&store, br#"{"name":"solver"}"#).status, 400);

        let Response { status, body } =
            send_agent_keys(&store, br#"{"name":"solver","text":"hi"}"#);
        assert_eq!(status, 409);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["error"].as_str().unwrap().contains("isn't running"));
    }

    #[test]
    fn stop_is_idempotent_and_404s_unknown() {
        let store = temp_agents();
        let _ = save_agent(&store, br#"{"name":"solver","backend":"pty:claude"}"#, None);

        let Response { status, body } = stop_agent(&store, br#"{"name":"solver"}"#);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(
            v["agents"]
                .as_array()
                .unwrap()
                .iter()
                .any(|a| a["name"] == "solver")
        );
        assert_eq!(stop_agent(&store, br#"{"name":"ghost"}"#).status, 404);
    }

    /// A headless backend gets one `--print` turn, so launching it with nothing to do would just
    /// have it act on a placeholder. The handler refuses before the store is ever asked — which is
    /// why the test below has to send a message to reach the store's own verdict.
    #[test]
    fn run_of_a_headless_backend_with_no_task_is_400() {
        let store = temp_agents();
        let _ = save_agent(
            &store,
            br#"{"name":"looper","backend":"harness:adi"}"#,
            None,
        );
        let Response { status, body } = run_agent(&store, br#"{"name":"looper"}"#, None, None);
        assert_eq!(status, 400);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(
            v["error"]
                .as_str()
                .unwrap()
                .contains("needs an initial task")
        );
    }

    /// `harness:adi` implements every provider it can name, so the one thing left to refuse is an
    /// agent that has picked none — as a scratch store's has. Unconfigured, not broken, and the
    /// launch is a 400 that says so.
    #[test]
    fn run_of_an_unrunnable_backend_is_400() {
        let store = temp_agents();
        let _ = save_agent(
            &store,
            br#"{"name":"looper","backend":"harness:adi"}"#,
            None,
        );
        let Response { status, body } =
            run_agent(&store, br#"{"name":"looper","message":"go"}"#, None, None);
        assert_eq!(status, 400);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["error"].as_str().unwrap().contains("can't be run yet"));
    }

    /// Seed a conversation with one thing said in it, and answer where its dossier would land.
    fn seed_conversation(store: &Agents, agent: &str) -> (String, std::path::PathBuf) {
        let sessions = SessionStore::new(store.config().module("sessions").dir());
        let record = sessions
            .create(agent, Backend::from("harness:adi"), "/tmp", "fix the test")
            .expect("open a session");
        sessions
            .append_turn(
                agent,
                &record.id,
                adi_agents::Turn {
                    role: "user".to_string(),
                    text: "fix the test".to_string(),
                    at: 1,
                    pending: false,
                    queued: false,
                    mode: adi_agents::store::QueueMode::Regular,
                    images: Vec::new(),
                    steps: Vec::new(),
                    metrics: None,
                    markers: Vec::new(),
                    reactions: Vec::new(),
                },
            )
            .expect("record a turn");
        let path = sessions
            .agent_dir(agent)
            .join(format!("{}.review.md", record.id));
        (record.id, path)
    }

    /// The review goes to the environment's root agent, and a store without one cannot do it. The
    /// refusal names the gap rather than 404-ing on a name the caller never sent.
    #[test]
    fn a_review_with_no_root_agent_says_which_agent_is_missing() {
        let store = temp_agents();
        let _ = save_agent(
            &store,
            br#"{"name":"solver","backend":"harness:adi"}"#,
            None,
        );
        let (run_id, dossier) = seed_conversation(&store, "solver");

        let body = format!(r#"{{"name":"solver","run_id":"{run_id}"}}"#);
        let Response { status, body } = review_run(&store, body.as_bytes());
        assert_eq!(status, 404);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["error"].as_str().unwrap().contains("adi-agent"), "{body}");
        assert!(
            !dossier.exists(),
            "nothing is written when there is nobody to read it"
        );
    }

    /// A conversation that has said nothing has no workflow in it. Refused before a run is spent on
    /// reviewing an empty transcript.
    #[test]
    fn a_review_of_a_silent_conversation_is_refused() {
        let store = temp_agents();
        let _ = save_agent(
            &store,
            br#"{"name":"solver","backend":"harness:adi"}"#,
            None,
        );
        let _ = save_agent(
            &store,
            br#"{"name":"adi-agent","backend":"harness:adi"}"#,
            None,
        );
        let sessions = SessionStore::new(store.config().module("sessions").dir());
        let record = sessions
            .create("solver", Backend::from("harness:adi"), "/tmp", "hello")
            .expect("open a session");

        let body = format!(r#"{{"name":"solver","run_id":"{}"}}"#, record.id);
        let Response { status, body } = review_run(&store, body.as_bytes());
        assert_eq!(status, 400);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(
            v["error"].as_str().unwrap().contains("nothing to review"),
            "{body}"
        );
    }

    /// The dossier is written before the reviewer is launched, so a launch the store refuses — here
    /// because `harness:adi` has no provider configured in a scratch store — still leaves the
    /// evidence on disk. Throwing the analysis away with the run that would have read it would make
    /// a full concurrency limit lose work that was already done.
    #[test]
    fn a_refused_launch_still_leaves_the_dossier_on_disk() {
        let store = temp_agents();
        let _ = save_agent(
            &store,
            br#"{"name":"solver","backend":"harness:adi"}"#,
            None,
        );
        let _ = save_agent(
            &store,
            br#"{"name":"adi-agent","backend":"harness:adi"}"#,
            None,
        );
        let (run_id, dossier) = seed_conversation(&store, "solver");

        let body =
            format!(r#"{{"name":"solver","run_id":"{run_id}","focus":"Check permission blocks"}}"#);
        let Response { status, .. } = review_run(&store, body.as_bytes());
        assert_eq!(status, 400, "the scratch store's harness has no provider");
        let text = std::fs::read_to_string(&dossier).expect("the dossier survives the refusal");
        assert!(text.contains("fix the test"), "{text}");
        assert!(text.contains("## 1. The agent as configured"), "{text}");
    }

    /// The run cap over the wire: stated with the agents, settable, and a launch past it is a 429 —
    /// unless the caller says `force`, which lands on the backend's own verdict instead (a 400 here,
    /// since `harness:adi` has no provider configured in a scratch store).
    #[test]
    fn the_run_limit_is_stated_settable_and_refuses_a_launch_past_it() {
        let store = temp_agents();
        let _ = save_agent(
            &store,
            br#"{"name":"looper","backend":"harness:adi"}"#,
            None,
        );

        let Response { status, body } = agents(&store);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["max_concurrent_runs"], 3, "the default cap is stated");
        assert_eq!(v["running_runs"], 0);

        let Response { status, body } = set_run_limit(&store, br#"{"max_concurrent_runs":1}"#);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["max_concurrent_runs"], 1);

        // One live run — anybody's, under any backend — fills a cap of one.
        seed_live_run(&store, "process:claude", "other");

        let Response { status, body } =
            run_agent(&store, br#"{"name":"looper","message":"go"}"#, None, None);
        assert_eq!(status, 429, "a launch past the cap is refused");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(
            v["error"].as_str().unwrap().contains("limit is 1"),
            "the refusal says what the limit is: {body}"
        );

        let Response { status, .. } = run_agent(
            &store,
            br#"{"name":"looper","message":"go","force":true}"#,
            None,
            None,
        );
        assert_eq!(
            status, 400,
            "force gets past the cap, to the backend's verdict"
        );
    }

    /// A project's own cap: set through the same endpoint, reported per project, and enforced on
    /// that project's agents only — while the global cap still has room.
    #[test]
    fn a_project_run_limit_is_set_reported_and_enforced() {
        let store = temp_agents();
        let _ = save_agent(
            &store,
            br#"{"name":"solver","backend":"harness:adi","project":"bugbounty"}"#,
            None,
        );
        let _ = save_agent(&store, br#"{"name":"loose","backend":"harness:adi"}"#, None);

        let Response { status, body } = set_run_limit(
            &store,
            br#"{"max_concurrent_runs":1,"project":"bugbounty"}"#,
        );
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["max_concurrent_runs"], 3, "the global cap is untouched");
        let row = &v["project_run_limits"].as_array().unwrap()[0];
        assert_eq!(row["project"], "bugbounty");
        assert_eq!(row["max_concurrent_runs"], 1);
        assert_eq!(row["running_runs"], 0);

        // One live run of the project fills its cap, while the machine as a whole is still idle.
        seed_live_run(&store, "harness:adi", "solver");

        let Response { status, body } =
            run_agent(&store, br#"{"name":"solver","message":"go"}"#, None, None);
        assert_eq!(status, 429);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(
            v["error"].as_str().unwrap().contains("bugbounty"),
            "the refusal names the project whose cap is full: {body}"
        );

        // The unfiled agent is untouched by it, and the state says which rows are at their cap.
        let Response { status, .. } =
            run_agent(&store, br#"{"name":"loose","message":"go"}"#, None, None);
        assert_eq!(status, 400, "no cap applies, so the backend answers");
        let Response { body, .. } = agents(&store);
        let v: Value = serde_json::from_str(&body).unwrap();
        let flags: Vec<(&str, bool)> = v["agents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| {
                (
                    a["name"].as_str().unwrap(),
                    a["at_run_limit"].as_bool().unwrap(),
                )
            })
            .collect();
        assert_eq!(flags, [("loose", false), ("solver", true)]);

        // Clearing it (a 0) leaves the project bound only by the global cap.
        let Response { body, .. } = set_run_limit(
            &store,
            br#"{"max_concurrent_runs":0,"project":"bugbounty"}"#,
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            v["project_run_limits"].as_array().unwrap()[0]["max_concurrent_runs"],
            0,
            "the row stays while runs are live, now with no cap of its own"
        );
        let Response { status, .. } =
            run_agent(&store, br#"{"name":"solver","message":"go"}"#, None, None);
        assert_eq!(status, 400);
    }

    #[test]
    fn save_agent_round_trips_backend_settings() {
        let store = temp_agents();
        let Response { status, body } = save_agent(
            &store,
            br#"{
                "name":"api-solver",
                "backend":"api:openai",
                "arguments":{
                    "system_prompt":"Solve carefully",
                    "tools":"tasks,projects",
                    "model":"gpt-5-codex",
                    "permission_mode":"plan",
                    "temperature":0.2,
                    "max_turns":12,
                    "resume":true,
                    "api_key_env":"OPENAI_API_KEY",
                    "base_url":"http://localhost:11434",
                    "bad key":"drop",
                    "empty":"",
                    "cloud_manifest":{
                        "region":"eu-west-1",
                        "replicas":2,
                        "capabilities":["files", "tasks"]
                    }
                }
            }"#,
            None,
        );
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        let agent = &v["agents"].as_array().unwrap()[0];
        assert_eq!(agent["arguments"]["system_prompt"], "Solve carefully");
        assert_eq!(agent["arguments"]["tools"], "tasks,projects");
        assert_eq!(agent["arguments"]["model"], "gpt-5-codex");
        assert_eq!(agent["arguments"]["permission_mode"], "plan");
        assert_eq!(agent["arguments"]["temperature"], 0.2);
        assert_eq!(agent["arguments"]["max_turns"], 12);
        assert_eq!(agent["arguments"]["resume"], true);
        assert_eq!(agent["arguments"]["cloud_manifest"]["replicas"], 2);
        assert_eq!(
            agent["arguments"]["cloud_manifest"]["capabilities"][1],
            "tasks"
        );
        assert_eq!(agent["arguments"]["api_key_env"], "OPENAI_API_KEY");
        assert_eq!(agent["arguments"]["base_url"], "http://localhost:11434");
        assert_eq!(agent["arguments"]["bad key"], "drop");
        assert_eq!(agent["arguments"]["empty"], "");
        for flattened in [
            "system_prompt",
            "tools",
            "model",
            "permission_mode",
            "temperature",
            "max_turns",
            "extra",
        ] {
            assert!(
                agent.get(flattened).is_none(),
                "flattened field {flattened}"
            );
        }
    }

    /// The pre-run commands an agent always opens with, over the wire: stated on save, reported in
    /// the listing, and — as for every other field only the full editor offers — left alone by a
    /// save that never mentions them.
    #[test]
    fn an_agents_prelude_round_trips_and_is_omit_to_keep() {
        let store = temp_agents();
        let Response { status, body } = save_agent(
            &store,
            br#"{
                "name":"target-agent",
                "backend":"harness:claude-sdk",
                "prelude":["bb-brief","  ","adi-mono tasks list --project bugbounty"]
            }"#,
            None,
        );
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            v["agents"][0]["prelude"],
            serde_json::json!(["bb-brief", "adi-mono tasks list --project bugbounty"]),
            "stated commands are kept in order, blank ones dropped"
        );

        // A save from a form that never showed the box must not empty it — the same rule `path`
        // and `bin_tools` follow, and the one that decides whether an agent still orients itself.
        let Response { body, .. } = save_agent(
            &store,
            br#"{"name":"target-agent","backend":"harness:claude-sdk"}"#,
            None,
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["agents"][0]["prelude"][0], "bb-brief");

        // …and an explicit empty list is how they are actually cleared.
        let Response { body, .. } = save_agent(
            &store,
            br#"{"name":"target-agent","backend":"harness:claude-sdk","prelude":[]}"#,
            None,
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(
            v["agents"][0]["prelude"]
                .as_array()
                .is_none_or(Vec::is_empty)
        );
    }

    /// The launch request's own pre-run list, which is a different thing from the agent's standing
    /// one: this run's commands, named by whoever launched it. Absent is empty, never an error.
    #[test]
    fn a_launch_request_carries_this_runs_own_pre_run_commands() {
        let asked: crate::types::RunAgent = serde_json::from_str(
            r#"{"name":"solver","message":"work it","pre_run":["adi-mono tasks show BUGBOUNTY-465"]}"#,
        )
        .expect("parse");
        assert_eq!(asked.pre_run, ["adi-mono tasks show BUGBOUNTY-465"]);

        let plain: crate::types::RunAgent =
            serde_json::from_str(r#"{"name":"solver","message":"work it"}"#).expect("parse");
        assert!(plain.pre_run.is_empty());
    }

    #[test]
    fn save_agent_rejects_unknown_arguments_for_built_in_backends() {
        let store = temp_agents();
        let Response { status, body } = save_agent(
            &store,
            br#"{
                "name":"typo",
                "backend":"process:codex",
                "arguments":{"max_truns":12}
            }"#,
            None,
        );
        assert_eq!(status, 400);
        assert!(body.contains("max_truns"), "{body}");
    }

    // ---- triggers ----------------------------------------------------------------------

    fn temp_triggers() -> Triggers {
        let root = std::env::temp_dir().join(format!(
            "adi-webapp-api-triggers-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Triggers::with_config(adi_config::Config::with_root(root))
    }

    /// Saving is what steers the background supervisor, so the handlers take one. These tests
    /// exercise the store side only, so they hand over a supervisor that runs nothing.
    fn inert_supervisor(store: &Triggers) -> std::sync::Arc<adi_triggers::Supervisor> {
        adi_triggers::Supervisor::inert(store.clone())
    }

    #[test]
    fn triggers_response_includes_the_kind_options() {
        let store = temp_triggers();
        let Response { status, body } = triggers(&store);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["triggers"].as_array().unwrap().is_empty());
        let kinds: Vec<&str> = v["kinds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|k| k["id"].as_str().unwrap())
            .collect();
        assert_eq!(kinds, ["webhook", "background", "event"]);
    }

    #[test]
    fn save_trigger_persists_event_kind_and_patterns() {
        let store = temp_triggers();
        let Response { status, body } = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{
                "name":"on-task",
                "kind":"event",
                "code":"echo $ADI_EVENT",
                "events":[" adi.tasks.* ", "", "adi.agents.**"]
            }"#,
        );
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        let t = &v["triggers"].as_array().unwrap()[0];
        assert_eq!(t["kind"], "event");
        // Blank patterns are dropped; the rest are trimmed and preserved in order.
        let events: Vec<&str> = t["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e.as_str().unwrap())
            .collect();
        assert_eq!(events, ["adi.tasks.*", "adi.agents.**"]);
    }

    fn temp_events() -> adi_events::Events {
        let root = std::env::temp_dir().join(format!(
            "adi-webapp-api-events-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        adi_events::Events::with_config(adi_config::Config::with_root(root))
    }

    #[test]
    fn emit_event_publishes_onto_the_bus() {
        let bus = temp_events();
        let Response { status, body } = emit_event(
            &bus,
            br#"{ "name":"adi.tasks.created", "payload":"{\"id\":\"t1\"}" }"#,
        );
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["event"], "adi.tasks.created");

        let caught_up = bus.catch_up("test", 10).unwrap();
        assert_eq!(caught_up.len(), 1);
        assert_eq!(caught_up[0].record.name, "adi.tasks.created");
        assert_eq!(caught_up[0].record.payload, r#"{"id":"t1"}"#);

        // An empty name is a 400, not a logged empty event.
        let Response { status, .. } = emit_event(&bus, br#"{ "name":"  " }"#);
        assert_eq!(status, 400);
    }

    #[test]
    fn save_trigger_round_trips_and_cleans_extras() {
        let store = temp_triggers();
        let Response { status, body } = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{
                "name":"deploy-hook",
                "kind":"webhook",
                "code":"echo deployed",
                "description":" redeploy on push ",
                "project":" demo ",
                "extra":{ "secret":" s3cr3t ", "bad key":"drop", "empty":"" }
            }"#,
        );
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        let t = &v["triggers"].as_array().unwrap()[0];
        assert_eq!(t["name"], "deploy-hook");
        assert_eq!(t["kind"], "webhook");
        assert_eq!(t["enabled"], true);
        assert_eq!(t["project"], "demo");
        assert_eq!(t["description"], "redeploy on push");
        // ADI-MONO-242: the inline secret is trimmed and stored, same as any other `extra`, but
        // never reaches the wire DTO — only its status does.
        assert!(t["extra"].get("secret").is_none());
        assert_eq!(t["hook_secret_status"], "inline");
        assert_eq!(
            store
                .get("deploy-hook")
                .unwrap()
                .unwrap()
                .manifest
                .extra
                .get("secret")
                .map(String::as_str),
            Some("s3cr3t")
        );
        assert!(t["extra"]["bad key"].is_null());
        assert!(t["extra"]["empty"].is_null());
        assert!(t["last_fired_at"].is_null());

        assert_eq!(
            save_trigger(
                &store,
                &inert_supervisor(&store),
                br#"{"name":"x","kind":""}"#
            )
            .status,
            400
        );
        assert_eq!(
            save_trigger(&store, &inert_supervisor(&store), b"not json").status,
            400
        );
    }

    #[test]
    fn fire_validates_the_target() {
        let store = temp_triggers();
        assert_eq!(fire_trigger(&store, br#"{"name":"ghost"}"#).status, 404);
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"idle","kind":"background"}"#,
        );
        assert_eq!(fire_trigger(&store, br#"{"name":"idle"}"#).status, 400);
    }

    #[test]
    fn log_of_a_never_fired_trigger_is_empty_not_an_error() {
        let store = temp_triggers();
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"idle","kind":"background","code":"true"}"#,
        );
        let Response { status, body } = trigger_log(&store, br#"{"name":"idle"}"#);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["fired"], false);
        assert_eq!(v["output"], "");
        assert_eq!(trigger_log(&store, br#"{"name":"ghost"}"#).status, 404);
    }

    #[test]
    fn hook_gates_on_kind_enabled_and_secret() {
        let store = temp_triggers();
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"background-only","kind":"background","code":"true"}"#,
        );
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"paused","kind":"webhook","code":"true","enabled":false}"#,
        );
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"locked","kind":"webhook","code":"true","extra":{"secret":"s3"}}"#,
        );

        // Unknown, unsafe, and background names all answer the same 404.
        assert_eq!(
            hook_trigger(&store, "ghost", "", &no_headers(), b"").status,
            404
        );
        assert_eq!(
            hook_trigger(&store, "../etc", "", &no_headers(), b"").status,
            404
        );
        assert_eq!(
            hook_trigger(&store, "background-only", "", &no_headers(), b"").status,
            404
        );
        assert_eq!(
            hook_trigger(&store, "paused", "", &no_headers(), b"").status,
            403
        );
        assert_eq!(
            hook_trigger(&store, "locked", "", &no_headers(), b"").status,
            403
        );
        assert_eq!(
            hook_trigger(&store, "locked", "secret=wrong", &no_headers(), b"").status,
            403
        );
        let Response { status, body } = hook_trigger(
            &store,
            "locked",
            "x=1&secret=s3",
            &no_headers(),
            b"{\"ref\":\"main\"}",
        );
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["trigger"], "locked");
    }

    /// ADI-MONO-242: a webhook's hook secret can name an `adi-secrets` secret by reference
    /// (`extra.secret_ref`) instead of carrying the value inline. Resolved fresh on every
    /// request, project-scoped first then global — the same precedence `run_env` uses.
    #[test]
    fn hook_gates_on_a_secret_ref_resolved_from_adi_secrets() {
        let store = temp_triggers();
        adi_secrets::Secrets::with_config(store.config().clone())
            .set(None, "MY_HOOK_SECRET", "s3", None)
            .expect("set secret");
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"refd","kind":"webhook","code":"true","extra":{"secret_ref":"MY_HOOK_SECRET"}}"#,
        );

        assert_eq!(
            hook_trigger(&store, "refd", "secret=wrong", &no_headers(), b"").status,
            403
        );
        let Response { status, .. } =
            hook_trigger(&store, "refd", "secret=s3", &no_headers(), b"{}");
        assert_eq!(status, 200);
    }

    /// A reference naming a secret this node doesn't have must refuse every request — never
    /// fall open just because the name didn't resolve.
    #[test]
    fn hook_with_a_ref_to_a_missing_secret_refuses_every_request() {
        let store = temp_triggers();
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"dangling","kind":"webhook","code":"true","extra":{"secret_ref":"NO_SUCH_SECRET"}}"#,
        );
        assert_eq!(
            hook_trigger(&store, "dangling", "", &no_headers(), b"").status,
            403
        );
        assert_eq!(
            hook_trigger(&store, "dangling", "secret=anything", &no_headers(), b"").status,
            403
        );
    }

    /// The hook secret may also ride as a header — less likely than a query string to end up in
    /// a proxy or access log — and the query form keeps working.
    #[test]
    fn hook_secret_accepts_the_header_form_as_well_as_the_query() {
        let store = temp_triggers();
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"headered","kind":"webhook","code":"true","extra":{"secret":"s3"}}"#,
        );
        let mut headers = HashMap::new();
        headers.insert("x-adi-hook-secret".to_string(), "s3".to_string());
        assert_eq!(
            hook_trigger(&store, "headered", "", &headers, b"{}").status,
            200
        );
        headers.insert("x-adi-hook-secret".to_string(), "wrong".to_string());
        assert_eq!(
            hook_trigger(&store, "headered", "", &headers, b"{}").status,
            403
        );
    }

    /// The wire DTO never carries the inline secret's value — not even redacted to a
    /// placeholder, since a placeholder would round-trip back as the literal secret on the
    /// panel's next unrelated save. `hook_secret_status` says what's configured instead.
    #[test]
    fn trigger_dto_never_carries_the_inline_secret_value() {
        let store = temp_triggers();
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"inliner","kind":"webhook","code":"true","extra":{"secret":"s3cr3t"}}"#,
        );
        let Response { body, .. } = triggers(&store);
        assert!(
            !body.contains("s3cr3t"),
            "the inline value must never reach the wire: {body}"
        );
        let v: Value = serde_json::from_str(&body).unwrap();
        let t = &v["triggers"][0];
        assert_eq!(t["hook_secret_status"], "inline");
        assert!(t["extra"].get("secret").is_none());
    }

    /// A reference, unlike the inline value, is just a name — not sensitive — so it round-trips
    /// through the wire DTO as-is, and the status reports it distinctly from an inline value.
    #[test]
    fn trigger_dto_reports_a_ref_s_name_and_status() {
        let store = temp_triggers();
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"refd","kind":"webhook","code":"true","extra":{"secret_ref":"MY_HOOK_SECRET"}}"#,
        );
        let Response { body, .. } = triggers(&store);
        let v: Value = serde_json::from_str(&body).unwrap();
        let t = &v["triggers"][0];
        assert_eq!(t["extra"]["secret_ref"], "MY_HOOK_SECRET");
        // Not yet set in adi-secrets, so this is "names a secret that isn't there" — not "ref".
        assert_eq!(t["hook_secret_status"], "ref_missing");
    }

    /// A save that never touched the secret section (no `secret`/`secret_ref` in `extra`, no
    /// `clear_hook_secret`) must keep whatever the trigger already had — the panel's own save
    /// path, since it was never given the real inline value to send back.
    #[test]
    fn resaving_without_touching_the_secret_keeps_the_previous_inline_value() {
        let store = temp_triggers();
        let supervisor = inert_supervisor(&store);
        let _ = save_trigger(
            &store,
            &supervisor,
            br#"{"name":"untouched","kind":"webhook","code":"true","extra":{"secret":"s3"}}"#,
        );
        // Resave with a different description, no `extra` at all — exactly what the panel's
        // form submits when the Hook secret field was never touched.
        let _ = save_trigger(
            &store,
            &supervisor,
            br#"{"name":"untouched","kind":"webhook","code":"true","description":"renamed"}"#,
        );
        assert_eq!(
            hook_trigger(&store, "untouched", "secret=wrong", &no_headers(), b"").status,
            403
        );
        assert_eq!(
            hook_trigger(&store, "untouched", "secret=s3", &no_headers(), b"{}").status,
            200
        );
    }

    /// `clear_hook_secret` is the one explicit way to remove it — opening the hook up.
    #[test]
    fn clear_hook_secret_removes_it_and_opens_the_hook() {
        let store = temp_triggers();
        let supervisor = inert_supervisor(&store);
        let _ = save_trigger(
            &store,
            &supervisor,
            br#"{"name":"cleared","kind":"webhook","code":"true","extra":{"secret":"s3"}}"#,
        );
        let _ = save_trigger(
            &store,
            &supervisor,
            br#"{"name":"cleared","kind":"webhook","code":"true","clear_hook_secret":true}"#,
        );
        assert_eq!(
            hook_trigger(&store, "cleared", "", &no_headers(), b"{}").status,
            200
        );
    }

    /// Explicitly setting a reference retires a stale inline value from the same save — the
    /// trigger ends up gated on the new secret only, with the plaintext gone from the manifest.
    #[test]
    fn setting_a_ref_retires_a_previous_inline_value() {
        let store = temp_triggers();
        let supervisor = inert_supervisor(&store);
        adi_secrets::Secrets::with_config(store.config().clone())
            .set(None, "NEW_HOOK_SECRET", "new", None)
            .expect("set secret");
        let _ = save_trigger(
            &store,
            &supervisor,
            br#"{"name":"switching","kind":"webhook","code":"true","extra":{"secret":"old"}}"#,
        );
        let _ = save_trigger(
            &store,
            &supervisor,
            br#"{"name":"switching","kind":"webhook","code":"true","extra":{"secret_ref":"NEW_HOOK_SECRET"}}"#,
        );
        assert_eq!(
            hook_trigger(&store, "switching", "secret=old", &no_headers(), b"").status,
            403,
            "the retired inline value must no longer gate anything"
        );
        assert_eq!(
            hook_trigger(&store, "switching", "secret=new", &no_headers(), b"{}").status,
            200
        );
        let trigger = store.get("switching").unwrap().unwrap();
        assert!(!trigger.manifest.extra.contains_key("secret"));
    }

    /// A hook's request headers reach its code block via `ADI_HEADERS_FILE`, so a trigger can
    /// verify a provider's HMAC signature header — the whole point of ADI-MONO-221.
    #[test]
    fn hook_headers_reach_the_code_block() {
        let store = temp_triggers();
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"signed","kind":"webhook","code":"cat \"$ADI_HEADERS_FILE\""}"#,
        );
        let mut headers = HashMap::new();
        headers.insert(
            "x-hub-signature-256".to_string(),
            "sha256=deadbeef".to_string(),
        );
        let Response { status, .. } = hook_trigger(&store, "signed", "", &headers, b"{}");
        assert_eq!(status, 200);
        assert!(wait_until(|| store
            .read_log("signed")
            .is_some_and(|s| !s.is_empty())));
        let text = store.read_log("signed").unwrap();
        let got: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(got["x-hub-signature-256"], "sha256=deadbeef");
    }

    /// A webhook with a `trigger_on` allowlist only fires for a request body naming an allowed
    /// project; a body naming another project (or none) is refused with a 403.
    #[test]
    fn hook_gates_on_trigger_on_project() {
        let store = temp_triggers();
        let _ = save_trigger(
            &store,
            &inert_supervisor(&store),
            br#"{"name":"scoped","kind":"webhook","code":"true","trigger_on":["alpha"]}"#,
        );

        // No project, and the wrong project, are both refused.
        assert_eq!(
            hook_trigger(&store, "scoped", "", &no_headers(), b"{}").status,
            403
        );
        assert_eq!(
            hook_trigger(
                &store,
                "scoped",
                "",
                &no_headers(),
                br#"{"project":"beta"}"#
            )
            .status,
            403
        );
        // The allowed project fires it.
        let Response { status, body } = hook_trigger(
            &store,
            "scoped",
            "",
            &no_headers(),
            br#"{"project":"alpha"}"#,
        );
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["trigger"], "scoped");
    }

    // ---- files -----------------------------------------------------------------------

    /// A projects store rooted in an isolated temp dir, with a registered `demo` project whose
    /// `.adi/hive.yaml` exists (mirroring the real on-disk layout).
    fn temp_projects() -> Projects {
        let root = std::env::temp_dir().join(format!(
            "adi-webapp-api-files-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        let store = Projects::with_config(adi_config::Config::with_root(&root));
        store
            .create_with_id("demo", Some("Demo".into()), None, None)
            .unwrap();
        let hive = store.hive_path("demo").unwrap();
        std::fs::create_dir_all(hive.parent().unwrap()).unwrap();
        std::fs::write(&hive, b"version: \"1\"\n").unwrap();
        store
    }

    #[test]
    fn list_files_shows_the_project_tree() {
        let store = temp_projects();
        let Response { status, body } = list_files(&store, br#"{"id":"demo","path":""}"#);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["path"], "");
        assert!(v["parent"].is_null());
        let names: Vec<&str> = v["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&".adi"));
        assert!(names.contains(&"config.toml"));

        let Response { body, .. } = list_files(&store, br#"{"id":"demo","path":".adi"}"#);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["path"], ".adi");
        assert_eq!(v["parent"], "");
    }

    #[test]
    fn read_then_write_round_trips_the_hive_file() {
        let store = temp_projects();
        let Response { status, body } =
            read_file(&store, br#"{"id":"demo","path":".adi/hive.yaml"}"#);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["content"], "version: \"1\"\n");

        let Response { status, body } = write_file(
            &store,
            br#"{"id":"demo","path":".adi/hive.yaml","content":"version: \"2\"\n"}"#,
        );
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["content"], "version: \"2\"\n");

        let Response { body, .. } = read_file(&store, br#"{"id":"demo","path":".adi/hive.yaml"}"#);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["content"], "version: \"2\"\n");
    }

    #[test]
    fn escaping_paths_are_refused_with_400() {
        let store = temp_projects();
        assert_eq!(
            list_files(&store, br#"{"id":"demo","path":".."}"#).status,
            400
        );
        assert_eq!(
            read_file(&store, br#"{"id":"demo","path":"../../secret"}"#).status,
            400
        );
        assert_eq!(
            write_file(&store, br#"{"id":"demo","path":"../evil","content":"x"}"#).status,
            400
        );
    }

    #[test]
    fn unregistered_project_is_a_404() {
        let store = temp_projects();
        assert_eq!(
            list_files(&store, br#"{"id":"ghost","path":""}"#).status,
            404
        );
        assert_eq!(
            list_files(&store, br#"{"id":"../x","path":""}"#).status,
            400
        );
    }

    #[test]
    fn reading_a_missing_file_is_a_404() {
        let store = temp_projects();
        assert_eq!(
            read_file(&store, br#"{"id":"demo","path":"nope.txt"}"#).status,
            404
        );
    }

    // ---- workspaces & project hooks ----------------------------------------------------

    /// Poll until `cond` holds (hook runs are detached), up to ~5s.
    fn wait_until(cond: impl Fn() -> bool) -> bool {
        for _ in 0..250 {
            if cond() {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        false
    }

    #[test]
    fn workspaces_state_starts_empty_with_init_next() {
        let store = temp_projects();
        let Response { status, body } = workspaces_state(&store, br#"{"id":"demo"}"#);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["id"], "demo");
        assert_eq!(v["workspaces"].as_array().unwrap().len(), 0);
        assert_eq!(v["hooks"].as_array().unwrap().len(), 0);
        assert_eq!(v["next_hook"], "init");
        assert_eq!(v["has_init_hook"], false);

        assert_eq!(workspaces_state(&store, br#"{"id":"ghost"}"#).status, 404);
        assert_eq!(workspaces_state(&store, br#"{"id":""}"#).status, 400);
    }

    #[test]
    fn create_project_hook_materializes_a_template_once() {
        let store = temp_projects();
        let Response { status, body } =
            create_project_hook(&store, br#"{"id":"demo","name":"init","template":"init"}"#);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["has_init_hook"], true);
        assert_eq!(v["hooks"][0]["name"], "init");
        assert_eq!(v["hooks"][0]["status"], "never");
        let file = store.project_dir("demo").unwrap().join(".adi/hooks/init");
        assert!(file.is_file());

        assert_eq!(
            create_project_hook(&store, br#"{"id":"demo","name":"init"}"#).status,
            409
        );
        assert_eq!(
            create_project_hook(&store, br#"{"id":"demo","name":"x","template":"nope"}"#).status,
            400
        );
    }

    #[test]
    fn create_workspace_without_an_init_hook_is_a_409() {
        let store = temp_projects();
        let Response { status, body } = create_workspace(&store, br#"{"id":"demo","name":"main"}"#);
        assert_eq!(status, 409, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(
            v["error"].as_str().unwrap().contains("init"),
            "message should point at the missing init hook: {body}"
        );
    }

    #[test]
    fn create_workspace_runs_the_init_hook_to_ready() {
        let store = temp_projects();
        let dir = store.project_dir("demo").unwrap();
        std::fs::create_dir_all(dir.join(".adi/hooks")).unwrap();
        std::fs::write(
            dir.join(".adi/hooks/init"),
            "mkdir \"$ADI_WORKSPACE_DIR\"\n",
        )
        .unwrap();

        let Response { status, body } = create_workspace(&store, br#"{"id":"demo","name":"main"}"#);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["message"].as_str().unwrap().contains("init"));
        let ws = &v["state"]["workspaces"][0];
        assert_eq!(ws["name"], "main");
        assert_eq!(ws["kind"], "init");
        assert_eq!(ws["primary"], true);
        assert!(ws["pid"].as_u64().is_some());

        assert!(wait_until(|| dir.join("workspaces/main").is_dir()));
        assert!(wait_until(|| {
            let Response { body, .. } = workspaces_state(&store, br#"{"id":"demo"}"#);
            let v: Value = serde_json::from_str(&body).unwrap();
            v["workspaces"][0]["status"] == "ready" && v["next_hook"] == "workspace"
        }));
        assert_eq!(
            create_workspace(&store, br#"{"id":"demo","name":"main"}"#).status,
            409
        );
    }

    #[test]
    fn local_workspace_links_and_remove_leaves_files() {
        let store = temp_projects();
        let dir = store.project_dir("demo").unwrap();
        let linked = dir.join("elsewhere");
        std::fs::create_dir_all(&linked).unwrap();

        let body = format!(
            r#"{{"id":"demo","name":"home","path":{:?},"local":true}}"#,
            linked.to_str().unwrap()
        );
        let Response { status, body: resp } = create_workspace(&store, body.as_bytes());
        assert_eq!(status, 200, "{resp}");
        let v: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(v["state"]["workspaces"][0]["status"], "local");
        assert_eq!(v["state"]["next_hook"], "init");

        let Response { status, body: resp } =
            remove_workspace(&store, br#"{"id":"demo","name":"home"}"#);
        assert_eq!(status, 200, "{resp}");
        let v: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(v["workspaces"].as_array().unwrap().len(), 0);
        assert!(linked.is_dir(), "remove must never delete files");

        assert_eq!(
            remove_workspace(&store, br#"{"id":"demo","name":"home"}"#).status,
            404
        );
    }

    #[test]
    fn workspace_terminal_endpoints_gate_on_the_registry() {
        let store = temp_projects();
        assert_eq!(
            peek_workspace_terminal(&store, br#"{"id":"demo","name":"main"}"#).status,
            404
        );
        assert_eq!(
            open_workspace_terminal(&store, br#"{"id":"demo","name":"main"}"#).status,
            404
        );
        assert_eq!(
            kill_workspace_terminal(&store, br#"{"id":"ghost","name":"main"}"#).status,
            404
        );

        // A registered workspace whose directory is gone can't host a terminal (400 from
        // the NotADir guard), but peek still answers a not-running snapshot.
        let dir = store.project_dir("demo").unwrap();
        let linked = dir.join("linked");
        std::fs::create_dir_all(&linked).unwrap();
        let body = format!(
            r#"{{"id":"demo","name":"gone","path":{:?},"local":true}}"#,
            linked.to_str().unwrap()
        );
        assert_eq!(create_workspace(&store, body.as_bytes()).status, 200);
        std::fs::remove_dir_all(&linked).unwrap();
        assert_eq!(
            open_workspace_terminal(&store, br#"{"id":"demo","name":"gone"}"#).status,
            400
        );
        let Response { status, body } =
            peek_workspace_terminal(&store, br#"{"id":"demo","name":"gone"}"#);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["running"], false);
        // A pty session has no external attach command — the terminal is viewed in the panel.
        assert_eq!(v["attach"], "", "{body}");
    }

    #[test]
    fn manual_hook_run_and_log_round_trip() {
        let store = temp_projects();
        let dir = store.project_dir("demo").unwrap();
        std::fs::create_dir_all(dir.join(".adi/hooks")).unwrap();
        std::fs::write(
            dir.join(".adi/hooks/greet"),
            "printf 'hi from %s\\n' \"$ADI_PROJECT_NAME\"\n",
        )
        .unwrap();

        let Response { status, body } =
            run_project_hook(&store, br#"{"id":"demo","name":"greet"}"#);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert!(v["message"].as_str().unwrap().contains("pid"));

        assert!(wait_until(|| {
            let Response { body, .. } =
                project_hook_log(&store, br#"{"id":"demo","name":"greet"}"#);
            let v: Value = serde_json::from_str(&body).unwrap();
            v["status"] == "ok"
        }));
        let Response { status, body } =
            project_hook_log(&store, br#"{"id":"demo","name":"greet"}"#);
        assert_eq!(status, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["ran"], true);
        assert_eq!(v["exit_code"], 0);
        assert!(v["output"].as_str().unwrap().contains("hi from Demo"));

        assert_eq!(
            run_project_hook(&store, br#"{"id":"demo","name":"ghost"}"#).status,
            404
        );
        // Lifecycle hooks are refused with a pointer at the workspace-create path — a bare
        // run would see an empty $ADI_WORKSPACE_DIR and fail confusingly inside git.
        let Response { status, body } = run_project_hook(&store, br#"{"id":"demo","name":"init"}"#);
        assert_eq!(status, 409, "{body}");
        assert!(body.contains("Add workspace"), "{body}");
        assert_eq!(
            project_hook_log(&store, br#"{"id":"demo","name":"ghost"}"#).status,
            404
        );
    }

    /// The upload's whole contract in one pass: what comes back names the bytes, the bytes come back
    /// by that name with their own type, a file that is not an image is taken too (it reaches the
    /// agent as a path, not as pixels), and the one refusal a person can actually hit — a body over
    /// the cap its kind carries — is answered here rather than by a model provider three steps later.
    #[test]
    fn an_uploaded_image_comes_back_by_its_id() {
        let store = temp_agents();
        let png = b"\x89PNG\r\n\x1a\n and some pixels";

        let Response { status, body } = store_attachment(&store, "image/png", "shot.png", png);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let id = v["id"].as_str().expect("an id").to_string();
        assert_eq!(v["name"], "shot.png");
        assert_eq!(v["media_type"], "image/png");
        assert_eq!(v["size"], png.len());

        let (media_type, bytes) = attachment_bytes(&store, &id).expect("the bytes");
        assert_eq!(media_type, "image/png");
        assert_eq!(bytes, png);
        assert!(attachment_bytes(&store, "not-an-id").is_none());

        // A charset the browser tacked on must not make a known type unknown.
        assert_eq!(
            store_attachment(&store, "image/png; charset=binary", "shot.png", png).status,
            200,
        );
        // And a picture with no name of its own — every pasted screenshot — is still stored.
        let Response { status, body } = store_attachment(&store, "image/png", "", png);
        assert_eq!(status, 200, "{body}");

        // A PDF is stored like anything else, and read back with its own type: a message carries it
        // by naming where it is, so refusing it here would be refusing the only way the bytes ever
        // reach the machine the agent runs on.
        let Response { status, body } =
            store_attachment(&store, "application/pdf", "report.pdf", b"%PDF");
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let pdf_id = v["id"].as_str().expect("an id").to_string();
        assert_eq!(v["media_type"], "application/pdf");
        assert_eq!(
            attachment_bytes(&store, &pdf_id).expect("the bytes").0,
            "application/pdf"
        );

        let huge = vec![0u8; adi_agents::store::MAX_ATTACHMENT_BYTES + 1];
        assert_eq!(
            store_attachment(&store, "image/png", "huge.png", &huge).status,
            413,
        );
        // The same bytes as a file are under the file cap, which is the larger of the two.
        assert_eq!(
            store_attachment(&store, "application/pdf", "big.pdf", &huge).status,
            200,
        );
        let too_big = vec![0u8; adi_agents::store::MAX_ATTACHED_FILE_BYTES + 1];
        assert_eq!(
            store_attachment(&store, "application/pdf", "huge.pdf", &too_big).status,
            413,
        );
    }

    // ---- workflows (ADI-MONO-141 §F) ---------------------------------------------------

    fn temp_workflows_config() -> adi_config::Config {
        let root = std::env::temp_dir().join(format!(
            "adi-webapp-api-workflows-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        adi_config::Config::with_root(root)
    }

    fn temp_engine() -> (adi_workflows::Engine, adi_config::Config) {
        let config = temp_workflows_config();
        let engine = adi_workflows::Engine::with_config(config.clone());
        engine.bootstrap().expect("bootstrap");
        (engine, config)
    }

    fn write_workflow(config: &adi_config::Config, name: &str, body: &str) {
        let dir = config.module("workflows").dir().to_path_buf();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(name), body).unwrap();
    }

    #[test]
    fn workflows_lists_every_discovered_file_disabled_by_default() {
        let (engine, config) = temp_engine();
        write_workflow(
            &config,
            "weekly.ts",
            "import { schedule } from \"@adi/workflows\";\n\
             export const on = schedule(\"0 5 * * MON\", \"UTC\");\n",
        );
        let Response { status, body } = workflows(&engine);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let w = &v["workflows"][0];
        assert_eq!(w["id"], "weekly");
        assert_eq!(w["enabled"], false);
        assert_eq!(w["triggers"][0], "schedule: 0 5 * * MON UTC");
    }

    #[test]
    fn enable_and_disable_round_trip_and_404_an_unknown_id() {
        let (engine, config) = temp_engine();
        write_workflow(&config, "weekly.ts", "export const on = [];");

        let Response { status, body } = enable_workflow(&engine, br#"{"id":"weekly"}"#);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["workflows"][0]["enabled"], true);

        let Response { status, body } = disable_workflow(&engine, br#"{"id":"weekly"}"#);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["workflows"][0]["enabled"], false);

        assert_eq!(enable_workflow(&engine, br#"{"id":"ghost"}"#).status, 404);
        assert_eq!(enable_workflow(&engine, br#"{"id":""}"#).status, 400);
    }

    #[test]
    fn run_starts_a_manual_run_and_runs_lists_it_with_a_derived_status() {
        let (engine, config) = temp_engine();
        write_workflow(
            &config,
            "plain.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async () => ({}));\n",
        );
        let Response { status, body } = run_workflow(&engine, br#"{"id":"plain"}"#);
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let run_key = v["run_key"].as_str().unwrap().to_string();
        assert!(run_key.starts_with("plain@manual:"));

        let tasks = Tasks::with_config(config.clone());
        let agents = adi_agents::Agents::with_config(config);
        let Response { status, body } = list_runs(&engine, &tasks, &agents, b"{}");
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        let row = &v["runs"][0];
        assert_eq!(row["run_key"], run_key);
        assert_eq!(row["status"], "running", "nothing has attempted it yet");

        assert_eq!(run_workflow(&engine, br#"{"id":"ghost"}"#).status, 404);
    }

    #[test]
    fn run_detail_reports_the_journal_and_rewind_discards_it() {
        let (engine, config) = temp_engine();
        write_workflow(
            &config,
            "two-steps.ts",
            "import { manual, workflow } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export default workflow(async (ctx) => {\n\
             \x20 await ctx.step({ key: \"a\", fn: () => 1 });\n\
             \x20 await ctx.step({ key: \"b\", fn: () => 2 });\n\
             \x20 return {};\n\
             });\n",
        );
        let Response { body, .. } = run_workflow(&engine, br#"{"id":"two-steps"}"#);
        let run_key = serde_json::from_str::<Value>(&body).unwrap()["run_key"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(engine.run_tick().len(), 1, "completes in one tick");

        let tasks = Tasks::with_config(config.clone());
        let agents = adi_agents::Agents::with_config(config);
        let detail_body = format!(r#"{{"run_key":"{run_key}"}}"#);
        let Response { status, body } =
            run_detail(&engine, &tasks, &agents, detail_body.as_bytes());
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["status"], "done");
        assert_eq!(v["steps"].as_array().unwrap().len(), 2);

        let rewind_body = format!(r#"{{"run_key":"{run_key}","to":1}}"#);
        let Response { status, body } =
            rewind_run(&engine, &tasks, &agents, rewind_body.as_bytes());
        assert_eq!(status, 200, "{body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["steps"].as_array().unwrap().len(), 1, "kept only step a");
        assert_eq!(v["status"], "running", "un-finished by the rewind");

        assert_eq!(
            run_detail(&engine, &tasks, &agents, br#"{"run_key":"ghost"}"#).status,
            404
        );
    }
}
