//! Pinning a workflow run to its file's content, not its path — spec section E: "A run stays
//! pinned to the file version it started with." [`crate::pour`] already hashes the file at pour
//! time and stores that hash on the run row; this module is what makes the hash actually *do*
//! something, by keeping a content-addressed copy every attempt reads instead of the live file.
//! Without it, editing `workflows/weekly.ts` while a run of it is still in flight would change
//! what the next attempt executes mid-run — exactly the hazard the spec sentence rules out.
//!
//! Written directly under the store root (`<root>/workflows-versions/<hash>.ts`), sibling to
//! `node_modules`, so a pinned copy's own `import`s resolve `@adi/workflows`/`zod` by the same
//! upward search every other `.ts` this platform runs relies on — moving a file to a different
//! directory must never break what it imports.
//!
//! An import by a relative path would break, and the file it names is as much a part of the
//! version as the workflow's own. So a workflow file with such an import is pinned as the one
//! module that `bun build` makes of it and of the files it imports. Any other file is pinned byte
//! for byte. If the build fails, a run that has to be there all the same is pinned to a module that
//! throws the reason ([`Version::that_throws`]).

use std::path::{Path, PathBuf};
use std::process::Command;

use adi_config::Config;
use sha2::{Digest, Sha256};

use crate::describe::{Failure, run_bun};
use crate::error::{Error, Result};

const VERSIONS_DIR: &str = "workflows-versions";

/// What a run of a workflow file executes if it starts now.
#[derive(Debug)]
pub(crate) struct Version {
    content: Vec<u8>,
    is_bundle: bool,
}

impl Version {
    /// The version that `file` is at, together with the files it imports by a relative path.
    ///
    /// # Errors
    /// [`Failure::Host`] if `file` can't be read, and otherwise whatever kept it from being built
    /// into one module with what it imports.
    pub(crate) fn of(file: &Path) -> std::result::Result<Self, Failure> {
        let content = std::fs::read(file)
            .map_err(|e| Error::Describe(format!("couldn't read {}: {e}", file.display())))?;
        let is_bundle = imports_by_relative_path(&String::from_utf8_lossy(&content));
        let content = if is_bundle { bundle(file)? } else { content };
        Ok(Self { content, is_bundle })
    }

    /// One whose runs end with `why`, as those of a file with a syntax error of its own end with
    /// what `bun` says about that.
    pub(crate) fn that_throws(why: &str) -> Self {
        // A string in JSON is one in JavaScript as well.
        let why = serde_json::Value::from(why);
        Self {
            content: format!("throw {why};\n").into_bytes(),
            is_bundle: false,
        }
    }

    /// Whether this holds more than the file itself, so that an edit of another file makes a new
    /// version too.
    pub(crate) fn is_bundle(&self) -> bool {
        self.is_bundle
    }

    /// Have the copy that runs of this version read, and return its hash and path.
    ///
    /// # Errors
    /// Those of [`ensure_pinned`].
    pub(crate) fn pin(&self, config: &Config) -> Result<(String, PathBuf)> {
        let hash = hex::encode(Sha256::digest(&self.content));
        let path = ensure_pinned(config, &hash, &self.content)?;
        Ok((hash, path))
    }
}

/// Whether `source` imports a file by a path relative to its own. Judged by the text: a specifier
/// that starts with a dot, right after `from`, `import` or `require`. One in a comment counts as
/// well, and costs no more than builds that were not needed.
fn imports_by_relative_path(source: &str) -> bool {
    source.match_indices(['"', '\'', '`']).any(|(at, quote)| {
        let specifier = &source[at + quote.len()..];
        let past_dots = specifier
            .strip_prefix("..")
            .or_else(|| specifier.strip_prefix('.'));
        let is_relative =
            past_dots.is_some_and(|rest| rest.starts_with('/') || rest.starts_with(quote));
        let before = source[..at].trim_end();
        let before = before.strip_suffix('(').unwrap_or(before).trim_end();
        is_relative
            && ["from", "import", "require"]
                .iter()
                .any(|word| before.ends_with(word))
    })
}

