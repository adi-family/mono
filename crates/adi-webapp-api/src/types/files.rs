use serde::{Deserialize, Serialize};

use super::*;

// ---- files (a project's own directory, browsed through an isolated jail) --------------

/// One entry in a project directory [`DirListing`]: a file or subdirectory with lightweight
/// stats. `is_dir` follows a symlink (it describes the target); `is_symlink` flags a link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
    /// The entry's name — a single path segment (join it onto the listing's `path`).
    pub name: String,
    /// Whether the entry is (or points at) a directory.
    pub is_dir: bool,
    /// Whether the entry itself is a symbolic link.
    #[serde(default)]
    pub is_symlink: bool,
    /// The file size in bytes (0 for directories).
    pub size: u64,
    /// Last-modified time as Unix epoch seconds, when the platform reports it.
    #[serde(default)]
    pub modified: Option<u64>,
}

/// Request body for browsing/reading within a project's directory — `POST /api/projects/files`
/// and `/api/projects/file/read`. `path` is relative to the project root (`""` is the root);
/// it may never climb out of it (`..`, absolute paths, and symlink escapes are refused).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FilesRef {
    /// The project id (its directory under `~/.adi/mono/projects`).
    pub id: String,
    /// The path within the project, relative to its root.
    #[serde(default)]
    pub path: String,
}

/// `POST /api/projects/files` — a directory listing within a project's own directory, browsed
/// through the isolated [`adi_fs`] jail so nothing outside the project is reachable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirListing {
    /// The project id this listing belongs to.
    pub id: String,
    /// The listed directory, relative to the project root (`""` is the root).
    pub path: String,
    /// The parent directory (relative to the project root), or `None` at the root — so the UI
    /// can offer an "up" control without re-deriving it.
    #[serde(default)]
    pub parent: Option<String>,
    /// The directory's entries, sorted directories-first then case-insensitively by name.
    pub entries: Vec<FileEntry>,
}

/// `POST /api/projects/file/read` — one text file's contents, read through the project jail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileContent {
    /// The project id the file belongs to.
    pub id: String,
    /// The file path, relative to the project root.
    pub path: String,
    /// The file's UTF-8 text (binary files are rejected rather than returned here).
    pub content: String,
    /// The file size in bytes.
    pub size: u64,
    /// Last-modified time as Unix epoch seconds, when the platform reports it.
    #[serde(default)]
    pub modified: Option<u64>,
    /// Which content this is, for [`WriteFile::base_version`]. A hash of the file's bytes; `None`
    /// from a server too old to answer one.
    #[serde(default)]
    pub version: Option<String>,
}

/// Request body for saving a file — `POST /api/projects/file/write`. Writes are atomic and
/// create any missing parent directories within the project. Same jail rules as [`FilesRef`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteFile {
    /// The project id the file belongs to.
    pub id: String,
    /// The file path to write, relative to the project root.
    pub path: String,
    /// The new UTF-8 text contents.
    pub content: String,
    /// The `version` that the new contents were made from. When the file has another one by now, or
    /// is gone, the save is a 409 and changes nothing. Without it, whatever is there is replaced.
    ///
    /// A file that already has the new contents is no conflict, so that a save whose answer got
    /// lost can be sent again. No lock keeps other programs out: what one of them writes in the
    /// milliseconds between the comparison and the write is still replaced.
    #[serde(default)]
    pub base_version: Option<String>,
}

// ---- the ADI store browser (~/.adi/mono, jailed) ---------------------------------------

/// Request body for the store browser — `POST /api/fs/list` and `/api/fs/read`. `path` is
/// relative to the store root (`~/.adi/mono`); `""` is the root itself. The same [`adi_fs`]
/// jail rules as the project browser apply, so nothing outside the store is reachable.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsRef {
    /// The path within the store, relative to its root.
    #[serde(default)]
    pub path: String,
}

