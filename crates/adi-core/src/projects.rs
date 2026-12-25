//! Renaming a project — the one project operation no single store can finish on its own.
//!
//! A project's id is its directory name under `projects/`, and it is *also* the word half the
//! store writes down about it: a tool, an agent, a task, a dashboard or an MCP server filed under
//! it, a trigger's allowlist, its encrypted secrets, its database, its knowledge bases.
//! [`adi_projects`] owns the registry and nothing else, so a rename that stopped there would leave
//! every one of those pointing at an id nothing answers to — and each of them fails *quietly*: a run
//! starts in the wrong directory, an attached secret injects nothing, a base drops out of an agent's
//! wish list, a task out of the project's.
//!
//! So the rename lives here, where every store is in reach, and each store owns the part of it
//! only that store can do (re-encrypting a secret under its new scope, moving a database with its
//! sidecars). This is the single place that list of followers exists — the CLI and the control
//! panel both come through here rather than each remembering it.
//!
//! What has no follower yet is looked for and named in the receipt: workflows that were enabled,
//! facts bases, `can_spawn` rules, and the agents, linked tools and workspaces with a path into the
//! project's directory, which moves with the id. A conversation started in that directory is not
//! looked for. It is tied to the old one for good, so it cannot be continued.
//!
//! **The registry moves first.** Everything downstream is a reference to the project, so a
//! reference is never re-pointed at an id the move then failed to produce. What follows is
//! reported rather than raised: the project *has* been renamed by then, and a failure to carry one
//! store across is a thing to be told about and fixed, not a reason to claim the rename didn't
//! happen.

use adi_config::Config;
use adi_projects::{Project, Projects, Result};

/// What a [`rename_project`] did, store by store — the receipt the CLI prints and the panel
/// flashes. Counts rather than lists: the point is that nothing was left behind.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ProjectRenamed {
    /// The project under its new id.
    pub project: Project,
    /// The id it had before.
    pub from: String,
    /// Sub-projects whose `parent` now names the new id.
    pub subprojects: usize,
    /// Tools re-filed under the new id.
    pub tools: usize,
    /// Agent definitions re-pointed at it (their project, secrets, and knowledge bases).
    pub agents: usize,
    /// Triggers re-pointed at it (their project and `trigger_on` allowlists).
    pub triggers: usize,
    /// Tasks re-filed under it, finished ones too, or whose `cwd` was in the directory that moved.
    /// Their ids keep the old project's key.
    pub tasks: usize,
    /// Dashboards re-filed under it, archived ones too.
    pub dashboards: usize,
    /// MCP servers re-filed under it. Outside an agent's run a server is given the secrets of its own
    /// project, so one left behind would come up without them.
    pub mcp_servers: usize,
    /// Project-scoped secrets re-encrypted into the new scope.
    pub secrets: usize,
    /// Knowledge bases moved to the new scope.
    pub knowledge: usize,
    /// Whether the project had a database, and it moved.
    pub database: bool,
    /// What could not be carried across, each kind said in a sentence. Empty on a clean rename;
    /// anything here names a reference still pointing at the old id, or at the directory it had.
    pub warnings: Vec<String>,
}

impl ProjectRenamed {
    /// Whether nothing was left at the old id, or at the directory it had.
    #[must_use]
    pub fn is_clean(&self) -> bool {
        self.warnings.is_empty()
    }
}

