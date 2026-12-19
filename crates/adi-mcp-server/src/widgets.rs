//! `OpenAI` Apps SDK Skybridge UI widgets (`ui://adi/*.html`, MIME type `text/html+skybridge`).
//!
//! Each widget is a self-contained HTML document with zero external dependencies (strict CSP:
//! no external scripts or network calls — all interactivity flows through `window.openai.callTool`).

use serde_json::{Value, json};

/// Skybridge MIME type required by `ChatGPT` Apps SDK for interactive inline widgets.
pub const SKYBRIDGE_MIME: &str = "text/html+skybridge";

pub const URI_AGENT_RUN: &str = "ui://adi/agent-run.html";
pub const URI_TASKS: &str = "ui://adi/tasks.html";
pub const URI_KNOWLEDGE: &str = "ui://adi/knowledge.html";

/// MCP `resources/list` entries for all built-in ADI widgets.
#[must_use]
pub fn list_resources() -> Vec<Value> {
    vec![
        json!({
            "uri": URI_AGENT_RUN,
            "name": "ADI Agent Run Card",
            "description": "Live status, reply viewer, inline Ask responder, and Refresh button for ADI agent runs.",
            "mimeType": SKYBRIDGE_MIME,
            "_meta": {
                "openai/widgetPrefersBorder": true,
                "openai/widgetCSP": { "connect_domains": [], "resource_domains": [] }
            }
        }),
        json!({
            "uri": URI_TASKS,
            "name": "ADI Task Board",
            "description": "Interactive task list with status badges and one-click Complete action.",
            "mimeType": SKYBRIDGE_MIME,
            "_meta": {
                "openai/widgetPrefersBorder": true,
                "openai/widgetCSP": { "connect_domains": [], "resource_domains": [] }
            }
        }),
        json!({
            "uri": URI_KNOWLEDGE,
            "name": "ADI Knowledge Viewer",
            "description": "Search results card with relevance scores and inline note expansion.",
            "mimeType": SKYBRIDGE_MIME,
            "_meta": {
                "openai/widgetPrefersBorder": true,
                "openai/widgetCSP": { "connect_domains": [], "resource_domains": [] }
            }
        }),
    ]
}

/// Resolve one widget HTML resource by `uri` for MCP `resources/read`.
#[must_use]
pub fn read_resource(uri: &str) -> Option<Value> {
    let html = match uri {
        URI_AGENT_RUN => AGENT_RUN_HTML,
        URI_TASKS => TASKS_HTML,
        URI_KNOWLEDGE => KNOWLEDGE_HTML,
        _ => return None,
    };
    Some(json!({
        "contents": [{
            "uri": uri,
            "mimeType": SKYBRIDGE_MIME,
            "text": html,
            "_meta": {
                "openai/widgetPrefersBorder": true,
                "openai/widgetCSP": { "connect_domains": [], "resource_domains": [] }
            }
        }]
    }))
}