/// `POST /api/fs/list` — a directory listing within the ADI store, browsed through the
/// isolated [`adi_fs`] jail rooted at `~/.adi/mono`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsListing {
    /// The listed directory, relative to the store root (`""` is the root).
    pub path: String,
    /// The parent directory, or `None` at the root — so the UI can offer an "up" control
    /// without re-deriving it.
    #[serde(default)]
    pub parent: Option<String>,
    /// The directory's entries, sorted directories-first then case-insensitively by name.
    pub entries: Vec<FileEntry>,
}

/// `POST /api/fs/read` — one text file's contents, read through the store jail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsContent {
    /// The file path, relative to the store root.
    pub path: String,
    /// The file's UTF-8 text (binary files are rejected rather than returned here).
    pub content: String,
    /// The file size in bytes.
    pub size: u64,
    /// Last-modified time as Unix epoch seconds, when the platform reports it.
    #[serde(default)]
    pub modified: Option<u64>,
    /// Which content this is, for [`FsWrite::base_version`]; see [`FileContent::version`].
    #[serde(default)]
    pub version: Option<String>,
}

/// Request body for `POST /api/fs/git-base` — fetch a text file's contents at a git ref (default
/// `HEAD`) inside a git repository contained within the ADI store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsGitBaseRef {
    /// The file path, relative to the store root.
    pub path: String,
    /// Optional git revision (e.g. `"HEAD"`, `"HEAD~1"`, `"main"`, or a commit SHA). Defaults to `"HEAD"`.
    #[serde(default)]
    pub git_ref: Option<String>,
}

/// `POST /api/fs/git-base` — git baseline contents for diffing a single store file against git.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsGitBaseContent {
    /// The file path, relative to the store root.
    pub path: String,
    /// Whether the file lives inside a git repository within the ADI store.
    pub in_git: bool,
    /// Whether the file existed at `git_ref` (false for untracked / newly added files).
    pub tracked: bool,
    /// The git ref requested (e.g. `"HEAD"`).
    pub git_ref: String,
    /// Short commit hash that `git_ref` resolved to, when available.
    #[serde(default)]
    pub resolved_ref: Option<String>,
    /// UTF-8 file contents at `git_ref` (`Some("")` when untracked, `None` when not in git).
    #[serde(default)]
    pub content: Option<String>,
}

/// Request body for `POST /api/fs/git-log` — list recent git commits for a file in the store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsGitLogRef {
    /// The file path, relative to the store root.
    pub path: String,
    /// Maximum number of commits to return (default 30, capped at 100).
    #[serde(default)]
    pub limit: Option<u32>,
}

/// One commit summary returned by `POST /api/fs/git-log`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsGitCommit {
    /// Full 40-character commit SHA.
    pub sha: String,
    /// Abbreviated commit SHA.
    pub short_sha: String,
    /// First line of the commit message.
    pub subject: String,
    /// Committer ISO-8601 timestamp.
    pub date: String,
}

/// `POST /api/fs/git-log` — recent commits for a file (or its repo) so the UI can pick From/To refs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsGitLog {
    /// The file path, relative to the store root.
    pub path: String,
    /// Whether the file lives inside a git repository within the ADI store.
    pub in_git: bool,
    /// Current branch name, when on a branch (omitted in detached HEAD).
    #[serde(default)]
    pub branch: Option<String>,
    /// Commits ordered newest-first.
    #[serde(default)]
    pub commits: Vec<FsGitCommit>,
}

/// Request body for saving a file in the store — `POST /api/fs/write`. Writes are atomic and
/// create any missing parent directories within the store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsWrite {
    /// The file path to write, relative to the store root.
    pub path: String,
    /// The new UTF-8 text contents.
    pub content: String,
    /// The `version` that the new contents were made from; see [`WriteFile::base_version`].
    #[serde(default)]
    pub base_version: Option<String>,
}

/// `POST /api/fs/create` — create one empty file or directory within the ADI store. Creates
/// never clobber; an existing path is a 409 rather than an overwrite.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsCreate {
    /// The path to create, relative to the store root.
    pub path: String,
    /// What to create: `"dir"` for a directory, anything else (`"file"`) for an empty file.
    pub kind: String,
}