/// Rename a project from `from` to `to` across the whole store: the registry first, then every
/// store that files something under a project id.
///
/// Renaming a project to the id it already has is a no-op. The new id must be a safe single path
/// segment (the rule every store applies) and must not already be taken.
///
/// # Errors
/// [`adi_projects::Error`] from the registry move — an unsafe id, an unregistered `from`, an
/// occupied `to`, or an I/O failure. A store that fails to *follow* the move is reported in
/// [`ProjectRenamed::warnings`], not raised: by then the project has been renamed.
pub fn rename_project(config: &Config, from: &str, to: &str) -> Result<ProjectRenamed> {
    let renamed = Projects::with_config(config.clone()).rename(from, to)?;
    let mut report = ProjectRenamed {
        project: renamed.project,
        from: from.to_string(),
        subprojects: renamed.subprojects,
        tools: 0,
        agents: 0,
        triggers: 0,
        tasks: 0,
        dashboards: 0,
        mcp_servers: 0,
        secrets: 0,
        knowledge: 0,
        database: false,
        warnings: Vec::new(),
    };
    if from == to {
        return Ok(report);
    }

    report.tools = follow(
        &mut report.warnings,
        "tools",
        adi_tools::Tools::with_config(config.clone()).rename_project(from, to),
    );
    report.agents = follow(
        &mut report.warnings,
        "agent definitions",
        adi_agents::Agents::with_config(config.clone()).rename_project(from, to),
    );
    report.triggers = follow(
        &mut report.warnings,
        "triggers",
        adi_triggers::Triggers::with_config(config.clone()).rename_project(from, to),
    );
    report.tasks = follow(
        &mut report.warnings,
        "tasks",
        adi_tasks::Tasks::with_config(config.clone()).rename_project(from, to),
    );
    let (dashboards, warnings) = adi_dashboards::rename_project(config, from, to);
    report.dashboards = dashboards;
    report.warnings.extend(warnings);
    report.mcp_servers = follow(
        &mut report.warnings,
        "MCP servers",
        adi_mcp::McpServers::with_config(config.clone()).rename_project(from, to),
    );
    report.knowledge = follow(
        &mut report.warnings,
        "knowledge bases",
        adi_knowledge::KnowledgeStore::with_config(config.clone()).rename_project(from, to),
    );
    report.database = follow(
        &mut report.warnings,
        "the database",
        adi_db::Db::with_config(config.clone()).rename_project(from, to),
    );
    // Last, because this waits for a token refresh that is under way, for up to 20 seconds. A run
    // that starts under the new id in that time creates the database there if it has not moved yet,
    // and then it cannot move any more.
    report.secrets = follow(
        &mut report.warnings,
        "secrets",
        adi_secrets::Secrets::with_config(config.clone()).rename_project(from, to),
    );
    left_behind(config, from, to, &mut report.warnings);
    Ok(report)
}

/// Name what no store carries across yet, one by one, for somebody to put right by hand. Each of
/// these would fail as quietly as what does follow.
fn left_behind(config: &Config, from: &str, to: &str, warnings: &mut Vec<String>) {
    let projects = config.projects_dir();
    let (old_dir, new_dir) = (projects.join(from), projects.join(to));
    let in_old_dir = |path: &str| adi_tasks::moved_dir(path, &old_dir, &new_dir).is_some();
    let old_scope = format!("project:{from}");
    let (mut by_dir, mut by_id) = (Vec::new(), Vec::new());

    // Agents or tools that cannot be listed are in the receipt already: their own part of the
    // rename lists them first.
    let agents = adi_agents::Agents::with_config(config.clone());
    for agent in agents.list().unwrap_or_default() {
        let manifest = &agent.manifest;
        let arguments = manifest.arguments.values();
        let mut dirs = arguments
            .filter_map(serde_json::Value::as_str)
            .chain(manifest.path.iter().map(String::as_str));
        if dirs.any(in_old_dir) {
            by_dir.push(format!("agent {}", agent.name));
        }
        if manifest.can_spawn.contains(&old_scope) {
            by_id.push(format!("agent {}", agent.name));
        }
    }
    let tools = adi_tools::Tools::with_config(config.clone());
    for tool in tools.list().unwrap_or_default() {
        if tool.manifest.linked_path.as_deref().is_some_and(in_old_dir) {
            by_dir.push(format!("tool {}", tool.id));
        }
    }
    let workspaces = adi_hooks::Workspaces::new(&new_dir).list();
    for workspace in follow(warnings, "workspaces", workspaces) {
        if workspace.path.starts_with(&old_dir) {
            by_dir.push(format!("workspace {}", workspace.name));
        }
    }
    // The facts have their bases in a module of their own, laid out like the knowledge bases.
    for base in adi_knowledge::BaseRegistry::new(config.clone(), "facts").scan() {
        if base.scope.to_string() == old_scope {
            by_id.push(format!("facts base {base}"));
        }
    }
    let workflows = follow(warnings, "workflows", switched_off(config, from, to));

    for (what, names) in [
        ("these still name the project's old directory", by_dir),
        ("these still name the old id", by_id),
        (
            "these workflows are off until they are enabled under their new id",
            workflows,
        ),
    ] {
        if !names.is_empty() {
            warnings.push(format!("{what}: {}", names.join(", ")));
        }
    }
}

