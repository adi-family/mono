use std::fmt::Write as _;
use std::path::{Component, Path};
use std::sync::{Mutex, PoisonError};

use adi_fs::Error as FsError;
use adi_fs::{Jail, Metadata};
use adi_projects::Projects;
use sha2::{Digest, Sha256};

use crate::types::{DirListing, FileContent, FileEntry, FilesRef, WriteFile};

use super::fs::MAX_BINARY_BYTES;
use super::response::{FromBody, Response, error, ok_json};

/// The largest text file we'll read into the editor or accept on a write. Keeps a single
/// response/request bounded (project files here are configs — small); a larger file is
/// refused rather than truncated. Comfortably under the server's 1 MiB request-body cap.
pub(crate) const MAX_TEXT_BYTES: u64 = 512 * 1024;

/// `POST /api/projects/files` — list a directory inside a project's own directory, confined to
/// it by the [`adi_fs`] jail (no `..`, no absolute paths, no symlink escape). `path` is relative
/// to the project root (`""` is the root).
#[must_use]
pub fn list_files(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FilesRef);
    let jail = match project_jail(store, &req.id) {
        Ok(jail) => jail,
        Err(resp) => return resp,
    };
    match jail.list(&req.path) {
        Ok(entries) => {
            let path = normalize_rel(&req.path);
            let parent = parent_rel(&path);
            ok_json(&DirListing {
                id: req.id,
                path,
                parent,
                entries: entries.into_iter().map(file_entry).collect(),
            })
        }
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/projects/file/read` — read one text file inside a project's directory. Binary
/// files and files over [`MAX_TEXT_BYTES`] are refused rather than returned.
#[must_use]
pub fn read_file(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, FilesRef);
    let jail = match project_jail(store, &req.id) {
        Ok(jail) => jail,
        Err(resp) => return resp,
    };
    read_file_content(&jail, &req.id, &req.path)
}

/// `POST /api/projects/file/write` — atomically save one text file inside a project's directory,
/// creating any missing parents within it. Returns the [`FileContent`] as saved, so the client
/// updates its size/modified/version in one round-trip. Answers a 409, and changes nothing, when
/// the file no longer is the [`WriteFile::base_version`] that the request names.
#[must_use]
pub fn write_file(store: &Projects, body: &[u8]) -> Response {
    let req = require!(body, WriteFile);
    if req.content.len() as u64 > MAX_TEXT_BYTES {
        return error(
            413,
            &format!("file too large to save (max {MAX_TEXT_BYTES} bytes)"),
        );
    }
    let jail = match project_jail(store, &req.id) {
        Ok(jail) => jail,
        Err(resp) => return resp,
    };
    let content = req.content.as_bytes();
    match save(&jail, &req.path, content, req.base_version.as_deref()) {
        Ok(saved) => ok_json(&FileContent {
            id: req.id,
            path: normalize_rel(&req.path),
            content: req.content,
            size: saved.meta.size,
            modified: saved.meta.modified,
            version: Some(saved.version),
        }),
        Err(refused) => refused,
    }
}

/// What tells one content of a file from another: `sha256(bytes)` as lowercase hex. Size and time
/// would not do, because the time is in whole seconds.
pub(super) fn version_of(bytes: &[u8]) -> String {
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// What a [`save`] left on disk.
#[derive(Debug)]
pub(super) struct Saved {
    pub(super) meta: Metadata,
    /// Of the bytes that were saved, not of the file read again. By then another program may have
    /// written to it, and with the version of that the caller's next save would replace it unseen.
    pub(super) version: String,
}

/// Held by a save while it compares and writes, so that of two that start from one version the
/// second finds what the first wrote. It covers every file, because one can be reached through
/// both browsers and by more than one path.
static SAVES: Mutex<()> = Mutex::new(());

/// Write `bytes` to the file at `rel`. If the caller says in `base` which version it started from,
/// only while the file has it: see [`WriteFile::base_version`].
pub(super) fn save(
    jail: &Jail,
    rel: &str,
    bytes: &[u8],
    base: Option<&str>,
) -> Result<Saved, Response> {
    // Before the lock, to keep the time between the comparison and the write short.
    let version = version_of(bytes);
    let _turn = SAVES.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(base) = base {
        check_base(jail, rel, base, &version)?;
    }
    jail.write(rel, bytes).map_err(|e| Response::from(&e))?;
    let meta = jail.metadata(rel).map_err(|e| Response::from(&e))?;
    Ok(Saved { meta, version })
}

/// The 409 for a save that started from `base` when the file at `rel` has another version by now.
///
/// The version that is being saved is no conflict. The file has it when a save landed and its
/// answer got lost on the way, and the caller tries again.
fn check_base(jail: &Jail, rel: &str, base: &str, saving: &str) -> Result<(), Response> {
    let refused = |what: &str| {
        let message = format!("{rel} {what} since it was opened, so it was not saved");
        error(409, &message)
    };
    let failed = |e: FsError| match e {
        FsError::NotFound(_) => refused("was moved or deleted"),
        e => Response::from(&e),
    };
    let meta = jail.metadata(rel).map_err(failed)?;
    // No read answers the version of anything else, and hashing it could take any time.
    if meta.is_file && meta.size <= MAX_BINARY_BYTES {
        let found = version_of(&jail.read(rel).map_err(failed)?);
        if found == base || found == saving {
            return Ok(());
        }
    }
    Err(refused("changed on disk"))
}

/// Read `rel` as text and shape a [`FileContent`], enforcing the [`MAX_TEXT_BYTES`] cap.
pub(crate) fn read_file_content(jail: &Jail, id: &str, rel: &str) -> Response {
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
        Ok(content) => ok_json(&FileContent {
            id: id.to_string(),
            path: normalize_rel(rel),
            version: Some(version_of(content.as_bytes())),
            content,
            size: meta.size,
            modified: meta.modified,
        }),
        Err(e) => Response::from(&e),
    }
}

/// Build a jail rooted at a *registered* project's directory. A path with an unsafe id is a
/// 400; an unregistered id is a 404 (mirroring [`project_detail`]); a store failure is a 500.
fn project_jail(store: &Projects, id: &str) -> Result<Jail, Response> {
    // Only registered projects are browsable — same existence gate as the detail view.
    match store.get(id) {
        Ok(Some(_)) => {}
        Ok(None) => return Err(error(404, &format!("no such project: {id}"))),
        Err(e) => return Err(Response::from(&e)),
    }
    let dir = store.project_dir(id).map_err(|e| Response::from(&e))?;
    Ok(Jail::new(dir))
}

// Map a jail [`FsError`] to an HTTP status: an escape/`not-a-file` is a 400, a missing path a
// 404, a taken path a 409, a non-UTF-8 (binary) file a 415, and any other I/O error a 500.
impl From<&FsError> for Response {
    fn from(e: &FsError) -> Self {
        let status = match e {
            FsError::Escape(_) | FsError::NotAFile(_) => 400,
            FsError::NotFound(_) => 404,
            FsError::AlreadyExists(_) => 409,
            FsError::NotText(_) => 415,
            FsError::Io { .. } => 500,
        };
        error(status, &e.to_string())
    }
}

/// Flatten an [`adi_fs::Entry`] into its wire [`FileEntry`] DTO.
pub(crate) fn file_entry(entry: adi_fs::Entry) -> FileEntry {
    FileEntry {
        name: entry.name,
        is_dir: entry.is_dir,
        is_symlink: entry.is_symlink,
        size: entry.size,
        modified: entry.modified,
    }
}

/// Normalize a jailed relative path to a clean display form: keep only real segments joined by
/// `/`, dropping `.` and redundant separators. `..`/absolute paths never reach here (the jail
/// rejects them first). The project root is the empty string.
pub(crate) fn normalize_rel(rel: &str) -> String {
    Path::new(rel)
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// The parent of a normalized relative path: `None` at the root, else the path with its last
/// segment removed (a top-level entry's parent is the root, `""`).
pub(crate) fn parent_rel(norm: &str) -> Option<String> {
    if norm.is_empty() {
        return None;
    }
    match norm.rsplit_once('/') {
        Some((head, _)) => Some(head.to_string()),
        None => Some(String::new()),
    }
}

impl FromBody for FilesRef {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\", \"path\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for WriteFile {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\", \"path\": \"…\", \"content\": \"…\", \
         \"base_version\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty() && !self.path.trim().is_empty()
    }
}

// MARK: workspaces & project hooks — working copies created by the script files under
// <project>/.adi/hooks, registered in <project>/.adi/workspaces.toml. All routes live
// under /api/projects/… (never /api/hooks/*, which is the triggers webhook URL space).

#[cfg(test)]
mod tests {
    use std::sync::Barrier;

    use super::*;

    /// A directory in which `notes.md` says `one`, and the version of that.
    fn notes() -> (tempfile::TempDir, Jail, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let jail = Jail::new(dir.path());
        jail.write("notes.md", b"one").expect("write notes.md");
        (dir, jail, version_of(b"one"))
    }

    /// Two tabs, or the pages of two people, with the same file open.
    #[test]
    fn of_saves_at_once_that_start_from_one_version_only_one_lands() {
        let (_dir, jail, _) = notes();
        for round in 0..100 {
            let base = version_of(&jail.read("notes.md").expect("read"));
            let texts: Vec<String> = (0..4).map(|tab| format!("{round} by {tab}")).collect();
            let start = Barrier::new(texts.len());
            let (jail, base, start) = (&jail, &base, &start);
            let landed: Vec<&String> = std::thread::scope(|scope| {
                let tabs: Vec<_> = texts
                    .iter()
                    .map(|text| {
                        scope.spawn(move || {
                            start.wait();
                            match save(jail, "notes.md", text.as_bytes(), Some(base)) {
                                Ok(_) => Some(text),
                                Err(refused) => {
                                    assert_eq!(refused.status, 409, "{}", refused.body);
                                    None
                                }
                            }
                        })
                    })
                    .collect();
                tabs.into_iter()
                    .filter_map(|tab| tab.join().expect("join"))
                    .collect()
            });
            assert_eq!(landed.len(), 1, "{landed:?}");
            assert_eq!(&jail.read_to_string("notes.md").expect("read"), landed[0]);
        }
    }

    /// The answer to a save can get lost, and then whoever sent it sends it again.
    #[test]
    fn a_save_that_landed_can_be_sent_again() {
        let (_dir, jail, base) = notes();
        let send = || save(&jail, "notes.md", b"two", Some(&base));
        let first = send().expect("save");
        assert_eq!(send().expect("save again").version, first.version);

        jail.write("notes.md", b"three")
            .expect("write as an agent does");
        assert_eq!(send().expect_err("replaces another version").status, 409);
        assert_eq!(jail.read_to_string("notes.md").expect("read"), "three");
    }

    #[test]
    fn a_save_leaves_what_took_the_place_of_its_file() {
        let (dir, jail, base) = notes();
        let path = dir.path().join("notes.md");
        std::fs::remove_file(&path).expect("remove notes.md");
        std::fs::create_dir(&path).expect("put a directory there");
        let refused = save(&jail, "notes.md", b"two", Some(&base)).expect_err("a directory");
        assert_eq!(refused.status, 409, "{}", refused.body);
        assert!(path.is_dir());
    }

    /// Reading one to compare it would hold up every other save.
    #[test]
    fn a_save_over_a_file_too_large_to_have_been_opened_is_refused_unread() {
        let (dir, jail, _) = notes();
        let size = MAX_BINARY_BYTES + 1;
        std::fs::File::create(dir.path().join("notes.md"))
            .and_then(|file| file.set_len(size))
            .expect("make notes.md too large");
        let base = version_of(&vec![0; usize::try_from(size).expect("size")]);
        let refused = save(&jail, "notes.md", b"two", Some(&base)).expect_err("too large");
        assert_eq!(refused.status, 409, "{}", refused.body);
        assert_eq!(jail.metadata("notes.md").expect("metadata").size, size);
    }

    #[test]
    fn a_version_does_not_let_a_save_out_of_its_directory() {
        let (dir, jail, base) = notes();
        let inner = Jail::new(dir.path().join("sub"));
        jail.create_dir("sub").expect("create sub");
        let refused = save(&inner, "../notes.md", b"two", Some(&base)).expect_err("escapes");
        assert_eq!(refused.status, 400, "{}", refused.body);
        assert_eq!(jail.read_to_string("notes.md").expect("read"), "one");
    }
}
