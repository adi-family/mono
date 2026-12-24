//! Turning a due slot or a matched event into a real run: the row, its root task, and the
//! `adi.workflows.run.started` event — spec section E, "Each run is a root task in the tree …
//! Emit `adi.workflows.run.started`." Shared by both starters ([`adi_schedules::RunPourer`] for
//! schedules, [`crate::starters`] for events) through [`WorkflowRunPourer::pour_run`], so "what a
//! pour actually does" has exactly one implementation.

use std::path::Path;

use sha2::{Digest, Sha256};

use adi_config::Config;
use adi_events::Events;
use adi_tasks::{NewTask, Tasks};

use crate::discover::{self, WorkflowFile};
use crate::error::{Error, Result};
use crate::store::RunRow;

/// The reserved `step_key` a run's own root task is filed under — `ctx.task` (once the execution
/// engine exists) must refuse a workflow author trying to use this key for a step of their own,
/// since it would collide with the run's own root.
pub const ROOT_STEP_KEY: &str = "_root";

/// Builds and pours real runs for whichever starter (schedule, event) decided one is due.
#[derive(Debug, Clone)]
pub struct WorkflowRunPourer {
    config: Config,
    store: crate::store::WorkflowStore,
    tasks: Tasks,
    events: Events,
}

impl WorkflowRunPourer {
    #[must_use]
    pub fn new(
        config: Config,
        store: crate::store::WorkflowStore,
        tasks: Tasks,
        events: Events,
    ) -> Self {
        Self {
            config,
            store,
            tasks,
            events,
        }
    }

    /// Pour `run_key` for `workflow` — looked up fresh among the files [`discover::workflow_files`]
    /// currently finds, so a schedule firing for a file since deleted is reported and skipped
    /// rather than poured against nothing.
    pub(crate) fn pour_for_workflow(
        &self,
        run_key: &str,
        workflow: &str,
        input: &serde_json::Value,
        cause: &serde_json::Value,
        caused_by_run: Option<&str>,
    ) {
        let files = discover::workflow_files(&self.config);
        let Some(file) = files.into_iter().find(|f| f.id == workflow) else {
            tracing::warn!(
                %workflow, %run_key,
                "a starter fired for a workflow file that no longer exists; nothing poured"
            );
            return;
        };
        self.pour_run(run_key, &file, input, cause, caused_by_run);
    }

    /// The actual pour, once the workflow file is in hand: hash the file (pinning this run to its
    /// current content, into a content-addressed copy so a later edit of the live file can never
    /// change what an attempt reads — see [`crate::pin`]), claim the run key, and
    /// [finish](Self::finish_pour) from there. Every failure is logged and returns — never panics,
    /// and is never retried by this call. One that comes after the run key is claimed leaves a row
    /// that [`Engine::run_tick`](crate::Engine::run_tick) finishes; an earlier one leaves nothing.
    pub(crate) fn pour_run(
        &self,
        run_key: &str,
        file: &WorkflowFile,
        input: &serde_json::Value,
        cause: &serde_json::Value,
        caused_by_run: Option<&str>,
    ) {
        let hash = match hash_file(&file.path) {
            Ok(h) => h,
            Err(e) => {
                tracing::warn!(%run_key, path = %file.path.display(), error = %e, "couldn't hash a workflow file to pour its run");
                return;
            }
        };
        let content = match std::fs::read(&file.path) {
            Ok(bytes) => bytes,
            Err(e) => {
                tracing::warn!(%run_key, path = %file.path.display(), error = %e, "couldn't read a workflow file to pin its version");
                return;
            }
        };
        if let Err(e) = crate::pin::ensure_pinned(&self.config, &hash, &content) {
            tracing::warn!(%run_key, error = %e, "couldn't pin a workflow file's version");
            return;
        }
        let output_schema = self.output_schema(run_key, &file.path);
        let run = match self.store.create_run(
            run_key,
            &file.id,
            &file.path.display().to_string(),
            &hash,
            input,
            cause,
            caused_by_run,
        ) {
            Ok(run) => run,
            Err(e) => {
                tracing::warn!(%run_key, error = %e, "couldn't claim the run row");
                return;
            }
        };
        if let Err(e) = self.finish_pour(&run, output_schema) {
            tracing::warn!(%run_key, error = %e, "couldn't give a run its root task; the next sweep tries again");
        }
    }