/// The project's workflows whose triggers could start them under the old id, and cannot under the
/// new one.
fn switched_off(config: &Config, from: &str, to: &str) -> adi_workflows::Result<Vec<String>> {
    let store = adi_workflows::WorkflowStore::with_config(config.clone());
    let new_scope = format!("{to}/");
    let mut off = Vec::new();
    for file in adi_workflows::workflow_files(config) {
        let Some(name) = file.id.strip_prefix(&new_scope) else {
            continue;
        };
        if store.is_enabled(&format!("{from}/{name}"))? && !store.is_enabled(&file.id)? {
            off.push(file.id);
        }
    }
    Ok(off)
}

/// Take one store's answer: its result on success, or its default with a sentence naming what was
/// left behind. Generic over the answer because a store reports either a count or a yes/no, and
/// over the error because each store has its own family.
fn follow<T: Default, E: std::fmt::Display>(
    warnings: &mut Vec<String>,
    what: &str,
    result: std::result::Result<T, E>,
) -> T {
    match result {
        Ok(value) => value,
        Err(e) => {
            warnings.push(format!(
                "{what} still point at the old id — they could not be moved: {e}"
            ));
            T::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-core-rename-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Config::with_root(root)
    }

    /// File a task under `project`, returning its id.
    fn file_task(tasks: &adi_tasks::Tasks, project: &str, parent: Option<&str>) -> String {
        tasks
            .create(
                "ship it".into(),
                None,
                Some(project.into()),
                None,
                parent.map(Into::into),
                None,
            )
            .expect("task")
            .task
            .id
    }

    fn project_of_task(tasks: &adi_tasks::Tasks, id: &str) -> Option<String> {
        tasks.get(id).expect("task").task.project
    }

    /// File an MCP server named `id` under `project`.
    fn file_server(servers: &adi_mcp::McpServers, id: &str, project: &str) {
        let transport = adi_mcp::Transport::Http {
            url: "http://tracker.adi/mcp/".into(),
            headers: std::collections::BTreeMap::new(),
        };
        servers
            .save(
                id,
                adi_mcp::Manifest::new(id, transport).with_project(project),
            )
            .expect("MCP server");
    }

    fn dashboard_dir(config: &Config, id: &str) -> std::path::PathBuf {
        config.module("dashboards").dir().join(id)
    }

    fn file_dashboard(config: &Config, id: &str, manifest: &str) {
        let dir = dashboard_dir(config, id);
        std::fs::create_dir_all(&dir).expect("mkdir");
        std::fs::write(dir.join("config.toml"), manifest).expect("dashboard");
    }

    fn project_of_server(servers: &adi_mcp::McpServers, id: &str) -> Option<String> {
        let server = servers.get(id).expect("get").expect("present");
        server.manifest.project
    }

    /// The whole point of the operation: after it, nothing in the store still names the old id.
    #[test]
    fn a_rename_carries_every_store_that_files_something_under_the_project() {
        let config = scratch("all");
        let projects = Projects::with_config(config.clone());
        projects
            .create_with_id("old", Some("Old".into()), None, None)
            .expect("project");
        projects
            .create_with_id("kid", None, None, Some("old".into()))
            .expect("sub-project");

        let tools = adi_tools::Tools::with_config(config.clone());
        tools
            .create_file("Deploy", None, "sh", Some("old".into()), None)
            .expect("tool");

        let agents = adi_agents::Agents::with_config(config.clone());
        let mut manifest = adi_agents::StoredAgentManifest {
            backend: Some("process:claude".into()),
            project: Some("old".into()),
            knowledge: vec!["project:old/runbook".into()],
            ..Default::default()
        };
        manifest.secrets.push(adi_agents::SecretAttachment {
            project: Some("old".into()),
            name: "API_KEY".into(),
        });
        agents.save("solver", manifest).expect("agent");

        let triggers = adi_triggers::Triggers::with_config(config.clone());
        triggers
            .save(
                "nightly",
                adi_triggers::TriggerManifest {
                    kind: adi_triggers::KIND_BACKGROUND.into(),
                    code: "true".into(),
                    project: Some("old".into()),
                    ..Default::default()
                },
            )
            .expect("trigger");

        let secrets = adi_secrets::Secrets::with_config(config.clone());
        secrets
            .set(Some("old"), "API_KEY", "s3cr3t", None)
            .expect("secret");

        let knowledge = adi_knowledge::KnowledgeStore::with_config(config.clone());
        knowledge
            .ensure_base(&"project:old/runbook".parse().expect("base id"))
            .expect("base");

        let db = adi_db::Db::with_config(config.clone());
        db.exec(Some("old"), "create table t (body text)", &[])
            .expect("table");

        let tasks = adi_tasks::Tasks::with_config(config.clone());
        let task = file_task(&tasks, "old", None);
        let subtask = file_task(&tasks, "old", Some(&task));
        let servers = adi_mcp::McpServers::with_config(config.clone());
        file_server(&servers, "tracker", "old");
        let their_task = file_task(&tasks, "other", None);
        file_server(&servers, "their-tracker", "other");
        file_dashboard(&config, "crm", "name = \"CRM\"\nproject = \"old\"\n");
        file_dashboard(&config, "theirs", "project = \"other\"\n");

        let report = rename_project(&config, "old", "new").expect("rename");
        assert!(report.is_clean(), "{:?}", report.warnings);
        assert_eq!(report.project.id, "new");
        assert_eq!(report.from, "old");
        assert_eq!(report.subprojects, 1);
        assert_eq!(report.tools, 1);
        assert_eq!(report.agents, 1);
        assert_eq!(report.triggers, 1);
        assert_eq!(report.tasks, 2);
        assert_eq!(report.dashboards, 1);
        assert_eq!(report.mcp_servers, 1);
        assert_eq!(report.secrets, 1);
        assert_eq!(report.knowledge, 1);
        assert!(report.database);

        // The old id is not gone, it is an alias: everything reachable from here was re-pointed at
        // the new one, and the id itself keeps resolving for everything that was not.
        assert_eq!(
            projects.get("old").expect("get").expect("present").id,
            "new"
        );
        assert_eq!(
            projects
                .get("kid")
                .expect("get")
                .expect("present")
                .manifest
                .parent
                .as_deref(),
            Some("new")
        );
        assert_eq!(
            tools.list().expect("tools")[0].manifest.project.as_deref(),
            Some("new")
        );
        let agent = agents.get("solver").expect("get").expect("present");
        assert_eq!(agent.manifest.project.as_deref(), Some("new"));
        assert_eq!(agent.manifest.knowledge, ["project:new/runbook"]);
        assert_eq!(agent.manifest.secrets[0].project.as_deref(), Some("new"));
        assert_eq!(
            triggers
                .get("nightly")
                .expect("get")
                .expect("present")
                .manifest
                .project
                .as_deref(),
            Some("new")
        );
        assert_eq!(
            secrets
                .reveal(Some("new"), "API_KEY")
                .expect("reveal")
                .as_deref(),
            Some("s3cr3t")
        );
        assert!(
            knowledge
                .get_base(&"project:new/runbook".parse().expect("base id"))
                .expect("get")
                .is_some()
        );
        assert!(
            db.tables(Some("new"))
                .expect("tables")
                .iter()
                .any(|t| t.name == "t")
        );
        for id in [&task, &subtask] {
            assert_eq!(project_of_task(&tasks, id).as_deref(), Some("new"), "{id}");
        }
        assert_eq!(
            project_of_server(&servers, "tracker").as_deref(),
            Some("new")
        );
        assert_eq!(
            project_of_task(&tasks, &their_task).as_deref(),
            Some("other")
        );
        assert_eq!(
            project_of_server(&servers, "their-tracker").as_deref(),
            Some("other")
        );
        for (id, project) in [("crm", "new"), ("theirs", "other")] {
            let manifest = adi_dashboards::read_manifest(&dashboard_dir(&config, id));
            assert_eq!(manifest.project.as_deref(), Some(project), "{id}");
        }
        let _ = std::fs::remove_dir_all(config.root());
    }

    /// Whatever a rename left behind, because its store failed to follow or because the build that
    /// did it knew of fewer stores, still names the old id. The same rename again picks it up.
    #[test]
    fn the_same_rename_again_carries_what_the_first_one_left_behind() {
        let config = scratch("again");
        let projects = Projects::with_config(config.clone());
        projects
            .create_with_id("old", None, None, None)
            .expect("project");
        let tasks = adi_tasks::Tasks::with_config(config.clone());
        let task = file_task(&tasks, "old", None);

        // To its own id: nothing to follow, so nothing is touched.
        let report = rename_project(&config, "old", "old").expect("same id");
        assert_eq!((report.tasks, report.is_clean()), (0, true));
        assert_eq!(project_of_task(&tasks, &task).as_deref(), Some("old"));

        // The registry alone, which is all of a rename that no store followed.
        projects.rename("old", "new").expect("rename");
        assert_eq!(project_of_task(&tasks, &task).as_deref(), Some("old"));

        let report = rename_project(&config, "old", "new").expect("again");
        assert_eq!(report.project.id, "new");
        assert_eq!((report.tasks, report.is_clean()), (1, true));
        assert_eq!(project_of_task(&tasks, &task).as_deref(), Some("new"));
        let _ = std::fs::remove_dir_all(config.root());
    }

    #[test]
    fn a_store_that_cannot_follow_is_a_warning_and_the_others_still_move() {
        let config = scratch("blocked");
        Projects::with_config(config.clone())
            .create_with_id("old", None, None, None)
            .expect("project");
        let servers = adi_mcp::McpServers::with_config(config.clone());
        file_server(&servers, "tracker", "old");
        // A regular file where the task store keeps its directory fails it on every OS.
        std::fs::write(config.root().join("tasks"), "not a directory").expect("block the tasks");
        file_dashboard(&config, "broken", "name = [oh no\nproject = \"old\"\n");
        file_dashboard(&config, "crm", "project = \"old\"\n");

        let report = rename_project(&config, "old", "new").expect("rename");
        assert_eq!(report.project.id, "new");
        assert_eq!((report.tasks, report.mcp_servers), (0, 1));
        assert_eq!(report.dashboards, 1);
        assert_eq!(report.warnings.len(), 2, "{:?}", report.warnings);
        assert!(
            report.warnings[0].starts_with("tasks still point at the old id")
                && report.warnings[1].starts_with("the dashboard broken"),
            "{:?}",
            report.warnings
        );
        let _ = std::fs::remove_dir_all(config.root());
    }

    /// The fixture has one of each kind beside its neighbours that a rename does not concern: what
    /// is somewhere else, what is another project's, and a workflow that was off all along.
    #[test]
    fn what_no_store_carries_is_named_in_the_receipt() {
        // The real path, because that is how a linked tool has its script down.
        let root = scratch("left-behind").root().to_path_buf();
        std::fs::create_dir_all(&root).expect("mkdir");
        let config = Config::with_root(root.canonicalize().expect("real path"));
        Projects::with_config(config.clone())
            .create_with_id("old", None, None, None)
            .expect("project");
        let old_dir = config.projects_dir().join("old");
        for file in [
            "app/deploy.sh",
            "workflows/nightly.ts",
            "workflows/draft.ts",
        ] {
            let file = old_dir.join(file);
            std::fs::create_dir_all(file.parent().expect("parent")).expect("mkdir");
            std::fs::write(file, "").expect("file");
        }

        let agents = adi_agents::Agents::with_config(config.clone());
        let in_old_dir = |rest: &str| old_dir.join(rest).display().to_string();
        let sibling = config.projects_dir().join("older").display().to_string();
        for (name, working_dir, path, can_spawn) in [
            ("roamer", in_old_dir("app"), "/opt/bin".into(), "*"),
            ("builder", "/srv/app".into(), in_old_dir("bin"), "*"),
            ("lead", "/srv/app".into(), "/opt/bin".into(), "project:old"),
            ("elsewhere", sibling.clone(), sibling, "project:other"),
        ] {
            let manifest = adi_agents::StoredAgentManifest {
                backend: Some("process:claude".into()),
                arguments: [("working_dir".to_string(), working_dir.into())].into(),
                path: vec!["/usr/local/bin".into(), path],
                can_spawn: vec![can_spawn.into()],
                ..Default::default()
            };
            agents.save(name, manifest).expect("agent");
        }
        let script = old_dir.join("app/deploy.sh");
        adi_tools::Tools::with_config(config.clone())
            .link(&script.display().to_string(), None, None, None, None)
            .expect("tool");
        let workspaces = adi_hooks::Workspaces::new(&old_dir);
        for (name, dir) in [
            ("main", old_dir.join("app")),
            ("linked", config.projects_dir()),
        ] {
            workspaces
                .create(name, Some(&dir), true, &[])
                .expect("workspace");
        }
        let facts = adi_knowledge::BaseRegistry::new(config.clone(), "facts");
        for base in ["project:old/default", "project:other/default", "global"] {
            facts
                .save(&base.parse().expect("base id"), &Default::default())
                .expect("facts base");
        }
        let workflows = adi_workflows::WorkflowStore::with_config(config.clone());
        workflows.set_enabled("old/nightly", true).expect("enable");

        let report = rename_project(&config, "old", "new").expect("rename");
        assert_eq!(
            report.warnings,
            [
                "these still name the project's old directory: agent builder, agent roamer, \
                 tool deploy, workspace main",
                "these still name the old id: agent lead, facts base project:old/default",
                "these workflows are off until they are enabled under their new id: new/nightly",
            ]
        );

        workflows.set_enabled("new/nightly", true).expect("enable");
        let again = rename_project(&config, "old", "new").expect("again");
        assert_eq!(again.warnings, report.warnings[..2]);
        let _ = std::fs::remove_dir_all(config.root());
    }

    /// A login that is being refreshed holds the secrets up. A run that starts under the new id in
    /// that time opens the project's database, and SQLite creates a file that is not there.
    #[test]
    fn the_database_does_not_wait_for_a_login_that_is_being_refreshed() {
        let config = scratch("login");
        Projects::with_config(config.clone())
            .create_with_id("old", None, None, None)
            .expect("project");
        adi_db::Db::with_config(config.clone())
            .exec(Some("old"), "create table t (body text)", &[])
            .expect("table");
        let secrets = adi_secrets::Secrets::with_config(config.clone());
        let login = adi_secrets::OAuthToken {
            provider: "x".into(),
            access_token: "access".into(),
            refresh_token: Some("refresh".into()),
            expires_at: None,
            scope: None,
            via_relay: true,
        };
        secrets
            .set_oauth(Some("old"), "TOKEN", &login, None)
            .expect("log in");

        let refresh = secrets.lock(Some("old"), "TOKEN").expect("lock");
        let renaming = config.clone();
        let rename = std::thread::spawn(move || rename_project(&renaming, "old", "new"));
        let moved = config.db_path(Some("new")).expect("path");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !moved.exists() {
            assert!(
                std::time::Instant::now() < deadline,
                "the database waits for the login"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        drop(refresh);

        let report = rename.join().expect("the rename panicked").expect("rename");
        assert!(report.is_clean(), "{:?}", report.warnings);
        assert_eq!((report.secrets, report.database), (1, true));
        let _ = std::fs::remove_dir_all(config.root());
    }

    /// The registry move is the gate. A refused rename must leave every follower untouched, or a
    /// failed attempt would scatter references across two ids.
    #[test]
    fn a_refused_rename_moves_nothing() {
        let config = scratch("refused");
        let projects = Projects::with_config(config.clone());
        projects
            .create_with_id("old", None, None, None)
            .expect("old");
        projects
            .create_with_id("taken", None, None, None)
            .expect("taken");
        let tools = adi_tools::Tools::with_config(config.clone());
        let tool = tools
            .create_file("Deploy", None, "sh", Some("old".into()), None)
            .expect("tool");

        assert!(matches!(
            rename_project(&config, "old", "taken"),
            Err(adi_projects::Error::Exists(_))
        ));
        assert!(projects.get("old").expect("get").is_some());
        assert_eq!(
            tools
                .get(&tool.id)
                .expect("get")
                .expect("present")
                .manifest
                .project
                .as_deref(),
            Some("old")
        );
    }
}
