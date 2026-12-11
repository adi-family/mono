//! The ADI store browser: list, read, and write files under `~/.adi/mono`, confined to it by
//! the [`adi_fs`] jail.
//!
//! This is deliberately the *store* root and not the machine root. The project browser
//! ([`super::files`]) jails to one project's directory; this one widens the window to the whole
//! ADI store — projects, tasks, agents, dashboards, hive — and no further. Everything the app
//! owns is reachable; the user's home, their keys, and the rest of the disk are not.

use std::path::PathBuf;
use std::process::Command;

use adi_fs::Jail;
use adi_projects::Projects;
use base64::Engine as _;

use crate::types::{
    DbColumnDto, DbExecResult, DbQueryResult, DbTableDto, FsBinaryContent, FsContent, FsCreate,
    FsGitBaseContent, FsGitBaseRef, FsGitCommit, FsGitLog, FsGitLogRef, FsListing, FsRef,
    FsSqliteQuery, FsSqliteRef, FsSqliteSchema, FsSqliteTables, FsWrite, FsWriteBinary,
};

use super::files::{MAX_TEXT_BYTES, normalize_rel, parent_rel};
use super::response::{FromBody, Response, clean, error, ok_json};

/// Maximum binary file size accepted by `/api/fs/read-binary` and `/api/fs/write-binary` (25 MiB).
const MAX_BINARY_BYTES: u64 = 25 * 1024 * 1024;

