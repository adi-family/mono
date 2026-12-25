//! Reading a workflow file's `on` export by actually running it under `bun` — never by parsing
//! the TypeScript text, since `on` is arbitrary JS (`schedule(...)`, a ternary, a computed array)
//! and only a real JS engine evaluates that correctly.
//!
//! Two things are seeded onto disk for this to work, the same way `adi-db` seeds `@adi/db`:
//!
//! * the `@adi/workflows` Bun client (into the store's `node_modules`, so any workflow file's
//!   `import … from "@adi/workflows"` resolves with no install step) — [`CLIENT_FILES`];
//! * this crate's own describe harness, under a *private* module dir (`workflows-engine`, never
//!   `workflows/` itself — that path is what [`crate::discover`] walks for *user* files) —
//!   [`DESCRIBE_SCRIPT`].
//!
//! [`bootstrap`] writes both; [`describe`] runs the harness and parses its JSON, cached by the
//! file's `(mtime, len)` so a tick that finds nothing changed never pays for a `bun` spawn.
//!
//! A file that imports others by a relative path is described from the copy that its runs read
//! ([`crate::pin`]), because what works next to those files need not work there. That copy is made
//! anew once a minute ([`RECHECK_AFTER`]).
//!
//! What is wrong with a file is cached as well, and for a minute at most. An enabled one is asked
//! for every second, on the loop that also wakes the agents, and one that hangs would hold that
//! loop for [`BUN_TIMEOUT`] each time.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime};

use adi_config::Config;
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::pin::Version;

const CLIENT_DIR: &[&str] = &["node_modules", "@adi", "workflows"];
const CLIENT_FILES: &[(&str, &str)] = &[
    (
        "package.json",
        include_str!("../templates/client/package.json"),
    ),
    ("index.ts", include_str!("../templates/client/index.ts")),
];

/// The module dir the describe and run harnesses are seeded under — deliberately not
/// `workflows/`, which [`crate::discover`] walks for user files; either script sitting there
/// would be discovered as one.
const ENGINE_MODULE: &str = "workflows-engine";
const DESCRIBE_FILE: &str = "describe.ts";
const DESCRIBE_SCRIPT: &str = include_str!("../templates/engine/describe.ts");
const RUN_FILE: &str = "run.ts";
const RUN_SCRIPT: &str = include_str!("../templates/engine/run.ts");

/// How long `bun` may take to describe or to bundle one file before this crate gives up on it.
/// Generous — a cold `bun` start plus a trivial import — but bounded, so one hung or
/// infinite-looping workflow file can never stall a tick forever.
const BUN_TIMEOUT: Duration = Duration::from_secs(10);

/// How much is kept of what `bun` prints on one stream. A workflow file can print without end while
/// it is imported.
const MAX_OUTPUT_BYTES: u64 = 16 * 1024 * 1024;

/// How long an answer stands that can change although the file does not. That is one about a file
/// that imports others by a relative path, since an edit of those leaves its `(mtime, len)` as it
/// was, and every failure: what the file lacks may be a package, or time on a busy machine.
const RECHECK_AFTER: Duration = Duration::from_secs(60);

/// The exact `zod` version this build pins — every workflow file, and this crate's own
/// `describe`/`run` harnesses, `import { z } from "zod"` and get this one. Pinning it (rather
/// than a range) is what makes `bun add --offline` a cache hit rather than a version-resolution
/// network call.
const ZOD_VERSION: &str = "4.5.4";

