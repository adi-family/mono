//! Rekey an idle agent's history without separating its rows from its files.

use std::path::{Path, PathBuf};

use rusqlite::{Transaction, TransactionBehavior};

use super::{SessionStore, db::sql_err};
use crate::error::{Error, Result};

pub(super) fn agent(
    store: &SessionStore,
    from: &str,
    to: &str,
    manifest_from: &Path,
    manifest_to: &Path,
) -> Result<()> {
    let conn = store.conn()?;
    let tx = Transaction::new_unchecked(&conn, TransactionBehavior::Immediate)
        .map_err(|e| sql_err("rename an agent in", e))?;
    let occupied: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE agent = ?1)",
            [to],
            |row| row.get(0),
        )
        .map_err(|e| sql_err("check an agent rename in", e))?;
    let old_dir = store.agent_dir(from);
    let new_dir = store.agent_dir(to);
    // A deleted agent can still own history. Never merge it with a different definition, or
    // replace an existing directory just because there is no manifest at the destination.
    if occupied || new_dir.try_exists()? || manifest_to.try_exists()? {
        return Err(Error::Exists(to.to_string()));
    }

    // Existing databases have ON DELETE CASCADE but no ON UPDATE action. Defer the foreign-key
    // checks until every table has the new owner; no schema rewrite or disabled checks is needed.
    tx.execute_batch("PRAGMA defer_foreign_keys = ON")
        .map_err(|e| sql_err("defer rename constraints in", e))?;
    for table in [
        "sessions",
        "turns",
        "turn_events",
        "queue",
        "questions",
        "goals",
        "task_dispatch",
        "attachments",
    ] {
        tx.execute(
            &format!("UPDATE {table} SET agent = ?2 WHERE agent = ?1"),
            [from, to],
        )
        .map_err(|e| sql_err("rename session ownership in", e))?;
    }
    // Questions also embed their owner in their JSON payload. Patch only that field so future
    // fields and all recorded answers survive the move.
    tx.execute(
        "UPDATE questions SET json = json_set(json, '$.agent', ?1) WHERE agent = ?1",
        [to],
    )
    .map_err(|e| sql_err("rename question ownership in", e))?;

    let mut moved = Vec::new();
    let result = (|| {
        if old_dir.try_exists()? {
            move_path(&old_dir, &new_dir, &mut moved)?;
        }
        move_path(manifest_from, manifest_to, &mut moved)?;
        tx.commit()
            .map_err(|e| sql_err("commit an agent rename in", e))
    })();
    if let Err(error) = result {
        // SQL rolls back on drop. Restore file moves in reverse order before returning the error.
        for (old, new) in moved.iter().rev() {
            if let Err(restore) = std::fs::rename(new, old) {
                return Err(Error::Session(format!(
                    "{error}; could not restore {} to {}: {restore}",
                    new.display(),
                    old.display()
                )));
            }
        }
        return Err(error);
    }
    Ok(())
}

fn move_path(from: &Path, to: &Path, moved: &mut Vec<(PathBuf, PathBuf)>) -> Result<()> {
    std::fs::rename(from, to)?;
    moved.push((from.to_path_buf(), to.to_path_buf()));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Backend;
    use crate::progress::Step;
    use crate::store::{AskRequest, DispatchRow, Question, QueueMode, SetBy, user_turn_with};

    fn scratch(tag: &str) -> SessionStore {
        let dir = std::env::temp_dir().join(format!(
            "adi-rename-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        super::super::db::forget_connections();
        let _ = std::fs::remove_dir_all(&dir);
        SessionStore::new(dir)
    }

    fn event() -> Step {
        Step::Event {
            name: "Agent helper started".into(),
            event_type: "agent.started".into(),
            metadata: serde_json::Value::Null,
        }
    }

    fn dispatched(agent: &str, run_id: &str) -> DispatchRow {
        DispatchRow {
            task_id: "t1".into(),
            agent: agent.into(),
            run_id: run_id.into(),
            attempts: 1,
            ..DispatchRow::default()
        }
    }

    /// A conversation of `old`'s, opened for a task, that ended on a question with a picture and a
    /// platform event behind it. The event waits for that question's answer, so nothing about an
    /// idle agent ever clears it.
    fn left_on_a_question(store: &SessionStore) -> String {
        let id = store
            .create("old", Backend::HarnessAdi, "/tmp", "go")
            .expect("create")
            .id;
        let image = store
            .put_attachment("image.png", "image/png", b"image bytes")
            .expect("attachment");
        store
            .append_turn("old", &id, user_turn_with("go", vec![image]))
            .expect("question");
        store.record_event("old", &id, 0, event()).expect("event");
        store
            .save_dispatch_row(&dispatched("old", &id))
            .expect("dispatch row");
        id
    }

    fn rename(store: &SessionStore) -> Result<()> {
        let manifest = store.dir().join("old.toml");
        std::fs::write(&manifest, "").expect("manifest");
        store.rename_agent("old", "new", &manifest, &store.dir().join("new.toml"))
    }

    #[test]
    fn a_conversation_left_on_a_question_takes_its_events_and_its_task_along() {
        let store = scratch("held-event");
        let id = left_on_a_question(&store);

        rename(&store).expect("rename");

        assert_eq!(store.live_events("new", &id), [(0, event())]);
        assert!(store.live_events("old", &id).is_empty());
        assert_eq!(
            store.dispatch_row("t1").expect("read"),
            Some(dispatched("new", &id)),
        );

        let _ = std::fs::remove_dir_all(store.dir());
    }

    /// The rename lists its tables by hand, and one missing from the list goes unnoticed until
    /// somebody renames an agent that has a row in it. So the schema is what says which they are.
    #[test]
    fn every_table_with_an_agent_column_follows_the_rename() {
        let store = scratch("every-table");
        let id = left_on_a_question(&store);
        store
            .enqueue("old", &id, "and then", &[], &[], QueueMode::Regular)
            .expect("queue");
        store
            .create_goal("old", &id, "finish", SetBy::Human)
            .expect("goal");
        let ask = AskRequest {
            questions: vec![Question {
                header: String::new(),
                question: "Proceed?".into(),
                options: Vec::new(),
                multi_select: false,
            }],
            ..AskRequest::default()
        };
        store.ask("old", &id, &ask).expect("ask");

        let conn = store.conn().expect("open");
        let tables: Vec<String> = conn
            .prepare(
                "SELECT t.name FROM sqlite_master AS t JOIN pragma_table_info(t.name) AS c
                 WHERE t.type = 'table' AND c.name = 'agent'",
            )
            .and_then(|mut stmt| stmt.query_map([], |row| row.get(0))?.collect())
            .expect("tables");
        let rows = |table: &str, agent: &str| -> i64 {
            conn.query_row(
                &format!("SELECT COUNT(*) FROM {table} WHERE agent = ?1"),
                [agent],
                |row| row.get(0),
            )
            .expect("count")
        };
        for table in &tables {
            assert_eq!(
                rows(table, "old"),
                1,
                "{table} needs a row above, or this cannot see the rename skip it",
            );
        }

        rename(&store).expect("rename");

        for table in &tables {
            assert_eq!(
                (rows(table, "old"), rows(table, "new")),
                (0, 1),
                "{table} still names the old agent",
            );
        }

        let _ = std::fs::remove_dir_all(store.dir());
    }
}