/// `POST /api/fs/read-binary` — one binary file's raw bytes as base64, read through the store jail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsBinaryContent {
    /// The file path, relative to the store root.
    pub path: String,
    /// Standard base64-encoded file bytes.
    pub base64: String,
    /// The file size in bytes.
    pub size: u64,
    /// Last-modified time as Unix epoch seconds, when the platform reports it.
    #[serde(default)]
    pub modified: Option<u64>,
    /// Which content this is, for [`FsWriteBinary::base_version`]; see [`FileContent::version`].
    #[serde(default)]
    pub version: Option<String>,
}

/// Request body for `POST /api/fs/write-binary` — atomically save base64-encoded binary bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsWriteBinary {
    /// The file path to write, relative to the store root.
    pub path: String,
    /// Standard base64-encoded file bytes.
    pub base64: String,
    /// The `version` that the new contents were made from; see [`WriteFile::base_version`].
    #[serde(default)]
    pub base_version: Option<String>,
}

/// Request body for `POST /api/fs/sqlite/tables` and `POST /api/fs/sqlite/schema`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsSqliteRef {
    /// The SQLite file path, relative to the store root.
    #[serde(default)]
    pub path: String,
    /// Optional table name filter (used by `/schema`).
    #[serde(default)]
    pub table: Option<String>,
}

/// `POST /api/fs/sqlite/tables` — tables/views of an arbitrary jailed SQLite file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsSqliteTables {
    /// The SQLite file path, relative to the store root.
    pub path: String,
    /// The file size in bytes.
    pub size: u64,
    /// Last-modified time as Unix epoch seconds, when the platform reports it.
    #[serde(default)]
    pub modified: Option<u64>,
    /// Tables and views with their columns and live row counts.
    pub tables: Vec<DbTableDto>,
}

/// `POST /api/fs/sqlite/schema` — DDL statements of an arbitrary jailed SQLite file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsSqliteSchema {
    /// The SQLite file path, relative to the store root.
    pub path: String,
    /// Semicolon-separated `CREATE` statements.
    pub schema: String,
}

/// Request body for `POST /api/fs/sqlite/query` and `POST /api/fs/sqlite/exec`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct FsSqliteQuery {
    /// The SQLite file path, relative to the store root.
    #[serde(default)]
    pub path: String,
    /// The SQL statement (or batch, when `params` is empty on `/exec`).
    #[serde(default)]
    pub sql: String,
    /// Optional positional JSON-typed bind parameters (`?1`, `?2`, ...).
    #[serde(default)]
    pub params: Vec<serde_json::Value>,
}

// ---- project workspaces & hooks (script files under <project>/.adi/hooks + the
// ---- .adi/workspaces.toml registry) ---------------------------------------------------

/// One project hook file (`.adi/hooks/<name>`) decorated with its last-run status, which is
/// derived from the exit marker its runner appends to `.adi/hooks/logs/<name>.log`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectHookDto {
    /// The hook's name — its file name under `.adi/hooks/` (also its editable path in the
    /// project file browser).
    pub name: String,
    /// The script's size in bytes.
    pub size: u64,
    /// The script's mtime as Unix epoch seconds.
    #[serde(default)]
    pub modified: Option<u64>,
    /// The most recent run: `never` | `running` | `ok` | `failed`.
    pub status: String,
    /// The finished run's exit code (`0` for `ok`), or `None` while running / never ran.
    #[serde(default)]
    pub exit_code: Option<i32>,
    /// When the hook last ran, as Unix epoch seconds (the log's mtime).
    #[serde(default)]
    pub last_run_at: Option<u64>,
}