/// Seed the `@adi/workflows` client and the describe harness, rewriting a file only when its
/// content differs (so an unchanged build touches no disk — see `adi-db::ensure_client`, the same
/// pattern); and resolve `zod` into the store root's own `node_modules`, so every `.ts` under the
/// root — a workflow file several directories deep (`projects/<id>/workflows/*.ts`) just as much
/// as this crate's own `describe.ts`/`run.ts` harnesses — finds it by the same upward resolution
/// that already finds `@adi/workflows` and `@adi/db` (see `adi-db`'s own doc on this). `bun add
/// --offline` resolves from Bun's global package cache, never the network: every build this runs
/// on already has `zod` cached (another part of the platform already depends on it), and pinning
/// the exact version ([`ZOD_VERSION`]) is what makes that cache hit reproducible rather than
/// lucky.
///
/// # Errors
/// [`Error::Store`] if either directory or file can't be written, or if `bun add` fails.
pub fn bootstrap(config: &Config) -> Result<()> {
    let client_dir = CLIENT_DIR
        .iter()
        .fold(config.root().to_path_buf(), |path, seg| path.join(seg));
    write_if_changed_dir(&client_dir, CLIENT_FILES)?;

    let zod_dir = config.root().join("node_modules").join("zod");
    if !zod_dir.is_dir() {
        install_zod(config.root())?;
    }

    let engine_dir = config.module(ENGINE_MODULE).dir().to_path_buf();
    write_if_changed_dir(
        &engine_dir,
        &[(DESCRIBE_FILE, DESCRIBE_SCRIPT), (RUN_FILE, RUN_SCRIPT)],
    )?;
    Ok(())
}

/// Where the run harness lives, once [`bootstrap`] has seeded it — what [`crate::attempt`] spawns
/// `bun run` against.
#[must_use]
pub fn run_script_path(config: &Config) -> PathBuf {
    config.module(ENGINE_MODULE).dir().join(RUN_FILE)
}

/// Resolve `zod` into `root/node_modules` from Bun's global cache, offline — run once, the first
/// time this store ever bootstraps.
fn install_zod(root: &Path) -> Result<()> {
    std::fs::create_dir_all(root)
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't create {}: {e}", root.display())))?;
    let status = Command::new("bun")
        .arg("add")
        .arg(format!("zod@{ZOD_VERSION}"))
        .arg("--offline")
        .current_dir(root)
        .env("PATH", adi_config::augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| Error::Describe(format!("couldn't spawn bun add: {e}")))?;
    if !status.status.success() {
        return Err(Error::Describe(format!(
            "bun add zod@{ZOD_VERSION} --offline failed in {}: {}",
            root.display(),
            String::from_utf8_lossy(&status.stderr).trim()
        )));
    }
    Ok(())
}

fn write_if_changed_dir(dir: &Path, files: &[(&str, &str)]) -> Result<()> {
    std::fs::create_dir_all(dir)
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't create {}: {e}", dir.display())))?;
    for (name, body) in files {
        let path = dir.join(name);
        if std::fs::read_to_string(&path).is_ok_and(|current| current == *body) {
            continue;
        }
        std::fs::write(&path, body)
            .map_err(|e| Error::Store(anyhow::anyhow!("couldn't write {}: {e}", path.display())))?;
    }
    Ok(())
}

fn describe_script_path(config: &Config) -> PathBuf {
    config.module(ENGINE_MODULE).dir().join(DESCRIBE_FILE)
}

/// One entry of a workflow file's `on` export, as the describe harness prints it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum TriggerDef {
    #[serde(rename = "schedule")]
    Schedule {
        /// Standard 5-field unix cron — [`crate::cron5::normalize_five_field`] converts it.
        cron: String,
        tz: String,
        #[serde(rename = "catchUp", default)]
        catch_up: Option<String>,
    },
    #[serde(rename = "event")]
    Event {
        pattern: String,
        #[serde(rename = "where", default)]
        where_clause: Option<serde_json::Map<String, serde_json::Value>>,
    },
    #[serde(rename = "manual")]
    Manual,
}

/// A workflow file's whole declared shape, as [`describe`] reads it: its triggers, and the JSON
/// Schema of its `input`/`output` zod exports (`null` when a file declares neither — a workflow
/// is not obliged to type its input or output). Converted from zod by the describe harness itself
/// (`z.toJSONSchema`), never re-derived on the Rust side, which has no zod of its own.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkflowShape {
    #[serde(default)]
    pub on: Vec<TriggerDef>,
    #[serde(default, rename = "inputSchema")]
    pub input_schema: Option<serde_json::Value>,
    #[serde(default, rename = "outputSchema")]
    pub output_schema: Option<serde_json::Value>,
}

