//! Agent definitions, parsed again only when their text has changed.
//!
//! A definition is mostly prompt, and decoding a long TOML string costs more than reading it. With
//! 66 agents and 700 KB of definitions, parsing was half of what
//! [`Agents::list`](crate::Agents::list) cost, and a control panel lists its agents several times
//! a second. So what a file parsed to is kept beside the text it came from, and is the answer for
//! as long as the file holds that text.
//!
//! # The text decides, not the file's metadata
//!
//! Going by inode, size and modification time would save the reading as well, but all three can
//! stay as they were while the text changes: any program may set the old time again, and Linux
//! stamps files from a clock that moves only every few milliseconds. A launch gets its definition
//! from here too, and running an agent as it used to be is worse than reading a file. Equal text
//! leaves no such gap, on any platform.
//!
//! # Only what the file says
//!
//! What an agent runs on is usually not in its file. It is the runtime of the backend at the head
//! of its chain, and that is another file with edits of its own, so [`Agents`](crate::Agents)
//! fills it in on the copy it hands out, every time.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use adi_config::{MANIFEST_EXT, Module};

use crate::agent::{StoredAgent, StoredAgentManifest};

/// What the definitions of one store parsed to, by agent name.
#[derive(Default)]
pub(crate) struct Definitions {
    parsed: Mutex<HashMap<String, Arc<Parsed>>>,
}

struct Parsed {
    text: Vec<u8>,
    manifest: StoredAgentManifest,
}

impl Definitions {
    /// The definition of `name` as its file in `module` has it now, in a copy that is the caller's
    /// to change: what [`ConfigFile::load`](adi_config::ConfigFile::load) gives.
    ///
    /// # Errors
    /// The file cannot be read, or does not parse. What it said before is no answer then.
    pub(crate) fn load(
        &self,
        module: &Module,
        name: &str,
    ) -> adi_config::Result<StoredAgentManifest> {
        let file = format!("{name}.{MANIFEST_EXT}");
        // Not `fs::read`: this also makes the file private, as `ConfigFile::load` does.
        let Some(text) = module.read_raw(&file)? else {
            return Err(std::io::Error::from(std::io::ErrorKind::NotFound).into());
        };
        // A statement of its own, to let go of the lock before a long prompt is compared and copied.
        let last = self.lock().get(name).cloned();
        if let Some(last) = last
            && last.text == text
        {
            return Ok(last.manifest.clone());
        }
        let manifest: StoredAgentManifest =
            toml::from_slice(&text).map_err(|source| adi_config::Error::Parse {
                path: module.raw_path(&file),
                source,
            })?;
        let parsed = Arc::new(Parsed {
            text,
            manifest: manifest.clone(),
        });
        self.lock().insert(name.to_string(), parsed);
        Ok(manifest)
    }

    /// Forget every definition that is not among `listed`, everything a listing found. Without
    /// this a panel that runs for weeks would keep each agent that was ever renamed or deleted.
    pub(crate) fn keep_only(&self, listed: &[StoredAgent]) {
        let listed: HashSet<&str> = listed.iter().map(|agent| agent.name.as_str()).collect();
        self.lock().retain(|name, _| listed.contains(name.as_str()));
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Arc<Parsed>>> {
        // An entry is complete before it goes in, so a panic somewhere else leaves none half made.
        self.parsed.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::llm::{AgentBackendEntry, LlmBackendManifest, LlmBackends};
    use crate::{Agents, Backend, Error};

    /// A store of its own for one test, deleted when the test is over.
    struct Store {
        agents: Agents,
    }

    impl Store {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "adi-agents-definitions-{tag}-{}-{:?}",
                std::process::id(),
                std::thread::current().id(),
            ));
            let _ = std::fs::remove_dir_all(&root);
            let agents = Agents::with_config(adi_config::Config::with_root(root));
            std::fs::create_dir_all(agents.dir()).expect("agents dir");
            Self { agents }
        }

        fn path(&self, name: &str) -> PathBuf {
            self.agents.dir().join(format!("{name}.toml"))
        }

        /// Write a definition in place, as an editor does. The store itself renames a new file in.
        fn write(&self, name: &str, text: &str) {
            std::fs::write(self.path(name), text).expect("write a definition");
        }

        /// The project `name` is filed under, which has to be the same read alone and in a listing.
        fn project(&self, name: &str) -> String {
            let read = self.agents.get(name).expect("get").expect("present");
            let listed = self.agents.list().expect("list");
            assert!(listed.contains(&read), "both reads give the same agent");
            read.manifest.project.expect("a project")
        }