/// One registered workspace (a working copy the project owns) with its live status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceDto {
    pub name: String,
    /// The workspace's absolute directory.
    pub path: String,
    /// How it came to be: `init` | `workspace` (hook-created) | `local` (linked as-is).
    pub kind: String,
    /// Live status: `local` | `creating` (hook run alive) | `ready` | `failed`.
    pub status: String,
    /// The creating hook run's pid (`None` for local links).
    #[serde(default)]
    pub pid: Option<u32>,
    /// The hook that created it (`None` for local links).
    #[serde(default)]
    pub hook: Option<String>,
    pub created_at: u64,
    /// Whether this is the primary workspace — the first hook-created one, which later
    /// `workspace`-hook runs use as their working directory.
    #[serde(default)]
    pub primary: bool,
}

/// `POST /api/projects/workspaces` — a project's workspaces and hooks in one snapshot. Every
/// mutation endpoint in this family returns a fresh one, so the client refreshes from one
/// round-trip. `next_hook` names the lifecycle hook the next hook-backed create would run
/// (`init` while none exists, `workspace` afterwards).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspacesState {
    pub id: String,
    pub workspaces: Vec<WorkspaceDto>,
    pub hooks: Vec<ProjectHookDto>,
    pub next_hook: String,
    #[serde(default)]
    pub has_init_hook: bool,
    #[serde(default)]
    pub has_workspace_hook: bool,
}

/// Request body naming a project — `POST /api/projects/workspaces`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspacesRef {
    pub id: String,
}

/// Request body for `POST /api/projects/workspaces/create`. Without `path` the workspace is
/// created at `<project>/workspaces/<name>`; with `local` the (absolute) path is linked
/// as-is and no hook runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewWorkspace {
    pub id: String,
    pub name: String,
    /// An absolute directory to use instead of the default location.
    #[serde(default)]
    pub path: Option<String>,
    /// Link an existing directory as-is — run no hook.
    #[serde(default)]
    pub local: bool,
}

/// Request body naming a workspace — `POST /api/projects/workspaces/remove`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceRef {
    pub id: String,
    pub name: String,
}

/// Request body naming a project hook — `POST /api/projects/hook/run` and `/hook/log`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectHookRef {
    pub id: String,
    pub name: String,
}

/// Request body for `POST /api/projects/hook/create` — materialize a hook file from a
/// template (`init` | `workspace` | `blank`, the default). Refused when the file exists;
/// edits go through the project file browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewProjectHook {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub template: Option<String>,
}

/// `POST /api/projects/workspaces/create` — a human-readable message (which hook ran, its
/// pid) plus the fresh state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceCreateResult {
    pub message: String,
    pub state: WorkspacesState,
}

/// `POST /api/projects/hook/run` — the manual-run outcome: the spawned pid plus fresh state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectHookRunResult {
    pub message: String,
    pub state: WorkspacesState,
}

/// Request body naming a workspace terminal — `POST /api/projects/workspaces/terminal/open`,
/// `/peek`, and `/kill`. `name` is the workspace name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceTermRef {
    pub id: String,
    pub name: String,
}

/// Request body for `POST /api/projects/workspaces/terminal/send` — type `text` literally
/// into the terminal, then press `key` (a key name). Either part may be empty.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceTermKeys {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub key: String,
}

/// A workspace terminal snapshot: whether its pty session is live and the visible pane text —
/// the workspace twin of `AgentPeek`, polled by the live view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceTerm {
    pub id: String,
    pub name: String,
    /// Whether the terminal's pty session is live; `output` is empty when it isn't.
    pub running: bool,
    /// The visible pane text (trailing whitespace trimmed).
    #[serde(default)]
    pub output: String,
    /// A pty session has no external attach command — it is viewed only in the control panel —
    /// so this is always empty. Kept for wire compatibility.
    #[serde(default)]
    pub attach: String,
}

/// `POST /api/projects/hook/log` — the tail of a hook's most recent run log. `ran` is false
/// (with an empty `output`) when the hook never ran.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectHookLog {
    pub id: String,
    pub name: String,
    pub ran: bool,
    #[serde(default)]
    pub output: String,
    /// The most recent run: `never` | `running` | `ok` | `failed`.
    pub status: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub ran_at: Option<u64>,
}