    /// Finish a pour that stopped once `run`'s row was there, from what that row says and the
    /// version of the file that it is pinned to.
    ///
    /// # Errors
    /// Those of [`finish_pour`](Self::finish_pour).
    pub(crate) fn resume_pour(&self, run: &RunRow) -> Result<()> {
        let pinned = crate::pin::pinned_path(&self.config, &run.file_hash);
        self.finish_pour(run, self.output_schema(&run.run_key, &pinned))
    }

    /// Everything a pour does once `run`'s row is there: create its root task, record it on the
    /// row, and emit `adi.workflows.run.started`. Safe to repeat, and for two callers at once: a
    /// run key has one root task, and only the call that records it emits the event. That comes
    /// last, so a crash can lose the event but not the run.
    ///
    /// # Errors
    /// [`Error::Store`] if the task or the row can't be written.
    fn finish_pour(&self, run: &RunRow, output_schema: Option<serde_json::Value>) -> Result<()> {
        let root_task = self.root_task_of(run, output_schema)?;
        if self.store.set_root_task(&run.run_key, &root_task)? {
            let _ = self.events.emit_event(&crate::event::WorkflowRunStarted {
                run_key: run.run_key.clone(),
                workflow: run.workflow.clone(),
                root_task,
                cause: run.cause.clone(),
                caused_by_run: run.caused_by_run.clone(),
            });
        }
        Ok(())
    }

    /// The id of `run`'s root task: a new one, unless an earlier try has got that far.
    fn root_task_of(
        &self,
        run: &RunRow,
        output_schema: Option<serde_json::Value>,
    ) -> Result<String> {
        let create = |output_schema| {
            self.tasks.create_full(NewTask {
                title: format!("workflow run: {}", run.workflow),
                project: run
                    .workflow
                    .rsplit_once('/')
                    .map(|(project, _)| project.to_string()),
                workflow_run: Some(run.run_key.clone()),
                step_key: Some(ROOT_STEP_KEY.to_string()),
                input: Some(run.input.clone()),
                output_schema,
                ..NewTask::default()
            })
        };
        let mut created = create(output_schema);
        // It would be refused every time, and the run would never start.
        if let Err(adi_tasks::Error::InvalidOutputSchema(why)) = &created {
            tracing::warn!(run_key = %run.run_key, %why, "a workflow's output shape is no valid schema; pouring without one");
            created = create(None);
        }
        let task = match created {
            Err(adi_tasks::Error::DuplicateStepId(step)) => self
                .tasks
                .find_step(&run.run_key, ROOT_STEP_KEY)
                .and_then(|found| found.ok_or(adi_tasks::Error::DuplicateStepId(step))),
            created => created,
        };
        task.map(|view| view.task.id)
            .map_err(|e| Error::Store(e.into()))
    }

    /// The JSON Schema of the workflow's own `output` zod shape, as [`crate::describe::describe`]
    /// converts it — `None` for a file that declares no `output`, and for one that can't be
    /// described, which must not keep its run from starting.
    fn output_schema(&self, run_key: &str, file: &Path) -> Option<serde_json::Value> {
        match crate::describe::describe(&self.config, file) {
            Ok(shape) => shape.output_schema,
            Err(e) => {
                tracing::warn!(%run_key, error = %e, "couldn't describe a workflow's output shape; pouring without one");
                None
            }
        }
    }
}

impl adi_schedules::RunPourer for WorkflowRunPourer {
    fn pour(&self, due: &adi_schedules::Due) {
        self.pour_for_workflow(
            &due.run_key,
            &due.workflow,
            &serde_json::Value::Object(serde_json::Map::new()),
            &serde_json::json!({
                "kind": "schedule",
                "slot": due.slot.display_with_offset(jiff::tz::Offset::UTC).to_string(),
            }),
            // A schedule has no causer of its own — see the crate's causation module doc.
            None,
        );
    }
}