/// Why a workflow file can't be described, or bundled.
#[derive(Debug)]
pub(crate) enum Failure {
    /// `bun` has run on it, and this is what came of that. It would again, until something changes.
    File(String),
    /// `bun` took too long over it, or was killed. That can be the file's doing, or that of a
    /// machine which is busy or out of memory.
    Unfinished(String),
    /// It can't be read. Another file may well be.
    Unreadable(String),
    /// Anything else. It would have come of any other file as well, and the next try may not meet it.
    Host(Error),
}

impl Failure {
    /// What it is when reading `file` fails with `error`.
    pub(crate) fn to_read(file: &Path, error: &std::io::Error) -> Self {
        let why = format!("couldn't read {}: {error}", file.display());
        // `ENFILE` and `EMFILE`, which `std` has no names for: no file can be opened at the moment.
        if cfg!(unix) && matches!(error.raw_os_error(), Some(23 | 24)) {
            return Self::Host(Error::Describe(why));
        }
        Self::Unreadable(why)
    }
}

impl From<Error> for Failure {
    fn from(error: Error) -> Self {
        Self::Host(error)
    }
}

impl From<Failure> for Error {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::File(why) | Failure::Unfinished(why) | Failure::Unreadable(why) => {
                Self::Describe(why)
            }
            Failure::Host(error) => error,
        }
    }
}

struct CacheEntry {
    mtime: SystemTime,
    len: u64,
    /// The file's shape, or the text of its [`Failure::File`] or [`Failure::Unfinished`].
    found: std::result::Result<WorkflowShape, String>,
    /// When this was found out, if it only stands for [`RECHECK_AFTER`].
    provisional_since: Option<Instant>,
}

/// Per-process memo of what `bun` last found out about a file, keyed by path — see the module docs.
fn cache() -> &'static Mutex<HashMap<PathBuf, CacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// `path`'s whole declared [`WorkflowShape`], running it fresh under `bun` unless a cached result
/// for the exact same `(mtime, len)` is already in hand. An edit of a file that it imports by a
/// relative path can take a minute to show, and so can a repair of whatever else it failed for.
///
/// # Errors
/// [`Error::Describe`] if `bun` can't be spawned, times out, exits non-zero (the file threw on
/// import — a syntax error, a bad `@adi/workflows` import, …), or doesn't print the JSON this
/// crate's own harness is seeded to. [`Error::Store`] if the copy that its runs read can't be
/// written.
pub fn describe(config: &Config, path: &Path) -> Result<WorkflowShape> {
    Ok(shape_of(config, path)?)
}

/// [`describe`], for a caller to whom it matters what a failure is about.
pub(crate) fn shape_of(
    config: &Config,
    path: &Path,
) -> std::result::Result<WorkflowShape, Failure> {
    describe_rechecking(config, path, RECHECK_AFTER)
}

fn describe_rechecking(
    config: &Config,
    path: &Path,
    recheck_after: Duration,
) -> std::result::Result<WorkflowShape, Failure> {
    remembered(path, recheck_after, || {
        let version = Version::of(path)?;
        let shape = if version.is_bundle() {
            let (_, pinned) = version.pin(config)?;
            // Zero, because a failure that is remembered of the copy would be taken for a new one
            // here, and stand for another minute.
            describe_pinned_rechecking(config, &pinned, Duration::ZERO)?
        } else {
            run_describe(config, path)?
        };
        Ok((shape, version.is_bundle()))
    })
}

/// What the pinned copy at `path` declares. It is described as it is, even if it still imports
/// something by a relative path: that is how its runs find it.
pub(crate) fn describe_pinned(config: &Config, path: &Path) -> Result<WorkflowShape> {
    Ok(describe_pinned_rechecking(config, path, RECHECK_AFTER)?)
}

fn describe_pinned_rechecking(
    config: &Config,
    path: &Path,
    recheck_after: Duration,
) -> std::result::Result<WorkflowShape, Failure> {
    remembered(path, recheck_after, || {
        Ok((run_describe(config, path)?, false))
    })
}

