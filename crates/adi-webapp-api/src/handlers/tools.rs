//! `GET /api/tools` and its mutations — user CLIs under `~/.adi/mono/tools`, run by agents.
//!
//! A tool is a small sh/ts script that is either **owned** (its code lives in the store) or
//! **linked** (a manifest pointing at an existing file). Each active tool is exposed as a
//! `tools/.bin/<name>` shim (see [`adi_tools`]); creating, editing, archiving, or removing a tool
//! regenerates those shims, so an agent with that `.bin` on its PATH always sees the live set.

use adi_projects::Projects;
use adi_tools::Error as ToolStoreError;
use adi_tools::{Tool, Tools};

use crate::types::{
    LinkTool, NewTool, RunTool, ToolDto, ToolRef, ToolRunResult, ToolScript, ToolUi, ToolsState,
    WriteToolScript, WriteToolUi,
};

use super::response::{FromBody, Response, error, mutate, ok_json};

/// The largest script we'll accept on a write — the same bound the project file editor uses.
/// Comfortably under the server's 1 MiB request-body cap; a larger script is refused, not truncated.
const MAX_SCRIPT_BYTES: usize = 512 * 1024;

/// `GET /api/tools` — every registered tool plus the `.bin` directory. Each mutation endpoint
/// below returns a fresh [`ToolsState`], so the client refreshes from one round-trip.
#[must_use]
pub fn tools(store: &Tools) -> Response {
    match store.list() {
        Ok(list) => ok_json(&ToolsState {
            tools: list.into_iter().map(tool_dto).collect(),
            bin_dir: store.bin_dir().display().to_string(),
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/tools/create` — register an owned tool (writes its script), then report the fresh list.
#[must_use]
pub fn create_tool(store: &Tools, body: &[u8]) -> Response {
    mutate(
        body,
        |req: NewTool| {
            store.create_file(
                req.name.trim(),
                req.description,
                &req.runtime,
                req.project,
                req.content,
            )
        },
        || tools(store),
    )
}

/// `POST /api/tools/link` — register a tool that links an existing file, then report the fresh list.
#[must_use]
pub fn link_tool(store: &Tools, body: &[u8]) -> Response {
    mutate(
        body,
        |req: LinkTool| {
            store.link(
                req.path.trim(),
                req.name,
                req.runtime,
                req.description,
                req.project,
            )
        },
        || tools(store),
    )
}

/// `POST /api/tools/archive` — archive a tool (soft delete; drops its `.bin` shim).
#[must_use]
pub fn archive_tool(store: &Tools, body: &[u8]) -> Response {
    mutate(
        body,
        |req: ToolRef| store.archive(req.id.trim()),
        || tools(store),
    )
}

/// `POST /api/tools/unarchive` — restore an archived tool (re-creates its `.bin` shim).
#[must_use]
pub fn unarchive_tool(store: &Tools, body: &[u8]) -> Response {
    mutate(
        body,
        |req: ToolRef| store.unarchive(req.id.trim()),
        || tools(store),
    )
}

/// `POST /api/tools/remove` — permanently delete a tool (a linked target is never touched).
#[must_use]
pub fn remove_tool(store: &Tools, body: &[u8]) -> Response {
    mutate(
        body,
        |req: ToolRef| store.remove(req.id.trim()),
        || tools(store),
    )
}

/// `POST /api/tools/script/read` — a tool's script text (owned file, or linked target).
#[must_use]
pub fn read_tool_script(store: &Tools, body: &[u8]) -> Response {
    let req = require!(body, ToolRef);
    script_response(store, req.id.trim())
}

/// `POST /api/tools/script/write` — overwrite a tool's script, then re-read it so the response
/// carries the authoritative content after the write.
#[must_use]
pub fn write_tool_script(store: &Tools, body: &[u8]) -> Response {
    let req = require!(body, WriteToolScript);
    if req.content.len() > MAX_SCRIPT_BYTES {
        return error(
            413,
            &format!("script too large to save (max {MAX_SCRIPT_BYTES} bytes)"),
        );
    }
    if let Err(e) = store.write_script(req.id.trim(), &req.content) {
        return Response::from(&e);
    }
    script_response(store, req.id.trim())
}

/// The largest `ui.html` snippet template we'll accept on a write (1 MiB).
const MAX_UI_BYTES: usize = 1024 * 1024;

/// `POST /api/tools/ui/read` — read a tool's optional `ui.html` snippet template.
#[must_use]
pub fn read_tool_ui(store: &Tools, body: &[u8]) -> Response {
    let req = require!(body, ToolRef);
    ui_response(store, req.id.trim())
}

/// `POST /api/tools/ui/write` — save or clear (when blank) a tool's `ui.html` snippet template.
#[must_use]
pub fn write_tool_ui(store: &Tools, body: &[u8]) -> Response {
    let req = require!(body, WriteToolUi);
    if req.content.len() > MAX_UI_BYTES {
        return error(
            413,
            &format!("UI snippet too large to save (max {MAX_UI_BYTES} bytes)"),
        );
    }
    if let Err(e) = store.write_ui(req.id.trim(), &req.content) {
        return Response::from(&e);
    }
    ui_response(store, req.id.trim())
}

fn ui_response(store: &Tools, id: &str) -> Response {
    let path = match store.ui_path(id) {
        Ok(path) => path.display().to_string(),
        Err(e) => return Response::from(&e),
    };
    match store.read_ui(id) {
        Ok(content) => {
            let has_ui = content.is_some();
            ok_json(&ToolUi {
                id: id.to_string(),
                path,
                content: content.unwrap_or_default(),
                has_ui,
            })
        }
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/tools/run` — run a tool once and return its captured output plus the fresh list.
/// A project-scoped tool runs in its project directory (resolved via `projects`), a global tool
/// in the store root.
#[must_use]
pub fn run_tool(store: &Tools, projects: &Projects, body: &[u8]) -> Response {
    let req = require!(body, RunTool);
    let id = req.id.trim();

    // Resolve the working directory from the tool's project, if any.
    let cwd = match store.get(id) {
        Ok(Some(tool)) => tool
            .manifest
            .project
            .as_deref()
            .and_then(|p| projects.project_dir(p).ok()),
        Ok(None) => return error(404, &format!("no such tool: {id}")),
        Err(e) => return Response::from(&e),
    };

    match store.run(id, &req.args, cwd.as_deref()) {
        Ok(out) => {
            let Response { status, body } = tools(store);
            // `tools` only ever returns a serialized ToolsState here; fold it into the run result.
            if status != 200 {
                return Response { status, body };
            }
            match serde_json::from_str::<ToolsState>(&body) {
                Ok(state) => ok_json(&ToolRunResult {
                    id: id.to_string(),
                    exit_code: out.code,
                    ok: out.ok(),
                    output: out.output,
                    state,
                }),
                Err(e) => error(500, &format!("serializing tools state: {e}")),
            }
        }
        Err(e) => Response::from(&e),
    }
}

/// Read a tool's script and shape a [`ToolScript`] response.
fn script_response(store: &Tools, id: &str) -> Response {
    let tool = match store.get(id) {
        Ok(Some(tool)) => tool,
        Ok(None) => return error(404, &format!("no such tool: {id}")),
        Err(e) => return Response::from(&e),
    };
    let path = match store.script_path(id) {
        Ok(path) => path.display().to_string(),
        Err(e) => return Response::from(&e),
    };
    match store.read_script(id) {
        Ok(content) => ok_json(&ToolScript {
            id: id.to_string(),
            path,
            content,
            runtime: tool.runtime().to_string(),
        }),
        Err(e) => Response::from(&e),
    }
}

/// Flatten a stored [`Tool`] into its wire [`ToolDto`].
fn tool_dto(tool: Tool) -> ToolDto {
    let bin_name = tool.bin_name();
    let runtime = tool.runtime().to_string();
    let linked = tool.is_linked();
    let system = tool.is_system();
    let has_ui = tool.has_ui;
    ToolDto {
        id: tool.id,
        name: tool.manifest.name,
        description: tool.manifest.description,
        runtime,
        linked,
        path: tool.manifest.linked_path,
        bin_name,
        project: tool.manifest.project,
        system,
        has_ui,
        created_at: tool.manifest.created_at,
        archived_at: tool.manifest.archived_at,
    }
}

// Map a tool-store error to an HTTP status: bad id/runtime → 400, missing tool/linked file → 404,
// a taken id or a protected system tool → 409, launch/store failure → 500.
impl From<&ToolStoreError> for Response {
    fn from(e: &ToolStoreError) -> Self {
        let status = match e {
            ToolStoreError::InvalidId(_) | ToolStoreError::InvalidRuntime(_) => 400,
            ToolStoreError::NotFound(_) | ToolStoreError::LinkedMissing(_) => 404,
            ToolStoreError::SystemProtected(_) | ToolStoreError::Exists(_) => 409,
            ToolStoreError::Config(_) | ToolStoreError::Io(_) | ToolStoreError::Launch(_) => 500,
        };
        error(status, &e.to_string())
    }
}

impl FromBody for ToolRef {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for NewTool {
    const EXPECTED: &'static str =
        "expected JSON body { \"name\": \"…\", \"runtime\": \"sh|ts\" } with a non-empty name";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty()
    }
}

impl FromBody for LinkTool {
    const EXPECTED: &'static str = "expected JSON body { \"path\": \"…\" } with a non-empty path";

    fn is_complete(&self) -> bool {
        !self.path.trim().is_empty()
    }
}

impl FromBody for WriteToolScript {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\", \"content\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for WriteToolUi {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\", \"content\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for RunTool {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\", \"args\"?: [\"…\"] }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use adi_config::Config;

    fn scratch(tag: &str) -> Tools {
        let dir = std::env::temp_dir().join(format!(
            "adi-webapp-api-tools-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&dir);
        Tools::with_config(Config::with_root(dir))
    }

    #[test]
    fn tool_ui_read_write_clear_and_413_cap() {
        let store = scratch("ui-rw");
        let tool = store
            .create_file("deploy-status", None, "sh", None, None)
            .expect("create");

        // Initially absent.
        let read_req = serde_json::to_vec(&ToolRef {
            id: tool.id.clone(),
        })
        .expect("ser");
        let resp = read_tool_ui(&store, &read_req);
        assert_eq!(resp.status, 200, "{}", resp.body);
        let ui: ToolUi = serde_json::from_str(&resp.body).expect("parse");
        assert!(!ui.has_ui);
        assert!(ui.content.is_empty());

        // Write valid HTML.
        let html = "<div>Deploy OK</div>";
        let write_req = serde_json::to_vec(&WriteToolUi {
            id: tool.id.clone(),
            content: html.to_string(),
        })
        .expect("ser");
        let resp = write_tool_ui(&store, &write_req);
        assert_eq!(resp.status, 200, "{}", resp.body);
        let ui: ToolUi = serde_json::from_str(&resp.body).expect("parse");
        assert!(ui.has_ui);
        assert_eq!(ui.content, html);

        // Read back matches and tools() reports has_ui: true.
        let resp = read_tool_ui(&store, &read_req);
        assert_eq!(resp.status, 200, "{}", resp.body);
        let ui: ToolUi = serde_json::from_str(&resp.body).expect("parse");
        assert!(ui.has_ui);
        assert_eq!(ui.content, html);

        let list_resp = tools(&store);
        let state: ToolsState = serde_json::from_str(&list_resp.body).expect("state");
        assert_eq!(state.tools.len(), 1);
        assert!(state.tools[0].has_ui);

        // Oversized payload is refused with 413 without overwriting existing content.
        let huge_req = serde_json::to_vec(&WriteToolUi {
            id: tool.id.clone(),
            content: "a".repeat(MAX_UI_BYTES + 1),
        })
        .expect("ser");
        let resp = write_tool_ui(&store, &huge_req);
        assert_eq!(resp.status, 413, "{}", resp.body);
        assert_eq!(
            store.read_ui(&tool.id).expect("still intact").as_deref(),
            Some(html)
        );

        // Clearing with blank removes ui.html.
        let clear_req = serde_json::to_vec(&WriteToolUi {
            id: tool.id.clone(),
            content: "   ".to_string(),
        })
        .expect("ser");
        let resp = write_tool_ui(&store, &clear_req);
        assert_eq!(resp.status, 200, "{}", resp.body);
        let ui: ToolUi = serde_json::from_str(&resp.body).expect("parse");
        assert!(!ui.has_ui);
        assert!(ui.content.is_empty());

        // Missing tool returns 404.
        let missing = serde_json::to_vec(&ToolRef {
            id: "no-such-tool".to_string(),
        })
        .expect("ser");
        assert_eq!(read_tool_ui(&store, &missing).status, 404);
    }
}