/// Hex SHA-256 of a workflow file's current bytes — the "version" half of version pinning.
fn hash_file(path: &Path) -> std::io::Result<String> {
    let bytes = std::fs::read(path)?;
    Ok(hex::encode(Sha256::digest(&bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use adi_schedules::Due;
    use jiff::Timestamp;

    fn scratch(tag: &str) -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-workflows-pour-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Config::with_root(root)
    }

    fn write_workflow(config: &Config, name: &str, body: &str) {
        let dir = config.module("workflows").dir().to_path_buf();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(name), body).unwrap();
    }

    fn pourer(config: &Config) -> WorkflowRunPourer {
        WorkflowRunPourer::new(
            config.clone(),
            crate::store::WorkflowStore::with_config(config.clone()),
            Tasks::with_config(config.clone()),
            Events::with_config(config.clone()),
        )
    }

    #[test]
    fn a_schedule_pour_creates_the_run_row_root_task_and_event() {
        let config = scratch("pour");
        write_workflow(&config, "weekly.ts", "export const on = [];");
        let pourer = pourer(&config);

        let due = Due {
            workflow: "weekly".into(),
            slot: Timestamp::now(),
            run_key: "weekly@2026-01-01T00:00:00Z".into(),
        };
        adi_schedules::RunPourer::pour(&pourer, &due);

        let store = crate::store::WorkflowStore::with_config(config.clone());
        let run = store.get_run(&due.run_key).expect("read").expect("exists");
        assert_eq!(run.workflow, "weekly");
        assert!(run.root_task.is_some());
        assert_eq!(run.cause["kind"], "schedule");

        let tasks = Tasks::with_config(config.clone());
        let task = tasks.get(run.root_task.as_deref().unwrap()).expect("task");
        assert_eq!(
            task.task.workflow_run.as_deref(),
            Some(due.run_key.as_str())
        );
        assert_eq!(task.task.step_key.as_deref(), Some(ROOT_STEP_KEY));

        let events = Events::with_config(config);
        let caught = events.catch_up("test", 10).expect("catch up");
        assert!(
            caught
                .iter()
                .any(|e| e.record.name == "adi.workflows.run.started"),
            "{caught:?}"
        );
    }

    #[test]
    fn a_pour_for_a_deleted_workflow_file_is_skipped_without_panicking() {
        let config = scratch("missing-file");
        let pourer = pourer(&config);
        let due = Due {
            workflow: "ghost".into(),
            slot: Timestamp::now(),
            run_key: "ghost@2026-01-01T00:00:00Z".into(),
        };
        adi_schedules::RunPourer::pour(&pourer, &due);

        let store = crate::store::WorkflowStore::with_config(config);
        assert_eq!(store.get_run(&due.run_key).expect("read"), None);
    }

    #[test]
    fn the_stored_file_hash_pins_the_content_at_pour_time() {
        let config = scratch("hash");
        write_workflow(&config, "weekly.ts", "export const on = [];");
        let pourer = pourer(&config);
        let due = Due {
            workflow: "weekly".into(),
            slot: Timestamp::now(),
            run_key: "weekly@2026-01-01T00:00:00Z".into(),
        };
        adi_schedules::RunPourer::pour(&pourer, &due);

        let store = crate::store::WorkflowStore::with_config(config.clone());
        let run_before = store.get_run(&due.run_key).unwrap().unwrap();

        // Editing the live file after the run started must not change what was pinned.
        write_workflow(&config, "weekly.ts", "export const on = []; // edited\n");
        let run_after = store.get_run(&due.run_key).unwrap().unwrap();
        assert_eq!(run_before.file_hash, run_after.file_hash);
    }

    /// The pinned copy — not just its hash — survives a later edit to the live file, since
    /// that's what an attempt actually reads.
    #[test]
    fn the_pinned_copy_survives_a_later_edit_to_the_live_file() {
        let config = scratch("pin");
        write_workflow(&config, "weekly.ts", "export const on = [];");
        let pourer = pourer(&config);
        let due = Due {
            workflow: "weekly".into(),
            slot: Timestamp::now(),
            run_key: "weekly@2026-01-01T00:00:00Z".into(),
        };
        adi_schedules::RunPourer::pour(&pourer, &due);

        let store = crate::store::WorkflowStore::with_config(config.clone());
        let run = store.get_run(&due.run_key).unwrap().unwrap();
        let pinned = crate::pin::require_pinned(&config, &run.file_hash).expect("pinned copy");
        assert_eq!(
            std::fs::read_to_string(pinned).unwrap(),
            "export const on = [];"
        );
    }

    /// A `ctx.run` child pour names its causer — the parent run — on both the row and the
    /// `adi.workflows.run.started` event, which is what [`crate::causation`] walks.
    #[test]
    fn a_pour_with_a_causer_records_it_on_the_run_and_the_started_event() {
        let config = scratch("caused-by");
        write_workflow(&config, "child.ts", "export const on = [];");
        let pourer = pourer(&config);

        pourer.pour_for_workflow(
            "child@parent@1/step",
            "child",
            &serde_json::json!({}),
            &serde_json::json!({"kind": "child", "parent": "parent@1", "key": "step"}),
            Some("parent@1"),
        );

        let store = crate::store::WorkflowStore::with_config(config.clone());
        let run = store.get_run("child@parent@1/step").unwrap().unwrap();
        assert_eq!(run.caused_by_run.as_deref(), Some("parent@1"));

        let events = Events::with_config(config);
        let caught = events.catch_up("test", 10).expect("catch up");
        let started = caught
            .iter()
            .find(|e| e.record.name == "adi.workflows.run.started")
            .expect("run.started");
        let payload: serde_json::Value = serde_json::from_str(&started.record.payload).unwrap();
        assert_eq!(payload["caused_by_run"], "parent@1");
    }

    fn claimed(pourer: &WorkflowRunPourer) -> RunRow {
        let empty = serde_json::json!({});
        pourer
            .store
            .create_run("wf@1", "wf", "/wf.ts", "hash", &empty, &empty, None)
            .expect("a run row")
    }

    /// As when a run tick sees the row of a pour that is still under way.
    #[test]
    fn a_pour_finished_by_two_callers_has_one_root_task_and_is_announced_once() {
        let config = scratch("two-callers");
        let pourer = pourer(&config);
        let run = claimed(&pourer);
        pourer.finish_pour(&run, None).expect("finish");
        pourer.finish_pour(&run, None).expect("finish again");

        let tasks = pourer.tasks.list(None, None, None, None).expect("list");
        assert_eq!(tasks.len(), 1);
        let log = pourer.events.catch_up("test", 10).expect("read the log");
        let started = log
            .iter()
            .filter(|e| e.record.name == "adi.workflows.run.started");
        assert_eq!(started.count(), 1);
        std::fs::remove_dir_all(config.root()).ok();
    }

    #[test]
    fn an_output_schema_that_is_not_valid_does_not_keep_the_run_from_starting() {
        let config = scratch("no-schema");
        let pourer = pourer(&config);
        let run = claimed(&pourer);
        pourer
            .finish_pour(&run, Some(serde_json::json!({ "type": 5 })))
            .expect("finish");

        let run = pourer.store.get_run("wf@1").expect("read").expect("a run");
        let root = run.root_task.expect("a root task");
        let root = pourer.tasks.get(&root).expect("the task").task;
        assert_eq!(root.output_schema, None);
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// `output_schema` on the root task comes from the workflow's own declared `output` zod
    /// shape, converted to JSON Schema — spec section E: "Store the JSON Schema on tasks via
    /// `create_full`."
    #[test]
    fn the_roots_task_output_schema_comes_from_the_workflows_declared_output() {
        let config = scratch("output-schema");
        crate::describe::bootstrap(&config).expect("bootstrap");
        write_workflow(
            &config,
            "typed.ts",
            "import { z } from \"zod\";\n\
             export const on = [];\n\
             export const output = z.object({ ok: z.boolean() });\n",
        );
        let pourer = pourer(&config);
        let due = Due {
            workflow: "typed".into(),
            slot: Timestamp::now(),
            run_key: "typed@2026-01-01T00:00:00Z".into(),
        };
        adi_schedules::RunPourer::pour(&pourer, &due);

        let store = crate::store::WorkflowStore::with_config(config.clone());
        let run = store.get_run(&due.run_key).unwrap().unwrap();
        let tasks = Tasks::with_config(config);
        let task = tasks.get(run.root_task.as_deref().unwrap()).expect("task");
        let schema = task.task.output_schema.expect("output schema stored");
        assert_eq!(schema["properties"]["ok"]["type"], "boolean");
    }
}