/// What is known of the file at `path`, or else what `find_out` returns: its shape, and whether
/// that is provisional, which is to say that it stands for no longer than `recheck_after`. What
/// came of running `bun` on the file is always provisional if it is a failure, and any other failure
/// is not remembered at all.
fn remembered(
    path: &Path,
    recheck_after: Duration,
    find_out: impl FnOnce() -> std::result::Result<(WorkflowShape, bool), Failure>,
) -> std::result::Result<WorkflowShape, Failure> {
    let meta = std::fs::metadata(path).map_err(|e| Failure::to_read(path, &e))?;
    let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
    let len = meta.len();

    {
        let guard = cache()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(entry) = guard.get(path)
            && entry.mtime == mtime
            && entry.len == len
            && entry
                .provisional_since
                .is_none_or(|since| since.elapsed() < recheck_after)
        {
            return entry.found.clone().map_err(Failure::File);
        }
    }

    let (found, is_provisional) = match find_out() {
        Ok((shape, is_provisional)) => (Ok(shape), is_provisional),
        Err(Failure::File(why) | Failure::Unfinished(why)) => (Err(why), true),
        Err(other) => return Err(other),
    };
    let mut guard = cache()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    guard.insert(
        path.to_path_buf(),
        CacheEntry {
            mtime,
            len,
            found: found.clone(),
            provisional_since: is_provisional.then(Instant::now),
        },
    );
    found.map_err(Failure::File)
}

/// Run `bun run describe.ts <path>` and parse its stdout — the uncached body of [`describe`].
fn run_describe(config: &Config, path: &Path) -> std::result::Result<WorkflowShape, Failure> {
    let mut harness = Command::new("bun");
    harness
        .arg("run")
        .arg(describe_script_path(config))
        .arg(path);
    let stdout = run_bun(&mut harness, &format!("describing {}", path.display()))?;
    serde_json::from_slice(&stdout).map_err(|e| {
        Failure::File(format!(
            "couldn't parse describe output for {}: {e} (got {:?})",
            path.display(),
            excerpt(&stdout)
        ))
    })
}

/// Run a `bun` command over one workflow file, and return what it prints. `doing` says in an error
/// what it was for: "describing …".
///
/// # Errors
/// [`Failure::Host`] if it can't be spawned, [`Failure::Unfinished`] if it takes longer than
/// [`BUN_TIMEOUT`] or is killed, and [`Failure::File`] if it exits non-zero, or prints more than
/// [`MAX_OUTPUT_BYTES`].
pub(crate) fn run_bun(command: &mut Command, doing: &str) -> std::result::Result<Vec<u8>, Failure> {
    run_within(BUN_TIMEOUT, command, doing)
}

fn run_within(
    limit: Duration,
    command: &mut Command,
    doing: &str,
) -> std::result::Result<Vec<u8>, Failure> {
    let mut child = command
        .env("PATH", adi_config::augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| Error::Describe(format!("couldn't spawn bun: {e}")))?;
    // While it runs, because it stops once a pipe is full.
    let stdout = read_aside(child.stdout.take().expect("piped stdout"));
    let stderr = read_aside(child.stderr.take().expect("piped stderr"));

    let deadline = Instant::now() + limit;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(Failure::Unfinished(format!(
                        "{doing} took longer than {limit:?}"
                    )));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => {
                return Err(Error::Describe(format!("couldn't wait on bun: {e}")).into());
            }
        }
    };

    if !status.success() {
        let stderr = stderr.join().unwrap_or_default();
        let why = format!("bun exited with {status} {doing}: {}", excerpt(&stderr));
        // It has no code if a signal ended it.
        return Err(match status.code() {
            Some(_) => Failure::File(why),
            None => Failure::Unfinished(why),
        });
    }
    let stdout = stdout.join().unwrap_or_default();
    if stdout.len() as u64 >= MAX_OUTPUT_BYTES {
        return Err(Failure::File(format!(
            "{doing} printed more than {} MB",
            MAX_OUTPUT_BYTES / 1024 / 1024
        )));
    }
    Ok(stdout)
}

/// Read `stream` to its end on a thread of its own, and keep the first [`MAX_OUTPUT_BYTES`].
fn read_aside(mut stream: impl Read + Send + 'static) -> JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut kept = Vec::new();
        let _ = stream
            .by_ref()
            .take(MAX_OUTPUT_BYTES)
            .read_to_end(&mut kept);
        let _ = std::io::copy(&mut stream, &mut std::io::sink());
        kept
    })
}