        /// What is kept for `name`. Parsing again replaces it, so it tells whether that happened.
        fn kept(&self, name: &str) -> Option<Arc<Parsed>> {
            self.agents.definitions.lock().get(name).cloned()
        }
    }

    impl Drop for Store {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.agents.config().root());
        }
    }

    #[test]
    fn a_definition_that_has_not_changed_is_parsed_once() {
        let store = Store::new("once");
        store.write("solver", "project = \"one\"\n");
        store.agents.list().expect("list");
        let parsed = store.kept("solver").expect("kept");

        store.agents.list().expect("list again");
        store.agents.get("solver").expect("get").expect("present");
        // The panel gives each of its pollers a clone.
        store.agents.clone().list().expect("list through a clone");

        let now = store.kept("solver").expect("still kept");
        assert!(Arc::ptr_eq(&parsed, &now), "it was parsed again");
    }

    /// The rewrite that inode, size and modification time all miss.
    #[test]
    fn a_change_that_only_the_text_shows_is_seen() {
        let store = Store::new("same-metadata");
        let path = store.path("solver");
        store.write("solver", "project = \"one\"\n");
        assert_eq!(store.project("solver"), "one");

        let before = std::fs::metadata(&path).expect("stat");
        let modified = before.modified().expect("mtime");
        store.write("solver", "project = \"two\"\n");
        std::fs::File::options()
            .write(true)
            .open(&path)
            .and_then(|file| file.set_modified(modified))
            .expect("put the time back");

        let after = std::fs::metadata(&path).expect("stat");
        assert_eq!(after.len(), before.len());
        assert_eq!(after.modified().expect("mtime"), modified);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            assert_eq!(after.ino(), before.ino());
        }
        assert_eq!(store.project("solver"), "two");
    }

    #[test]
    fn a_save_is_seen_whoever_makes_it() {
        let store = Store::new("saved");
        let save = |agents: &Agents, project: &str| {
            let manifest = StoredAgentManifest {
                backend: Some(Backend::from("pty:claude")),
                project: Some(project.to_string()),
                ..StoredAgentManifest::default()
            };
            agents.save("solver", manifest).expect("save");
        };
        save(&store.agents, "one");
        assert_eq!(store.project("solver"), "one");
        save(&store.agents, "two");
        assert_eq!(store.project("solver"), "two");

        // The command line, say: it shares the directory with the panel and nothing else.
        let elsewhere = Agents::with_config(store.agents.config().clone());
        save(&elsewhere, "six");
        assert_eq!(store.project("solver"), "six");
    }

    #[test]
    fn what_a_caller_does_to_its_copy_stays_there() {
        let store = Store::new("copies");
        store.write("solver", "project = \"one\"\n");
        for _ in 0..2 {
            let mut listed = store.agents.list().expect("list");
            listed[0].manifest.project = Some("mine".to_string());
            let mut read = store.agents.get("solver").expect("get").expect("present");
            read.manifest.project = Some("mine too".to_string());
        }
        assert_eq!(store.project("solver"), "one");
    }

    /// The agent's file does not change here, so its definition comes from memory. The runtime on
    /// it must not.
    #[test]
    fn an_edit_to_a_backend_reaches_the_agents_that_start_on_it() {
        let store = Store::new("runtime");
        let runs_on = |runtime: &str| {
            LlmBackends::with_config(store.agents.config().clone())
                .save(
                    "main",
                    LlmBackendManifest {
                        runtime: runtime.into(),
                        model: "a-model".into(),
                        ..LlmBackendManifest::default()
                    },
                )
                .expect("save the backend");
        };
        let runtimes = || {
            let read = store.agents.get("solver").expect("get").expect("present");
            let listed = store.agents.list().expect("list").remove(0);
            [read.manifest.backend, listed.manifest.backend]
        };
        runs_on("harness:adi");
        store
            .agents
            .save(
                "solver",
                StoredAgentManifest {
                    backends: vec![AgentBackendEntry::new("main")],
                    ..StoredAgentManifest::default()
                },
            )
            .expect("save the agent");
        assert_eq!(runtimes(), [const { Some(Backend::HarnessAdi) }; 2]);
        let parsed = store.kept("solver").expect("kept");

        runs_on("harness:claude-sdk");
        assert_eq!(runtimes(), [const { Some(Backend::HarnessClaudeSdk) }; 2]);
        let now = store.kept("solver").expect("still kept");
        assert!(Arc::ptr_eq(&parsed, &now), "only the backend was read anew");
    }

    /// The last good version would be the worst answer: it looks as if the edit had worked.
    #[test]
    fn a_definition_that_no_longer_loads_is_an_error() {
        let store = Store::new("broken");
        store.write("solver", "project = \"one\"\n");
        assert_eq!(store.project("solver"), "one");

        for broken in [&b"project = \"one\n"[..], b"project = \"\xff\"\n"] {
            std::fs::write(store.path("solver"), broken).expect("break it");
            for error in [
                store.agents.get("solver").expect_err("get"),
                store.agents.list().expect_err("list"),
            ] {
                assert!(
                    matches!(&error, Error::Config(adi_config::Error::Parse { path, .. })
                        if *path == store.path("solver")),
                    "{error}"
                );
            }
        }

        store.write("solver", "project = \"one\"\n");
        assert_eq!(store.project("solver"), "one");
        std::fs::remove_file(store.path("solver")).expect("delete it");
        assert_eq!(store.agents.get("solver").expect("get"), None);
        assert_eq!(store.agents.list().expect("list"), []);
    }

    #[test]
    fn a_listing_forgets_the_agents_that_are_gone() {
        let store = Store::new("gone");
        store.write("solver", "project = \"one\"\n");
        store.write("tester", "project = \"one\"\n");
        store.agents.list().expect("list");
        std::fs::remove_file(store.path("solver")).expect("delete one");
        store.agents.list().expect("list again");

        assert!(store.kept("solver").is_none());
        assert!(store.kept("tester").is_some());
    }

    /// Reading a definition is also what repairs the mode of a file that others can read, and that
    /// must not depend on whether there is anything to parse.
    #[test]
    #[cfg(unix)]
    fn a_read_that_parses_nothing_still_makes_the_file_private() {
        use std::os::unix::fs::PermissionsExt as _;

        let store = Store::new("mode");
        store.write("solver", "project = \"one\"\n");
        store.agents.list().expect("list");
        let open = std::fs::Permissions::from_mode(0o644);
        std::fs::set_permissions(store.path("solver"), open).expect("chmod");
        store.agents.list().expect("list again");

        let meta = std::fs::metadata(store.path("solver")).expect("stat");
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
    }
}