/// `file` and what it imports by a relative path, as one module. Packages stay imports, so that a
/// run finds the same `@adi/workflows` and `zod` as every other one.
fn bundle(file: &Path) -> std::result::Result<Vec<u8>, Failure> {
    let mut build = Command::new("bun");
    build.arg("build").arg(file).args([
        "--target=bun",
        "--packages=external",
        // Without it the build puts the value that `NODE_ENV` has here in the place of every read.
        "--env=disable",
    ]);
    // The module names every file in it by its path from here. Built from wherever the panel or the
    // CLI happens to run, one version would have several hashes.
    if let Some(dir) = file.parent() {
        build.current_dir(dir);
    }
    let doing = format!("bundling {} with the files it imports", file.display());
    run_bun(&mut build, &doing)
}

/// The pinned copy's path for a given content hash — present or not.
#[must_use]
pub fn pinned_path(config: &Config, hash: &str) -> PathBuf {
    config.module(VERSIONS_DIR).raw_path(&file_name(hash))
}

fn file_name(hash: &str) -> String {
    format!("{hash}.ts")
}

/// Have the pinned copy for `hash` hold `content`, which `hash` is the hash of. Cheap to call on
/// every pour: once a hash's copy is whole, every later run sharing that exact content (two
/// schedules firing the same unedited file, say) reuses it rather than rewriting the same bytes.
///
/// That there is a copy does not make it whole. A full disk or a kill cuts it short when it is
/// written in place, as an older build does, and this one on a filesystem without hard links. Every
/// run of that version would then fail on what is left, until somebody edits the workflow.
///
/// # Errors
/// [`Error::Store`] if the copy can't be read or written.
pub fn ensure_pinned(config: &Config, hash: &str, content: &[u8]) -> Result<PathBuf> {
    let versions = config.module(VERSIONS_DIR);
    let name = file_name(hash);
    let path = versions.raw_path(&name);
    versions
        .read_raw(&name)
        .and_then(|copy| match copy {
            Some(copy) if copy == content => Ok(()),
            Some(_) => versions.write_raw(&name, content),
            // `false` is another pour of the same content that got there first.
            None => versions.create_raw(&name, content).map(|_created| ()),
        })
        .map_err(|e| Error::Store(anyhow::anyhow!("couldn't pin {}: {e}", path.display())))?;
    Ok(path)
}