/// `POST /api/fs/list` — list a directory inside the ADI store. `path` is relative to the store
/// root (`""` is the root).
#[must_use]
pub fn fs_list(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsRef);
    let jail = store_jail(store);
    match jail.list(&req.path) {
        Ok(entries) => {
            let path = normalize_rel(&req.path);
            let parent = parent_rel(&path);
            ok_json(&FsListing {
                path,
                parent,
                entries: entries.into_iter().map(super::files::file_entry).collect(),
            })
        }
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/fs/read` — read one text file inside the ADI store. Binary files and files over
/// [`MAX_TEXT_BYTES`] are refused rather than returned.
#[must_use]
pub fn fs_read(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsRef);
    if req.path.trim().is_empty() {
        return error(400, "a file path is required");
    }
    read_content(&store_jail(store), &req.path)
}

/// `POST /api/fs/write` — atomically save one text file inside the ADI store, creating any
/// missing parents within it. Returns the fresh [`FsContent`] (re-read from disk) so the client
/// updates its size/modified in one round-trip.
#[must_use]
pub fn fs_write(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsWrite);
    if req.content.len() as u64 > MAX_TEXT_BYTES {
        return error(
            413,
            &format!("file too large to save (max {MAX_TEXT_BYTES} bytes)"),
        );
    }
    let jail = store_jail(store);
    if let Err(e) = jail.write(&req.path, req.content.as_bytes()) {
        return Response::from(&e);
    }
    // Re-read so the response carries the authoritative size/modified after the write.
    read_content(&jail, &req.path)
}

/// `POST /api/fs/create` — create one empty file (`kind: "file"`) or directory (`kind: "dir"`)
/// inside the ADI store. Returns the fresh listing of the *parent* directory, so the tree that
/// asked for the create can redraw the folder it landed in without a second round-trip.
///
/// Creates never overwrite: a path that is already taken comes back 409.
#[must_use]
pub fn fs_create(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsCreate);
    // Normalizing a path of only `.`/slashes empties it out, which would name the store root.
    let path = normalize_rel(&req.path);
    if path.is_empty() {
        return error(400, "a name is required");
    }
    let jail = store_jail(store);
    // The *raw* path goes to the jail, never the normalized one: `normalize_rel` strips `..`
    // components, so normalizing first would turn a climb the jail is meant to refuse into a
    // silent create somewhere else inside the store.
    let created = if req.kind == "dir" {
        jail.create_dir(&req.path)
    } else {
        jail.create_file(&req.path)
    };
    if let Err(e) = created {
        return Response::from(&e);
    }
    // The parent of a normalized non-empty path is `Some`, or the root — either way listable.
    let parent = parent_rel(&path).unwrap_or_default();
    match jail.list(&parent) {
        Ok(entries) => ok_json(&FsListing {
            path: parent.clone(),
            parent: parent_rel(&parent),
            entries: entries.into_iter().map(super::files::file_entry).collect(),
        }),
        Err(e) => Response::from(&e),
    }
}

/// Locate the git repo root (confined inside the store jail) and repo-relative POSIX path for `rel`.
fn resolve_store_git_file(jail: &Jail, rel: &str) -> Result<Option<(PathBuf, String)>, Response> {
    let file_path = jail
        .resolve_existing_file(rel)
        .map_err(|e| Response::from(&e))?;
    let Some(parent_dir) = file_path.parent() else {
        return Ok(None);
    };
    let Ok(toplevel) = Command::new("git")
        .arg("-C")
        .arg(parent_dir)
        .args(["rev-parse", "--show-toplevel"])
        .output()
    else {
        return Ok(None);
    };
    if !toplevel.status.success() {
        return Ok(None);
    }
    let raw_repo_root = String::from_utf8_lossy(&toplevel.stdout).trim().to_string();
    let Ok(repo_root) = PathBuf::from(&raw_repo_root).canonicalize() else {
        return Ok(None);
    };
    let Ok(store_root) = jail.base().canonicalize() else {
        return Err(error(500, "could not resolve store root"));
    };
    if !repo_root.starts_with(&store_root) {
        return Ok(None);
    }
    let Ok(rel_in_repo) = file_path.strip_prefix(&repo_root) else {
        return Ok(None);
    };
    let rel_git_path = rel_in_repo
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");
    Ok(Some((repo_root, rel_git_path)))
}

/// `POST /api/fs/git-base` — read a text file's git baseline (default `HEAD`) when it lives inside
/// a git repository contained within the ADI store. Returns `in_git: false` (200) for non-git files
/// so callers can seamlessly fall back to disk-vs-unsaved diffing.
#[must_use]
pub fn fs_git_base(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsGitBaseRef);
    let git_ref = req
        .git_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("HEAD")
        .to_string();

    if git_ref.starts_with('-')
        || git_ref.contains(':')
        || git_ref.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return error(400, &format!("invalid git ref: {git_ref}"));
    }

    let jail = store_jail(store);
    let norm_path = normalize_rel(&req.path);
    let (repo_root, rel_git_path) = match resolve_store_git_file(&jail, &req.path) {
        Ok(Some(found)) => found,
        Ok(None) => {
            return ok_json(&FsGitBaseContent {
                path: norm_path,
                in_git: false,
                tracked: false,
                git_ref,
                resolved_ref: None,
                content: None,
            });
        }
        Err(resp) => return resp,
    };

    let rev = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args([
            "rev-parse",
            "--short",
            "--verify",
            &format!("{git_ref}^{{commit}}"),
        ])
        .output();
    let resolved_ref = match rev {
        Ok(out) if out.status.success() => {
            let short = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if short.is_empty() { None } else { Some(short) }
        }
        _ => {
            if git_ref == "HEAD" {
                // Brand-new git repo with no commits yet — treat file as untracked/new.
                return ok_json(&FsGitBaseContent {
                    path: norm_path,
                    in_git: true,
                    tracked: false,
                    git_ref,
                    resolved_ref: None,
                    content: Some(String::new()),
                });
            }
            return error(400, &format!("unknown git ref: {git_ref}"));
        }
    };

    let show = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args(["show", &format!("{git_ref}:{rel_git_path}")])
        .output();
    let Ok(show) = show else {
        return error(500, "could not invoke git");
    };
    if !show.status.success() {
        // File did not exist at `git_ref` (untracked or newly added).
        return ok_json(&FsGitBaseContent {
            path: norm_path,
            in_git: true,
            tracked: false,
            git_ref,
            resolved_ref,
            content: Some(String::new()),
        });
    }
    if show.stdout.len() as u64 > MAX_TEXT_BYTES {
        return error(
            413,
            &format!(
                "git base file too large to diff ({} bytes, max {MAX_TEXT_BYTES})",
                show.stdout.len()
            ),
        );
    }
    let content = match String::from_utf8(show.stdout) {
        Ok(text) => text,
        Err(_) => {
            return error(
                400,
                "git base version is binary and cannot be diffed as text",
            );
        }
    };

    ok_json(&FsGitBaseContent {
        path: norm_path,
        in_git: true,
        tracked: true,
        git_ref,
        resolved_ref,
        content: Some(content),
    })
}

/// `POST /api/fs/git-log` — list recent commits touching a jailed file (falling back to repo commits
/// if the file is untracked) so the diff viewer can populate From/To selectors.
#[must_use]
pub fn fs_git_log(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsGitLogRef);
    let limit = req.limit.unwrap_or(30).clamp(1, 100);
    let jail = store_jail(store);
    let norm_path = normalize_rel(&req.path);

    let (repo_root, rel_git_path) = match resolve_store_git_file(&jail, &req.path) {
        Ok(Some(found)) => found,
        Ok(None) => {
            return ok_json(&FsGitLog {
                path: norm_path,
                in_git: false,
                branch: None,
                commits: Vec::new(),
            });
        }
        Err(resp) => return resp,
    };

    let branch = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|b| !b.is_empty() && b != "HEAD");

    let parse_log = |raw: &[u8]| -> Vec<FsGitCommit> {
        String::from_utf8_lossy(raw)
            .lines()
            .filter_map(|line| {
                let mut parts = line.splitn(4, '\x1f');
                let sha = parts.next()?.trim().to_string();
                let short_sha = parts.next()?.trim().to_string();
                let subject = parts.next()?.trim().to_string();
                let date = parts.next()?.trim().to_string();
                if sha.is_empty() || short_sha.is_empty() {
                    return None;
                }
                Some(FsGitCommit {
                    sha,
                    short_sha,
                    subject,
                    date,
                })
            })
            .collect()
    };

    let limit_arg = limit.to_string();
    let file_log = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args([
            "log",
            "-n",
            &limit_arg,
            "--format=%H%x1f%h%x1f%s%x1f%cI",
            "--",
            &rel_git_path,
        ])
        .output();
    let mut commits = match file_log {
        Ok(out) if out.status.success() => parse_log(&out.stdout),
        _ => Vec::new(),
    };

    if commits.is_empty() {
        let repo_log = Command::new("git")
            .arg("-C")
            .arg(&repo_root)
            .args(["log", "-n", &limit_arg, "--format=%H%x1f%h%x1f%s%x1f%cI"])
            .output();
        if let Ok(out) = repo_log
            && out.status.success()
        {
            commits = parse_log(&out.stdout);
        }
    }

    ok_json(&FsGitLog {
        path: norm_path,
        in_git: true,
        branch,
        commits,
    })
}

/// `POST /api/fs/read-binary` — one binary file's raw bytes as base64, read through the store jail.
/// Files over [`MAX_BINARY_BYTES`] are refused.
#[must_use]
pub fn fs_read_binary(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsRef);
    if req.path.trim().is_empty() {
        return error(400, "a file path is required");
    }
    read_binary_content(&store_jail(store), &req.path)
}

/// `POST /api/fs/write-binary` — decode base64 and atomically save one binary file inside the
/// ADI store. Returns the fresh [`FsBinaryContent`] (re-read metadata) so the client updates its
/// size/modified in one round-trip.
#[must_use]
pub fn fs_write_binary(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsWriteBinary);
    let bytes = match base64::engine::general_purpose::STANDARD.decode(req.base64.trim()) {
        Ok(b) => b,
        Err(e) => return error(400, &format!("invalid base64 payload: {e}")),
    };
    if bytes.len() as u64 > MAX_BINARY_BYTES {
        return error(
            413,
            &format!("file too large to save (max {MAX_BINARY_BYTES} bytes)"),
        );
    }
    let jail = store_jail(store);
    if let Err(e) = jail.write(&req.path, &bytes) {
        return Response::from(&e);
    }
    let meta = match jail.metadata(&req.path) {
        Ok(m) => m,
        Err(e) => return Response::from(&e),
    };
    ok_json(&FsBinaryContent {
        path: normalize_rel(&req.path),
        base64: req.base64,
        size: meta.size,
        modified: meta.modified,
    })
}

/// `POST /api/fs/sqlite/tables` — list tables and views of an arbitrary SQLite file inside the
/// ADI store, opened read-only.
#[must_use]
pub fn fs_sqlite_tables(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsSqliteRef);
    if req.path.trim().is_empty() {
        return error(400, "a file path is required");
    }
    let jail = store_jail(store);
    let meta = match jail.metadata(&req.path) {
        Ok(m) => m,
        Err(e) => return Response::from(&e),
    };
    if meta.is_dir {
        return error(400, &format!("not a file: {}", req.path));
    }
    let abs = match jail.resolve_existing_file(&req.path) {
        Ok(p) => p,
        Err(e) => return Response::from(&e),
    };
    let conn = match adi_db::connect_path_readonly(&abs) {
        Ok(c) => c,
        Err(e) => return Response::from(&e),
    };
    match adi_db::tables_on(&conn) {
        Ok(tables) => ok_json(&FsSqliteTables {
            path: normalize_rel(&req.path),
            size: meta.size,
            modified: meta.modified,
            tables: tables
                .into_iter()
                .map(|t| DbTableDto {
                    name: t.name,
                    kind: t.kind,
                    rows: t.rows,
                    columns: t
                        .columns
                        .into_iter()
                        .map(|c| DbColumnDto {
                            name: c.name,
                            decl_type: c.decl_type,
                            notnull: c.notnull,
                            pk: c.pk,
                        })
                        .collect(),
                })
                .collect(),
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/fs/sqlite/schema` — DDL statements for an arbitrary SQLite file inside the ADI store.
#[must_use]
pub fn fs_sqlite_schema(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsSqliteRef);
    if req.path.trim().is_empty() {
        return error(400, "a file path is required");
    }
    let jail = store_jail(store);
    let abs = match jail.resolve_existing_file(&req.path) {
        Ok(p) => p,
        Err(e) => return Response::from(&e),
    };
    let conn = match adi_db::connect_path_readonly(&abs) {
        Ok(c) => c,
        Err(e) => return Response::from(&e),
    };
    let table = clean(req.table);
    match adi_db::schema_on(&conn, table.as_deref()) {
        Ok(schema) => ok_json(&FsSqliteSchema {
            path: normalize_rel(&req.path),
            schema,
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/fs/sqlite/query` — run a read-only SQL query against an arbitrary SQLite file
/// inside the ADI store.
#[must_use]
pub fn fs_sqlite_query(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsSqliteQuery);
    let jail = store_jail(store);
    let abs = match jail.resolve_existing_file(&req.path) {
        Ok(p) => p,
        Err(e) => return Response::from(&e),
    };
    let conn = match adi_db::connect_path_readonly(&abs) {
        Ok(c) => c,
        Err(e) => return Response::from(&e),
    };
    match adi_db::query_on_json(&conn, &req.sql, &req.params) {
        Ok(result) => ok_json(&DbQueryResult {
            columns: result.columns,
            rows: result.rows,
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/fs/sqlite/exec` — run a write/DDL statement against an arbitrary SQLite file
/// inside the ADI store.
#[must_use]
pub fn fs_sqlite_exec(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FsSqliteQuery);
    let jail = store_jail(store);
    let abs = match jail.resolve_existing_file(&req.path) {
        Ok(p) => p,
        Err(e) => return Response::from(&e),
    };
    let conn = match adi_db::connect_path(&abs) {
        Ok(c) => c,
        Err(e) => return Response::from(&e),
    };
    match adi_db::exec_on_json(&conn, &req.sql, &req.params) {
        Ok(result) => ok_json(&DbExecResult {
            changes: result.changes,
            last_insert_rowid: result.last_insert_rowid,
        }),
        Err(e) => Response::from(&e),
    }
}

/// Read `rel` as raw bytes encoded to base64, enforcing the [`MAX_BINARY_BYTES`] cap.
fn read_binary_content(jail: &Jail, rel: &str) -> Response {
    let meta = match jail.metadata(rel) {
        Ok(meta) => meta,
        Err(e) => return Response::from(&e),
    };
    if meta.is_dir {
        return error(400, &format!("not a file: {rel}"));
    }
    if meta.size > MAX_BINARY_BYTES {
        return error(
            413,
            &format!(
                "file too large to open ({} bytes, max {MAX_BINARY_BYTES})",
                meta.size
            ),
        );
    }
    match jail.read(rel) {
        Ok(bytes) => ok_json(&FsBinaryContent {
            path: normalize_rel(rel),
            base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
            size: meta.size,
            modified: meta.modified,
        }),
        Err(e) => Response::from(&e),
    }
}

/// Read `rel` as text and shape an [`FsContent`], enforcing the [`MAX_TEXT_BYTES`] cap.
fn read_content(jail: &Jail, rel: &str) -> Response {
    let meta = match jail.metadata(rel) {
        Ok(meta) => meta,
        Err(e) => return Response::from(&e),
    };
    if meta.is_dir {
        return error(400, &format!("not a file: {rel}"));
    }
    if meta.size > MAX_TEXT_BYTES {
        return error(
            413,
            &format!(
                "file too large to edit ({} bytes, max {MAX_TEXT_BYTES})",
                meta.size
            ),
        );
    }
    match jail.read_to_string(rel) {
        Ok(content) => ok_json(&FsContent {
            path: normalize_rel(rel),
            content,
            size: meta.size,
            modified: meta.modified,
        }),
        Err(e) => Response::from(&e),
    }
}

/// The jail rooted at the ADI store (`~/.adi/mono`, honoring `$ADI_DIR`). Taken from the same
/// [`adi_config`] store the rest of the API reads, so an alternate install stays consistent.
fn store_jail(store: &Projects) -> Jail {
    Jail::new(store.config().root().to_path_buf())
}

impl FromBody for FsRef {
    const EXPECTED: &'static str = "expected JSON body { \"path\"?: \"…\" }";

    // An empty body means the root — the panel's first load sends nothing to browse yet.
    fn on_empty() -> Option<Self> {
        Some(Self::default())
    }
}

impl FromBody for FsWrite {
    const EXPECTED: &'static str = "expected JSON body { \"path\": \"…\", \"content\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.path.trim().is_empty()
    }
}

impl FromBody for FsCreate {
    const EXPECTED: &'static str =
        "expected JSON body { \"path\": \"…\", \"kind\": \"file\" | \"dir\" }";

    fn is_complete(&self) -> bool {
        !self.path.trim().is_empty()
    }
}

impl FromBody for FsGitBaseRef {
    const EXPECTED: &'static str = "expected JSON body { \"path\": \"…\", \"git_ref\"?: \"HEAD\" }";

    fn is_complete(&self) -> bool {
        !self.path.trim().is_empty()
    }
}

impl FromBody for FsGitLogRef {
    const EXPECTED: &'static str = "expected JSON body { \"path\": \"…\", \"limit\"?: 30 }";

    fn is_complete(&self) -> bool {
        !self.path.trim().is_empty()
    }
}

impl FromBody for FsWriteBinary {
    const EXPECTED: &'static str = "expected JSON body { \"path\": \"…\", \"base64\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.path.trim().is_empty()
    }
}

impl FromBody for FsSqliteRef {
    const EXPECTED: &'static str = "expected JSON body { \"path\": \"…\", \"table\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.path.trim().is_empty()
    }
}

impl FromBody for FsSqliteQuery {
    const EXPECTED: &'static str =
        "expected JSON body { \"path\": \"…\", \"sql\": \"…\", \"params\"?: […] }";

    fn is_complete(&self) -> bool {
        !self.path.trim().is_empty() && !self.sql.trim().is_empty()
    }
}