/// As much of what `bun` printed as an error can carry. It quotes the line that is wrong before it
/// says what is wrong with it, and in a generated file one line can be all there is.
fn excerpt(output: &[u8]) -> String {
    let output = String::from_utf8_lossy(output);
    let lines = output.trim().lines().take(40);
    let lines: Vec<&str> = lines
        .map(|line| &line[..line.floor_char_boundary(1_000)])
        .collect();
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-workflows-describe-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Config::with_root(root)
    }

    fn workflow_file(config: &Config, name: &str, body: &str) -> PathBuf {
        let dir = config.module("workflows").dir().to_path_buf();
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, body).unwrap();
        path
    }

    #[test]
    fn a_schedule_trigger_round_trips_through_bun() {
        let config = scratch("schedule");
        bootstrap(&config).expect("bootstrap");
        let path = workflow_file(
            &config,
            "report.ts",
            "import { schedule } from \"@adi/workflows\";\n\
             export const on = schedule(\"0 5 * * MON\", \"America/New_York\");\n",
        );

        let shape = describe(&config, &path).expect("describe");
        assert_eq!(
            shape.on,
            vec![TriggerDef::Schedule {
                cron: "0 5 * * MON".into(),
                tz: "America/New_York".into(),
                catch_up: Some("fire".into()),
            }]
        );
        assert_eq!(shape.input_schema, None);
        assert_eq!(shape.output_schema, None);
    }

    #[test]
    fn an_event_trigger_with_a_where_clause_round_trips() {
        let config = scratch("event");
        bootstrap(&config).expect("bootstrap");
        let path = workflow_file(
            &config,
            "on-task.ts",
            "import { event } from \"@adi/workflows\";\n\
             export const on = event(\"adi.tasks.created\", { project: \"demo\" });\n",
        );

        let shape = describe(&config, &path).expect("describe");
        let serde_json::Value::Object(expected) = serde_json::json!({ "project": "demo" }) else {
            unreachable!()
        };
        assert_eq!(
            shape.on,
            vec![TriggerDef::Event {
                pattern: "adi.tasks.created".into(),
                where_clause: Some(expected),
            }]
        );
    }

    #[test]
    fn several_triggers_on_one_file_are_all_reported() {
        let config = scratch("several");
        bootstrap(&config).expect("bootstrap");
        let path = workflow_file(
            &config,
            "multi.ts",
            "import { schedule, manual } from \"@adi/workflows\";\n\
             export const on = [schedule(\"0 0 * * *\", \"UTC\"), manual()];\n",
        );

        let shape = describe(&config, &path).expect("describe");
        assert_eq!(shape.on.len(), 2);
        assert!(matches!(shape.on[1], TriggerDef::Manual));
    }

    #[test]
    fn a_file_with_no_on_export_describes_as_no_triggers() {
        let config = scratch("none");
        bootstrap(&config).expect("bootstrap");
        let path = workflow_file(&config, "bare.ts", "export default 1;\n");
        let shape = describe(&config, &path).expect("describe");
        assert_eq!(shape.on, vec![]);
        assert_eq!(shape.input_schema, None);
        assert_eq!(shape.output_schema, None);
    }

    /// The whole reason `describe` went looking for more than `on`: a workflow's `input`/`output`
    /// zod shapes come back as plain JSON Schema, converted by the harness itself — exactly what
    /// `pour_run` stores on a run's root task via `create_full`.
    #[test]
    fn input_and_output_zod_shapes_come_back_as_json_schema() {
        let config = scratch("shapes");
        bootstrap(&config).expect("bootstrap");
        let path = workflow_file(
            &config,
            "typed.ts",
            "import { z } from \"zod\";\n\
             import { manual } from \"@adi/workflows\";\n\
             export const on = manual();\n\
             export const input = z.object({ topic: z.string() });\n\
             export const output = z.object({ ok: z.boolean() });\n",
        );

        let shape = describe(&config, &path).expect("describe");
        let input = shape.input_schema.expect("input schema");
        assert_eq!(input["type"], "object");
        assert_eq!(input["properties"]["topic"]["type"], "string");
        assert_eq!(input["required"], serde_json::json!(["topic"]),);
        let output = shape.output_schema.expect("output schema");
        assert_eq!(output["properties"]["ok"]["type"], "boolean");
    }

    #[test]
    fn a_syntax_error_is_reported_rather_than_hanging_or_panicking() {
        let config = scratch("broken");
        bootstrap(&config).expect("bootstrap");
        let path = workflow_file(&config, "broken.ts", "export const on = (;\n");
        assert!(matches!(describe(&config, &path), Err(Error::Describe(_))));
    }

    /// Triggered by the event that `lib.ts`, next to it, names.
    const IMPORTS_LIB: &str = "import { event } from \"@adi/workflows\";\n\
                               import { name } from \"./lib\";\n\
                               export const on = event(name);\n";

    fn on_event(pattern: &str) -> Vec<TriggerDef> {
        vec![TriggerDef::Event {
            pattern: pattern.into(),
            where_clause: None,
        }]
    }

    #[test]
    fn a_file_is_described_together_with_the_one_it_imports() {
        let config = scratch("imports");
        bootstrap(&config).expect("bootstrap");
        let file = workflow_file(&config, "report.ts", IMPORTS_LIB);
        let recheck = || Ok::<_, Error>(describe_rechecking(&config, &file, Duration::ZERO)?);

        workflow_file(&config, "lib.ts", "export const name = (;\n");
        let error = recheck().expect_err("nothing to import").to_string();
        for part in ["report.ts", "Unexpected ;", "lib.ts:1:"] {
            assert!(error.contains(part), "no {part:?} in {error}");
        }

        workflow_file(&config, "lib.ts", "export const name = \"a.b\";\n");
        assert_eq!(recheck().expect("mended").on, on_event("a.b"));

        workflow_file(&config, "lib.ts", "export const name = \"c.d\";\n");
        let known = describe(&config, &file).expect("known").on;
        assert_eq!(known, on_event("a.b"), "it is not built on every call");
        assert_eq!(recheck().expect("edited").on, on_event("c.d"));
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// `bun` finds the package from where the file is, but not from where its runs read it.
    #[test]
    fn a_file_that_would_not_find_a_package_in_a_run_is_not_healthy() {
        let config = scratch("package");
        bootstrap(&config).expect("bootstrap");
        let file = workflow_file(&config, "report.ts", IMPORTS_LIB);
        workflow_file(&config, "lib.ts", "export { name } from \"local\";\n");
        let package = file.with_file_name("node_modules").join("local");
        std::fs::create_dir_all(&package).expect("a package");
        std::fs::write(package.join("index.ts"), "export const name = \"a.b\";\n")
            .expect("its code");

        assert_eq!(
            run_describe(&config, &file).expect("in its place").on,
            on_event("a.b")
        );
        let error = describe(&config, &file).expect_err("as a run").to_string();
        assert!(error.contains("Cannot find package 'local'"), "{error}");

        // Where a run looks as well. The copy that it reads stays the same.
        let installed = config.root().join("node_modules").join("local");
        std::fs::rename(&package, &installed).expect("install it");
        let shape = describe_rechecking(&config, &file, Duration::ZERO).expect("found");
        assert_eq!(shape.on, on_event("a.b"));
        std::fs::remove_dir_all(config.root()).ok();
    }

    #[test]
    fn a_file_that_fails_is_run_again_when_it_changes_or_a_minute_has_passed() {
        let config = scratch("failure");
        bootstrap(&config).expect("bootstrap");
        let runs = config.root().join("runs");
        let body = format!(
            "import {{ appendFileSync }} from \"node:fs\";\n\
             appendFileSync({runs:?}, \"x\");\n\
             throw new Error(\"not today\");\n"
        );
        let file = workflow_file(&config, "broken.ts", &body);
        let runs_when_described = |recheck_after| {
            let failure =
                describe_rechecking(&config, &file, recheck_after).expect_err("it throws");
            let error = Error::from(failure).to_string();
            assert!(error.contains("not today"), "{error}");
            std::fs::read(&runs).expect("it has run").len()
        };
        assert_eq!(runs_when_described(RECHECK_AFTER), 1);
        assert_eq!(runs_when_described(RECHECK_AFTER), 1);
        assert_eq!(runs_when_described(Duration::ZERO), 2);

        workflow_file(&config, "broken.ts", "export const on = [];\n");
        assert_eq!(describe(&config, &file).expect("mended").on, []);
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// As when the machine is out of processes for a moment, or nobody may read the file yet.
    #[test]
    fn a_failure_is_not_remembered_if_bun_has_not_run_on_the_file() {
        let config = scratch("host");
        let file = workflow_file(&config, "fine.ts", "");
        let no_bun = || Err(Error::Describe("couldn't spawn bun".into()).into());
        assert!(matches!(
            remembered(&file, RECHECK_AFTER, no_bun),
            Err(Failure::Host(_))
        ));
        let not_allowed = || Err(Failure::Unreadable("not allowed".into()));
        assert!(matches!(
            remembered(&file, RECHECK_AFTER, not_allowed),
            Err(Failure::Unreadable(_))
        ));

        let shape = WorkflowShape {
            on: vec![TriggerDef::Manual],
            input_schema: None,
            output_schema: None,
        };
        let found = remembered(&file, RECHECK_AFTER, || Ok((shape.clone(), false)));
        assert_eq!(found.expect("the next time"), shape);
        std::fs::remove_dir_all(config.root()).ok();
    }

    #[test]
    fn a_file_that_cannot_be_read_says_nothing_about_the_others() {
        let file = Path::new("report.ts");
        let failure = |code| Failure::to_read(file, &std::io::Error::from_raw_os_error(code));
        for of_this_file in [2, 13] {
            assert!(matches!(failure(of_this_file), Failure::Unreadable(_)));
        }
        if cfg!(unix) {
            for out_of_descriptors in [23, 24] {
                assert!(matches!(failure(out_of_descriptors), Failure::Host(_)));
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_program_that_was_stopped_has_not_judged_the_file() {
        let run = |script: &str, limit| {
            let mut shell = Command::new("sh");
            shell.args(["-c", script]);
            run_within(limit, &mut shell, "testing")
        };
        let judged = run("exit 1", BUN_TIMEOUT);
        assert!(matches!(judged, Err(Failure::File(_))), "{judged:?}");
        for stopped in [
            run("kill -9 $$", BUN_TIMEOUT),
            run("exec sleep 60", Duration::from_millis(50)),
        ] {
            assert!(
                matches!(stopped, Err(Failure::Unfinished(_))),
                "{stopped:?}"
            );
        }
    }

    /// A second describe of an unchanged file never spawns `bun` again — proven by editing the
    /// file *without* changing its mtime-visible content being read is impossible to assert
    /// directly, so instead this checks the cheaper, decisive thing: the cached and fresh results
    /// agree, and a genuinely changed file (new mtime+len) is picked up.
    #[test]
    fn a_changed_file_is_redescribed_and_an_unchanged_one_stays_cached() {
        let config = scratch("cache");
        bootstrap(&config).expect("bootstrap");
        let path = workflow_file(
            &config,
            "cached.ts",
            "import { manual } from \"@adi/workflows\";\nexport const on = manual();\n",
        );
        assert_eq!(
            describe(&config, &path).unwrap().on,
            vec![TriggerDef::Manual]
        );
        assert_eq!(
            describe(&config, &path).unwrap().on,
            vec![TriggerDef::Manual]
        );

        std::thread::sleep(Duration::from_millis(1100));
        std::fs::write(
            &path,
            "import { schedule } from \"@adi/workflows\";\nexport const on = schedule(\"0 0 * * *\", \"UTC\");\n",
        )
        .unwrap();
        let updated = describe(&config, &path).unwrap();
        assert_eq!(
            updated.on,
            vec![TriggerDef::Schedule {
                cron: "0 0 * * *".into(),
                tz: "UTC".into(),
                catch_up: Some("fire".into()),
            }]
        );
    }
}