/// Read back the already-pinned path for `hash`, or an error if nothing was ever pinned under it
/// — a run whose pour never completed [`ensure_pinned`] cannot be attempted.
///
/// # Errors
/// [`Error::Store`] if the file is missing or can't be found.
pub fn require_pinned(config: &Config, hash: &str) -> Result<PathBuf> {
    let path = pinned_path(config, hash);
    if !path.is_file() {
        return Err(Error::Store(anyhow::anyhow!(
            "no pinned copy for file hash {hash} at {}",
            path.display()
        )));
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn scratch(tag: &str) -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-workflows-pin-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Config::with_root(root)
    }

    #[test]
    fn a_pinned_copy_is_written_once_and_read_back() {
        let config = scratch("roundtrip");
        let path = ensure_pinned(&config, "deadbeef", b"export const on = [];").expect("pin");
        assert_eq!(
            std::fs::read(&path).expect("read pinned"),
            b"export const on = [];"
        );
        assert_eq!(require_pinned(&config, "deadbeef").expect("require"), path);
    }

    #[test]
    fn requiring_an_unpinned_hash_is_an_error() {
        let config = scratch("missing");
        assert!(require_pinned(&config, "nope").is_err());
    }

    #[test]
    fn a_version_that_is_pinned_already_is_not_written_again() {
        let config = scratch("idempotent");
        let path = ensure_pinned(&config, "h", b"same").expect("first pin");
        let long_ago = SystemTime::UNIX_EPOCH + Duration::from_secs(1);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .and_then(|copy| copy.set_modified(long_ago))
            .expect("date it back");

        ensure_pinned(&config, "h", b"same").expect("second pin");
        let modified = std::fs::metadata(&path).and_then(|copy| copy.modified());
        assert_eq!(modified.expect("its date"), long_ago);
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// What a full disk or a kill has left of a copy that was written under its own name.
    #[test]
    fn a_copy_that_was_cut_short_is_replaced_at_the_next_pour() {
        let config = scratch("cut-short");
        let path = pinned_path(&config, "h");
        let versions = path.parent().expect("the versions dir");
        std::fs::create_dir_all(versions).expect("mkdir");
        for left in ["", "export const"] {
            std::fs::write(&path, left).expect("a copy cut short");
            ensure_pinned(&config, "h", b"export const on = [];").expect("pin");
            assert_eq!(
                std::fs::read(&path).expect("read"),
                b"export const on = [];",
                "{left:?} was kept"
            );
        }
        let names: Vec<_> = std::fs::read_dir(versions)
            .expect("read dir")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert_eq!(names, ["h.ts"], "a temp file was left behind");
        std::fs::remove_dir_all(config.root()).ok();
    }

    #[test]
    fn an_import_by_a_relative_path_is_told_from_any_other() {
        for (source, is_relative) in [
            ("import { a } from \"./lib\";", true),
            ("import type { A } from '../shared/lib.ts';", true),
            ("import {\n  a,\n} from\n  \"./lib\";", true),
            ("import a from\"..\";", true),
            ("import \"./setup\";", true),
            ("export * from './lib';", true),
            ("const lib = await import(\"./lib\");", true),
            ("const lib = await import(`./lib`);", true),
            ("const lib = require( './lib.cjs' );", true),
            ("", false),
            ("import { manual } from \"@adi/workflows\";", false),
            ("import { readFileSync } from 'node:fs';", false),
            ("import a from \".hidden\";", false),
            ("const text = await Bun.file(\"./notes.md\").text();", false),
            ("const said = \"see ./lib\";", false),
            ("const dots = [\".\", '..', `./`];", false),
        ] {
            assert_eq!(imports_by_relative_path(source), is_relative, "{source}");
        }
    }

    /// A workflow file that imports `lib.ts` next to it, which holds `helper`.
    fn importing(config: &Config, helper: &str) -> PathBuf {
        let dir = config.module("workflows").dir().to_path_buf();
        std::fs::create_dir_all(&dir).expect("a directory");
        std::fs::write(dir.join("lib.ts"), helper).expect("the helper");
        let file = dir.join("report.ts");
        let source = "import { manual } from \"@adi/workflows\";\n\
                      import { value } from \"./lib\";\n\
                      export const on = value ? manual() : [];\n";
        std::fs::write(&file, source).expect("the workflow");
        file
    }

    #[test]
    fn a_file_is_pinned_as_it_is_unless_it_imports_another() {
        let config = scratch("bundle");
        let helper = "export const value: unknown = process.env.NODE_ENV;\n";
        let file = importing(&config, helper);

        let bundle = Version::of(&file).expect("a bundle");
        assert!(bundle.is_bundle());
        let bundle = String::from_utf8(bundle.content).expect("text");
        assert!(!bundle.contains("./lib"), "{bundle}");
        // The name of the file comes from the directory that the build ran in.
        for part in ["\"@adi/workflows\"", "process.env.NODE_ENV", "// lib.ts\n"] {
            assert!(bundle.contains(part), "no {part:?} in {bundle}");
        }

        let plain = Version::of(&file.with_file_name("lib.ts")).expect("a file");
        assert!(!plain.is_bundle());
        assert_eq!(plain.content, helper.as_bytes());
        std::fs::remove_dir_all(config.root()).ok();
    }

    /// `bun` prints more than fits in a pipe both times, so it only ends if somebody reads along.
    #[test]
    fn a_long_line_in_a_helper_holds_nothing_up() {
        let config = scratch("long-line");
        let long = "x".repeat(300_000);
        let file = importing(&config, &format!("export const value = \"{long}\";\n"));
        let bundle = Version::of(&file).expect("a bundle").content;
        assert!(bundle.len() > long.len());

        importing(&config, &format!("export const value = \"{long}\" + (;\n"));
        let error = Error::from(Version::of(&file).expect_err("no such syntax")).to_string();
        assert!(error.contains("Unexpected ;"), "{error}");
        assert!(error.len() < 5_000, "{} bytes", error.len());
        std::fs::remove_dir_all(config.root()).ok();
    }
}