const AGENT_RUN_HTML: &str = r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><style>
body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:12px;color:#111827;background:#fff}
@media(prefers-color-scheme:dark){body{color:#f3f4f6;background:#111827}.card{border-color:#374151;background:#1f2937}.muted{color:#9ca3af}input{background:#111827;color:#f3f4f6;border-color:#4b5563}}
.card{border:1px solid #e5e7eb;border-radius:12px;padding:14px;background:#f9fafb}
.row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.badge{font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;background:#dbeafe;color:#1d4ed8}
.badge.running{background:#fef3c7;color:#92400e}.badge.completed{background:#d1fae5;color:#065f46}.badge.needs_input{background:#fce7f3;color:#9d174d}
.muted{font-size:12px;color:#6b7280}.body{white-space:pre-wrap;margin:10px 0;font-size:14px;line-height:1.5}
button{border:0;border-radius:8px;padding:6px 12px;background:#2563eb;color:#fff;font-weight:600;cursor:pointer;font-size:13px}
button:disabled{opacity:.5;cursor:wait}
input{width:100%;box-sizing:border-box;padding:8px;border:1px solid #d1d5db;border-radius:8px;margin:8px 0;font-size:13px}
</style></head><body>
<div class="card" id="root">Loading ADI run…</div>
<script>
const root = document.getElementById("root");
let data = (window.openai && window.openai.toolOutput) || {};
function esc(s){return String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
function render(){
  const status = data.status || "unknown";
  const reply = data.reply || data.latest_assistant_text || "";
  const q = data.question || data.pending_question;
  let html = `<div class="row"><strong>${esc(data.agent||"ADI Agent")}</strong><span class="badge ${esc(status)}">${esc(status)}</span></div>`;
  html += `<div class="muted">Run: ${esc(data.run_id||"—")}</div>`;
  if (reply) html += `<div class="body">${esc(reply)}</div>`;
  if (q) {
    html += `<div class="body"><strong>Agent asks:</strong> ${esc(q.headline || JSON.stringify(q.questions||q))}</div>`;
    html += `<input id="ans" placeholder="Type your reply…" /><button id="sendAns">Send Reply</button>`;
  } else if (status === "running") {
    html += `<button id="refresh">Refresh Status</button>`;
  }
  root.innerHTML = html;
  const r = document.getElementById("refresh");
  if (r) r.onclick = async () => {
    r.disabled = true; r.textContent = "Checking…";
    try {
      const res = await window.openai.callTool("adi_agent_status", { agent: data.agent, run_id: data.run_id, wait_seconds: 10 });
      if (res && res.structuredContent) data = res.structuredContent;
    } finally { render(); }
  };
  const s = document.getElementById("sendAns");
  if (s) s.onclick = async () => {
    const val = document.getElementById("ans").value.trim();
    if (!val) return;
    s.disabled = true;
    try {
      await window.openai.callTool("adi_agent_answer", { agent: data.agent, run_id: data.run_id, replies: [val] });
      const res = await window.openai.callTool("adi_agent_status", { agent: data.agent, run_id: data.run_id, wait_seconds: 15 });
      if (res && res.structuredContent) data = res.structuredContent;
    } finally { render(); }
  };
}
render();
</script></body></html>"#;

const TASKS_HTML: &str = r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><style>
body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:12px;color:#111827;background:#fff}
@media(prefers-color-scheme:dark){body{color:#f3f4f6;background:#111827}.item{border-color:#374151;background:#1f2937}.muted{color:#9ca3af}}
.item{border:1px solid #e5e7eb;border-radius:10px;padding:10px 12px;margin-bottom:8px;display:flex;align-items:center;justify-content:space-between;gap:8px;background:#f9fafb}
.muted{font-size:12px;color:#6b7280}.id{font-family:ui-monospace,monospace;font-size:12px;font-weight:600}
button{border:0;border-radius:7px;padding:5px 10px;background:#059669;color:#fff;font-size:12px;font-weight:600;cursor:pointer}
</style></head><body>
<div id="root">Loading ADI tasks…</div>
<script>
const root = document.getElementById("root");
let data = (window.openai && window.openai.toolOutput) || { tasks: [] };
function esc(s){return String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
function render(){
  const tasks = data.tasks || [];
  if (!tasks.length) { root.innerHTML = `<div class="muted">No matching ADI tasks.</div>`; return; }
  root.innerHTML = tasks.map(t => `<div class="item"><div><div class="id">${esc(t.id)} · ${esc(t.status)}</div><div>${esc(t.title)}</div></div>${t.status==="open"?`<button data-id="${esc(t.id)}">Done</button>`:""}</div>`).join("");
  root.querySelectorAll("button[data-id]").forEach(btn => {
    btn.onclick = async () => {
      btn.disabled = true; btn.textContent = "…";
      await window.openai.callTool("adi_tasks_complete", { id: btn.dataset.id });
      const idx = tasks.findIndex(x => x.id === btn.dataset.id);
      if (idx >= 0) tasks[idx].status = "done";
      render();
    };
  });
}
render();
</script></body></html>"#;

const KNOWLEDGE_HTML: &str = r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><style>
body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:12px;color:#111827;background:#fff}
@media(prefers-color-scheme:dark){body{color:#f3f4f6;background:#111827}.hit{border-color:#374151;background:#1f2937}.muted{color:#9ca3af}}
.hit{border:1px solid #e5e7eb;border-radius:10px;padding:10px 12px;margin-bottom:8px;background:#f9fafb}
.muted{font-size:12px;color:#6b7280}.snippet{font-size:13px;line-height:1.45;margin-top:6px;white-space:pre-wrap}
</style></head><body>
<div id="root">Loading ADI knowledge…</div>
<script>
const root = document.getElementById("root");
const data = (window.openai && window.openai.toolOutput) || { hits: [] };
function esc(s){return String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
const hits = data.hits || [];
root.innerHTML = hits.length
  ? hits.map(h => {
      const n = h.note || h;
      const score = data.semantic !== false && typeof h.score === "number" && h.score >= 0.01 ? ` · ${(h.score*100).toFixed(0)}%` : "";
      return `<div class="hit"><strong>${esc(n.title||n.id)}</strong><div class="muted">${esc(n.base||"")}${score}</div><div class="snippet">${esc((n.body||"").slice(0,320))}</div></div>`;
    }).join("")
  : `<div class="muted">No matching knowledge notes.</div>`;
</script></body></html>"#;
