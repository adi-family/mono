//! MCP Apps (`io.modelcontextprotocol/ui`, SEP-1865) UI widgets (`ui://adi/*.html`,
//! MIME type `text/html;profile=mcp-app`) with automatic legacy `OpenAI` Skybridge fallback.
//!
//! Each widget is a self-contained HTML document with zero external dependencies (strict CSP:
//! no external scripts or network calls — all interactivity flows through MCP Apps JSON-RPC
//! `postMessage` `tools/call`, falling back to `window.openai.callTool` on legacy Skybridge hosts).

use serde_json::{Value, json};

/// Standard MCP Apps (SEP-1865) HTML profile MIME type.
pub const MCP_APP_MIME: &str = "text/html;profile=mcp-app";

/// Legacy Skybridge MIME type used by early `ChatGPT` Apps SDK clients.
pub const SKYBRIDGE_MIME: &str = "text/html+skybridge";

/// Official MCP Apps capability extension identifier.
pub const MCP_APP_EXTENSION: &str = "io.modelcontextprotocol/ui";

/// MCP Apps `ui/initialize` protocol version supported by these widgets.
pub const MCP_APP_PROTOCOL_VERSION: &str = "2026-01-26";

pub const URI_AGENT_RUN: &str = "ui://adi/agent-run.html";
pub const URI_TASKS: &str = "ui://adi/tasks.html";
pub const URI_KNOWLEDGE: &str = "ui://adi/knowledge.html";

fn resource_meta() -> Value {
    json!({
        "ui": {
            "prefersBorder": true,
            "csp": {
                "connectDomains": [],
                "resourceDomains": []
            }
        },
        "openai/widgetPrefersBorder": true,
        "openai/widgetCSP": { "connect_domains": [], "resource_domains": [] }
    })
}

/// MCP `resources/list` entries for all built-in ADI MCP App views using `MCP_APP_MIME`.
#[must_use]
pub fn list_resources() -> Vec<Value> {
    list_resources_for_mime(MCP_APP_MIME)
}

/// MCP `resources/list` entries using a negotiated MIME type (`MCP_APP_MIME` or `SKYBRIDGE_MIME`).
#[must_use]
pub fn list_resources_for_mime(mime: &str) -> Vec<Value> {
    vec![
        json!({
            "uri": URI_AGENT_RUN,
            "name": "ADI Agent Run Card",
            "description": "Live status, reply viewer, inline Ask responder, Stop and Refresh controls for ADI agent runs.",
            "mimeType": mime,
            "_meta": resource_meta()
        }),
        json!({
            "uri": URI_TASKS,
            "name": "ADI Task Board",
            "description": "Interactive task list with status filters, expandable task details, and one-click Complete action.",
            "mimeType": mime,
            "_meta": resource_meta()
        }),
        json!({
            "uri": URI_KNOWLEDGE,
            "name": "ADI Knowledge Viewer",
            "description": "Interactive semantic search results with inline search bar and expandable full note reader.",
            "mimeType": mime,
            "_meta": resource_meta()
        }),
    ]
}

/// Resolve one widget HTML resource by `uri` for MCP `resources/read` using `MCP_APP_MIME`.
#[must_use]
pub fn read_resource(uri: &str) -> Option<Value> {
    read_resource_for_mime(uri, MCP_APP_MIME)
}

/// Resolve one widget HTML resource by `uri` using a negotiated MIME type.
#[must_use]
pub fn read_resource_for_mime(uri: &str, mime: &str) -> Option<Value> {
    let html = match uri {
        URI_AGENT_RUN => {
            render_document("ADI Agent Run", AGENT_RUN_CSS, AGENT_RUN_BODY, AGENT_RUN_JS)
        }
        URI_TASKS => render_document("ADI Tasks", TASKS_CSS, TASKS_BODY, TASKS_JS),
        URI_KNOWLEDGE => {
            render_document("ADI Knowledge", KNOWLEDGE_CSS, KNOWLEDGE_BODY, KNOWLEDGE_JS)
        }
        _ => return None,
    };
    Some(json!({
        "contents": [{
            "uri": uri,
            "mimeType": mime,
            "text": html,
            "_meta": resource_meta()
        }]
    }))
}

fn render_document(title: &str, extra_css: &str, body: &str, script: &str) -> String {
    format!(
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\" /><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\" /><title>{title}</title><style>{BASE_CSS}\n{extra_css}</style></head><body>\n{body}\n<script>{MCP_APP_BRIDGE_JS}\n{script}</script></body></html>"
    )
}

const BASE_CSS: &str = r#"
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body {
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  margin: 0;
  padding: 12px;
  color: var(--color-text-primary, #111827);
  background: var(--color-background-primary, transparent);
  font-size: 13px;
  line-height: 1.45;
}
:root[data-theme="dark"] body {
  color: var(--color-text-primary, #f3f4f6);
  background: var(--color-background-primary, transparent);
}
.card {
  border: 1px solid var(--color-border-primary, rgba(128,128,128,.22));
  border-radius: 12px;
  padding: 14px;
  background: var(--color-background-secondary, rgba(128,128,128,.06));
}
.row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 10px; }
.muted { font-size: 12px; color: var(--color-text-secondary, #6b7280); }
.mono { font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; }
.err {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--color-text-danger, #b91c1c);
  background: var(--color-background-danger, rgba(220,38,38,.1));
  border: 1px solid var(--color-border-danger, rgba(220,38,38,.25));
}
button {
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 6px 11px;
  background: var(--color-background-inverse, #2563eb);
  color: var(--color-text-inverse, #fff);
  font-family: inherit;
  font-weight: 600;
  font-size: 12px;
  cursor: pointer;
}
button.secondary {
  background: var(--color-background-tertiary, rgba(128,128,128,.12));
  color: var(--color-text-primary, inherit);
  border-color: var(--color-border-primary, rgba(128,128,128,.25));
}
button.danger {
  background: var(--color-background-danger, #dc2626);
  color: var(--color-text-danger, #fff);
  border-color: var(--color-border-danger, transparent);
}
button.success {
  background: #059669;
  color: #fff;
}
button:disabled { opacity: .55; cursor: wait; }
input {
  width: 100%;
  padding: 7px 10px;
  border: 1px solid var(--color-border-primary, rgba(128,128,128,.3));
  border-radius: 8px;
  background: var(--color-background-primary, transparent);
  color: var(--color-text-primary, inherit);
  font-family: inherit;
  font-size: 13px;
}
input:focus {
  outline: 2px solid var(--color-ring-primary, #2563eb);
  outline-offset: 1px;
}
"#;

/// Zero-dependency MCP Apps (SEP-1865, `2026-01-26`) JSON-RPC 2.0 `postMessage` bridge with
/// transparent fallback to legacy `window.openai` Skybridge hosts.
const MCP_APP_BRIDGE_JS: &str = r#"
(function(){
  const PROTOCOL = "2026-01-26";
  let nextId = 1;
  const pending = new Map();
  let connected = false;
  let initInFlight = false;
  let initAttempts = 0;
  let retryTimer = null;
  let connectAppName = "ADI Widget";
  let resizeObserved = false;
  let hostCapabilities = {};
  let hostContext = {};
  const handlers = { toolInput: null, toolResult: null, toolCancelled: null, hostContext: null };

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, c => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  function applyContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    hostContext = Object.assign({}, hostContext, ctx);
    if (ctx.theme === "dark" || ctx.theme === "light") {
      document.documentElement.dataset.theme = ctx.theme;
      document.documentElement.style.colorScheme = ctx.theme;
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") {
      for (const [k, v] of Object.entries(vars)) {
        if (typeof k === "string" && k.startsWith("--") && typeof v === "string") {
          document.documentElement.style.setProperty(k, v);
        }
      }
    }
    if (handlers.hostContext) handlers.hostContext(hostContext);
  }

  function post(msg) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(msg, "*");
    }
  }

  function request(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      post({ jsonrpc: "2.0", id, method, params: params || {} });
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error("Request timed out: " + method));
        }
      }, timeoutMs || 45000);
    });
  }

  function notify(method, params) {
    post({ jsonrpc: "2.0", method, params: params || {} });
  }

  function extractText(result) {
    if (!result || typeof result !== "object") return "";
    return Array.isArray(result.content)
      ? result.content.filter(c => c && c.type === "text" && typeof c.text === "string").map(c => c.text).join("\n")
      : "";
  }

  function extractError(result) {
    if (!result || typeof result !== "object") return "Tool call failed.";
    return extractText(result) || result.error || "Tool returned an error.";
  }

  function extractResultPayload(result) {
    if (!result || typeof result !== "object") return null;
    if (result.structuredContent && typeof result.structuredContent === "object") {
      return result.structuredContent;
    }
    const text = extractText(result);
    if (text) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object") return parsed;
      } catch (_) {}
      return { text };
    }
    return null;
  }

  function reportSize() {
    if (!connected) return;
    const h = Math.ceil(Math.max(document.body ? document.body.scrollHeight : 0, 60));
    const w = Math.ceil(document.documentElement.scrollWidth || 0);
    notify("ui/notifications/size-changed", { width: w, height: h });
  }

  function startInit() {
    if (connected || initInFlight || !(window.parent && window.parent !== window)) return;
    if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
    initInFlight = true;
    initAttempts += 1;
    request("ui/initialize", {
      protocolVersion: PROTOCOL,
      appInfo: { name: connectAppName, version: "1.0.0" },
      appCapabilities: {}
    }, 1500).then((init) => {
      initInFlight = false;
      if (connected) return;
      connected = true;
      hostCapabilities = (init && init.hostCapabilities) || {};
      if (init && init.hostContext) applyContext(init.hostContext);
      notify("ui/notifications/initialized", {});
      if (!resizeObserved && typeof ResizeObserver === "function" && document.body) {
        resizeObserved = true;
        new ResizeObserver(reportSize).observe(document.body);
      }
      setTimeout(reportSize, 0);
    }).catch(() => {
      initInFlight = false;
      if (!connected && initAttempts < 6) {
        retryTimer = setTimeout(startInit, Math.min(1500, 100 * Math.pow(2, initAttempts - 1)));
      }
    });
  }

  window.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

    if (msg.id !== undefined && !msg.method) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || "RPC error"));
      else entry.resolve(msg.result);
      return;
    }

    if (msg.method === "ping" && msg.id !== undefined) {
      post({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.method === "ui/resource-teardown" && msg.id !== undefined) {
      post({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.method === "ui/notifications/host-ready") {
      if (!connected) startInit();
      else reportSize();
      return;
    }
    if (msg.method === "ui/notifications/host-context-changed") {
      applyContext(msg.params);
    } else if (msg.method === "ui/notifications/tool-input") {
      if (handlers.toolInput) handlers.toolInput((msg.params && msg.params.arguments) || {});
    } else if (msg.method === "ui/notifications/tool-result") {
      if (handlers.toolResult) handlers.toolResult(msg.params || {});
    } else if (msg.method === "ui/notifications/tool-cancelled") {
      if (handlers.toolCancelled) handlers.toolCancelled(msg.params || {});
    }
  });

  window.addEventListener("openai:set_globals", (ev) => {
    const out = ev && ev.detail && ev.detail.globals && ev.detail.globals.toolOutput;
    if (out && handlers.toolResult) {
      handlers.toolResult({ structuredContent: out });
    }
  });

  function connect(appName) {
    connectAppName = appName || connectAppName;
    startInit();
    if (!connected && window.openai && window.openai.toolOutput && handlers.toolResult) {
      handlers.toolResult({ structuredContent: window.openai.toolOutput });
    }
  }

  async function callTool(name, args) {
    if (connected) {
      return await request("tools/call", { name, arguments: args || {} });
    }
    if (window.openai && typeof window.openai.callTool === "function") {
      return await window.openai.callTool(name, args || {});
    }
    throw new Error("Host does not support tools/call");
  }

  async function sendMessage(text) {
    if (connected && hostCapabilities.message) {
      return await request("ui/message", {
        role: "user",
        content: [{ type: "text", text }]
      });
    }
    if (window.openai && typeof window.openai.sendFollowUpMessage === "function") {
      return await window.openai.sendFollowUpMessage({ prompt: text });
    }
    return null;
  }

  window.__adiApp = {
    esc,
    connect,
    callTool,
    sendMessage,
    extractError,
    extractResultPayload,
    reportSize,
    getHostCapabilities: () => hostCapabilities,
    onToolInput: (fn) => { handlers.toolInput = fn; },
    onToolResult: (fn) => { handlers.toolResult = fn; },
    onToolCancelled: (fn) => { handlers.toolCancelled = fn; },
    onHostContext: (fn) => { handlers.hostContext = fn; }
  };
})();
"#;

const AGENT_RUN_CSS: &str = r#"
.badge { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: #dbeafe; color: #1d4ed8; }
.badge.running { background: #fef3c7; color: #92400e; }
.badge.completed, .badge.ok, .badge.finished { background: #d1fae5; color: #065f46; }
.badge.needs_input { background: #fce7f3; color: #9d174d; }
.badge.error, .badge.failed, .badge.stopped { background: #fee2e2; color: #991b1b; }
.body { white-space: pre-wrap; margin: 10px 0 0; font-size: 13px; line-height: 1.5; word-break: break-word; }
.ask-box { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--color-border-primary, rgba(128,128,128,.2)); }
.ask-q { margin-top: 8px; }
.ask-q input { margin: 6px 0 0; }
.ask-opts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
"#;

const AGENT_RUN_BODY: &str =
    r#"<div class="card" id="root"><div class="muted">Loading ADI run…</div></div>"#;

const AGENT_RUN_JS: &str = r#"
(function(){
  const app = window.__adiApp;
  const root = document.getElementById("root");
  let data = (window.openai && window.openai.toolOutput) || null;
  let lastInput = {};
  let errMsg = "";

  function extractReply(d) {
    if (!d) return "";
    if (d.reply) return d.reply;
    if (d.latest_assistant_text) return d.latest_assistant_text;
    if (Array.isArray(d.recent_turns)) {
      for (let i = d.recent_turns.length - 1; i >= 0; i--) {
        const t = d.recent_turns[i];
        if (t && t.role === "assistant" && t.text && String(t.text).trim()) {
          return t.text;
        }
      }
    }
    return d.text || "";
  }

  function mergeStatusPayload(prev, next) {
    const merged = Object.assign({}, prev, next);
    if ("pending_question" in next && !next.pending_question) {
      merged.question = null;
      merged.pending_question = null;
    } else if (next.status !== "needs_input" && !next.question && !next.pending_question) {
      merged.question = null;
      merged.pending_question = null;
    }
    if (Array.isArray(next.recent_turns) && !next.reply && !next.latest_assistant_text) {
      delete merged.reply;
      delete merged.latest_assistant_text;
    }
    return merged;
  }

  function render() {
    if (!data) {
      const label = lastInput.agent ? `Running ${app.esc(lastInput.agent)}…` : "Waiting for ADI run…";
      root.innerHTML = `<div class="muted">${label}</div>`;
      app.reportSize();
      return;
    }
    const status = data.status || "unknown";
    const agent = data.agent || lastInput.agent || "ADI Agent";
    const runId = data.run_id || lastInput.run_id || "";
    const reply = extractReply(data);
    const q = data.question || data.pending_question;

    let html = `<div class="row"><strong>${app.esc(agent)}</strong><span class="badge ${app.esc(status)}">${app.esc(status)}</span></div>`;
    if (runId) html += `<div class="muted mono" style="margin-top:2px">Run: ${app.esc(runId)}</div>`;
    if (reply) html += `<div class="body">${app.esc(reply)}</div>`;
    if (q) {
      const items = Array.isArray(q.questions) && q.questions.length
        ? q.questions
        : [{ question: q.headline || q.note || JSON.stringify(q), options: [] }];
      html += `<div class="ask-box"><div><strong>Agent asks:</strong></div>`;
      if (q.note && String(q.note).trim()) {
        html += `<div class="muted" style="margin-top:4px">${app.esc(q.note)}</div>`;
      }
      items.forEach((item, idx) => {
        const prompt = item.question || item.text || JSON.stringify(item);
        const prefix = items.length > 1 ? `${idx + 1}. ` : "";
        html += `<div class="ask-q"><div>${app.esc(prefix + prompt)}</div>`;
        if (Array.isArray(item.options) && item.options.length) {
          html += `<div class="ask-opts">` + item.options.map((opt) => {
            const label = typeof opt === "string" ? opt : (opt.label || opt.value || "");
            const title = (typeof opt === "object" && opt.description) ? ` title="${app.esc(opt.description)}"` : "";
            return `<button type="button" class="secondary" data-opt-idx="${idx}" data-opt-val="${app.esc(label)}"${title}>${app.esc(label)}</button>`;
          }).join("") + `</div>`;
        }
        html += `<input data-ask-idx="${idx}" placeholder="Type your reply…" /></div>`;
      });
      html += `<div class="actions"><button id="sendAns">Send Reply</button></div></div>`;
    } else if (runId) {
      html += `<div class="actions">`;
      if (status === "running") {
        html += `<button id="refresh">Refresh Status</button><button id="stopRun" class="danger">Stop</button>`;
      } else {
        html += `<button id="refresh" class="secondary">Refresh</button>`;
      }
      html += `</div>`;
    }
    if (errMsg) html += `<div class="err">${app.esc(errMsg)}</div>`;
    root.innerHTML = html;

    root.querySelectorAll("button[data-opt-idx]").forEach(btn => {
      btn.onclick = () => {
        const idx = btn.dataset.optIdx;
        const val = btn.dataset.optVal || "";
        const inp = root.querySelector(`input[data-ask-idx="${idx}"]`);
        if (inp) inp.value = val;
      };
    });

    const refreshBtn = document.getElementById("refresh");
    if (refreshBtn) refreshBtn.onclick = async () => {
      refreshBtn.disabled = true; refreshBtn.textContent = "Checking…"; errMsg = "";
      try {
        const res = await app.callTool("adi_agent_status", { agent, run_id: runId, wait_seconds: status === "running" ? 10 : 0 });
        if (res && res.isError) {
          errMsg = app.extractError(res);
        } else {
          const next = app.extractResultPayload(res);
          if (next) data = mergeStatusPayload(data, next);
        }
      } catch (e) { errMsg = e.message || String(e); }
      render();
    };

    const stopBtn = document.getElementById("stopRun");
    if (stopBtn) stopBtn.onclick = async () => {
      stopBtn.disabled = true; stopBtn.textContent = "Stopping…"; errMsg = "";
      try {
        const res = await app.callTool("adi_agent_stop", { agent, run_id: runId });
        if (res && res.isError) {
          errMsg = app.extractError(res);
        } else {
          const next = app.extractResultPayload(res);
          if (next) data = Object.assign({}, data, next, { status: next.status || "stopped" });
          else data = Object.assign({}, data, { status: "stopped" });
        }
      } catch (e) { errMsg = e.message || String(e); }
      render();
    };

    const sendBtn = document.getElementById("sendAns");
    if (sendBtn) sendBtn.onclick = async () => {
      const inputs = Array.from(root.querySelectorAll("input[data-ask-idx]"));
      const replies = inputs.map(i => i.value.trim());
      if (!replies.length || replies.some(r => !r)) {
        errMsg = "Please answer every question before sending.";
        render();
        return;
      }
      sendBtn.disabled = true; sendBtn.textContent = "Sending…"; errMsg = "";
      try {
        const ansArgs = { agent, run_id: runId, replies };
        if (q && q.id) ansArgs.ask_id = q.id;
        const ansRes = await app.callTool("adi_agent_answer", ansArgs);
        if (ansRes && ansRes.isError) {
          errMsg = app.extractError(ansRes);
          render();
          return;
        }
        const res = await app.callTool("adi_agent_status", { agent, run_id: runId, wait_seconds: 15 });
        if (res && res.isError) {
          errMsg = app.extractError(res);
        } else {
          const next = app.extractResultPayload(res);
          if (next) data = mergeStatusPayload(data, next);
        }
      } catch (e) { errMsg = e.message || String(e); }
      render();
    };
    app.reportSize();
  }

  app.onToolInput((args) => { lastInput = args || {}; if (!data) render(); });
  app.onToolResult((res) => {
    errMsg = res.isError ? app.extractError(res) : "";
    const payload = app.extractResultPayload(res);
    if (payload && !res.isError) data = payload;
    render();
  });
  app.onToolCancelled(() => { errMsg = "Run cancelled."; render(); });
  render();
  app.connect("ADI Agent Run");
})();
"#;

const TASKS_CSS: &str = r#"
.toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }
.tabs { display: flex; gap: 4px; }
.tab { padding: 4px 9px; border-radius: 6px; font-size: 12px; font-weight: 500; background: transparent; color: var(--color-text-secondary, #6b7280); border: 1px solid transparent; }
.tab.active { background: var(--color-background-tertiary, rgba(128,128,128,.16)); color: var(--color-text-primary, inherit); border-color: var(--color-border-primary, rgba(128,128,128,.25)); }
.item { border: 1px solid var(--color-border-primary, rgba(128,128,128,.22)); border-radius: 10px; padding: 10px 12px; margin-bottom: 8px; background: var(--color-background-secondary, rgba(128,128,128,.05)); }
.item-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.item-title { font-weight: 600; cursor: pointer; margin-top: 2px; }
.item-details { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--color-border-primary, rgba(128,128,128,.18)); white-space: pre-wrap; font-size: 12px; }
.pill { display: inline-block; font-size: 11px; padding: 1px 7px; border-radius: 999px; background: var(--color-background-tertiary, rgba(128,128,128,.15)); color: var(--color-text-secondary, #6b7280); margin-left: 4px; }
.pill.done { background: #d1fae5; color: #065f46; }
.pill.open { background: #dbeafe; color: #1d4ed8; }
"#;

const TASKS_BODY: &str = r#"<div id="root"><div class="muted">Loading ADI tasks…</div></div>"#;

const TASKS_JS: &str = r#"
(function(){
  const app = window.__adiApp;
  const root = document.getElementById("root");
  let data = (window.openai && window.openai.toolOutput) || null;
  let lastInput = {};
  let filter = "all";
  let expanded = {};
  let errMsg = "";

  function render() {
    const tasks = (data && Array.isArray(data.tasks)) ? data.tasks : [];
    if (!data) {
      root.innerHTML = `<div class="muted">Loading ADI tasks…</div>`;
      app.reportSize();
      return;
    }
    const openCount = tasks.filter(t => t.status === "open").length;
    const doneCount = tasks.filter(t => t.status === "done").length;
    const visible = filter === "all" ? tasks : tasks.filter(t => t.status === filter);

    let html = `<div class="toolbar"><div class="tabs">`;
    html += `<button class="tab ${filter === "all" ? "active" : ""}" data-filter="all">All (${tasks.length})</button>`;
    html += `<button class="tab ${filter === "open" ? "active" : ""}" data-filter="open">Open (${openCount})</button>`;
    html += `<button class="tab ${filter === "done" ? "active" : ""}" data-filter="done">Done (${doneCount})</button>`;
    html += `</div><button id="refreshTasks" class="secondary">Refresh</button></div>`;

    if (!visible.length) {
      html += `<div class="muted">No matching ADI tasks.</div>`;
    } else {
      html += visible.map(t => {
        const detail = expanded[t.id];
        return `<div class="item">
          <div class="item-head">
            <div style="min-width:0;flex:1">
              <div class="muted mono">${app.esc(t.id)}<span class="pill ${app.esc(t.status)}">${app.esc(t.status)}</span>${t.project ? `<span class="pill">${app.esc(t.project)}</span>` : ""}${t.tag ? `<span class="pill">#${app.esc(t.tag)}</span>` : ""}</div>
              <div class="item-title" data-expand="${app.esc(t.id)}">${app.esc(t.title)}</div>
            </div>
            ${t.status === "open" ? `<button class="success" data-done="${app.esc(t.id)}">Done</button>` : ""}
          </div>
          ${detail ? `<div class="item-details">${app.esc(detail)}</div>` : ""}
        </div>`;
      }).join("");
    }
    if (errMsg) html += `<div class="err">${app.esc(errMsg)}</div>`;
    root.innerHTML = html;

    root.querySelectorAll("button[data-filter]").forEach(btn => {
      btn.onclick = () => { filter = btn.dataset.filter; render(); };
    });

    const refreshBtn = document.getElementById("refreshTasks");
    if (refreshBtn) refreshBtn.onclick = async () => {
      refreshBtn.disabled = true; refreshBtn.textContent = "…"; errMsg = "";
      try {
        const res = await app.callTool("adi_tasks_list", lastInput || {});
        if (res && res.isError) {
          errMsg = app.extractError(res);
        } else {
          const next = app.extractResultPayload(res);
          if (next && Array.isArray(next.tasks)) data = next;
        }
      } catch (e) { errMsg = e.message || String(e); }
      render();
    };

    root.querySelectorAll("[data-expand]").forEach(el => {
      el.onclick = async () => {
        const id = el.dataset.expand;
        if (expanded[id]) { delete expanded[id]; render(); return; }
        expanded[id] = "Loading details…";
        render();
        try {
          const res = await app.callTool("adi_tasks_show", { id });
          if (res && res.isError) {
            expanded[id] = "Error: " + app.extractError(res);
          } else {
            const payload = app.extractResultPayload(res);
            const task = payload && (payload.task || payload);
            expanded[id] = (task && (task.details || task.description)) || (payload && payload.text) || "No additional details.";
          }
        } catch (e) { expanded[id] = "Error: " + (e.message || String(e)); }
        render();
      };
    });

    root.querySelectorAll("button[data-done]").forEach(btn => {
      btn.onclick = async () => {
        const id = btn.dataset.done;
        btn.disabled = true; btn.textContent = "…"; errMsg = "";
        try {
          const res = await app.callTool("adi_tasks_complete", { id });
          if (res && res.isError) {
            errMsg = app.extractError(res);
          } else {
            const idx = tasks.findIndex(x => x.id === id);
            if (idx >= 0) tasks[idx].status = "done";
          }
        } catch (e) { errMsg = e.message || String(e); }
        render();
      };
    });
    app.reportSize();
  }

  app.onToolInput((args) => { lastInput = args || {}; });
  app.onToolResult((res) => {
    errMsg = res.isError ? app.extractError(res) : "";
    const payload = app.extractResultPayload(res);
    if (payload && !res.isError) data = payload;
    render();
  });
  render();
  app.connect("ADI Task Board");
})();
"#;

const KNOWLEDGE_CSS: &str = r#"
.search-bar { display: flex; gap: 6px; margin-bottom: 10px; }
.hit { border: 1px solid var(--color-border-primary, rgba(128,128,128,.22)); border-radius: 10px; padding: 10px 12px; margin-bottom: 8px; background: var(--color-background-secondary, rgba(128,128,128,.05)); }
.hit-title { font-weight: 600; cursor: pointer; }
.snippet { font-size: 13px; line-height: 1.45; margin-top: 6px; white-space: pre-wrap; word-break: break-word; }
.score { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: var(--color-background-tertiary, rgba(128,128,128,.15)); }
"#;

const KNOWLEDGE_BODY: &str =
    r#"<div id="root"><div class="muted">Loading ADI knowledge…</div></div>"#;

const KNOWLEDGE_JS: &str = r#"
(function(){
  const app = window.__adiApp;
  const root = document.getElementById("root");
  let data = (window.openai && window.openai.toolOutput) || null;
  let lastQuery = "";
  let expanded = {};
  let errMsg = "";

  function render() {
    if (!data) {
      root.innerHTML = `<div class="muted">${lastQuery ? `Searching “${app.esc(lastQuery)}”…` : "Loading ADI knowledge…"}</div>`;
      app.reportSize();
      return;
    }
    const query = data.query || lastQuery || "";
    const hits = Array.isArray(data.hits) ? data.hits : [];
    let html = `<form id="searchForm" class="search-bar"><input id="qInput" value="${app.esc(query)}" placeholder="Search ADI knowledge…" /><button type="submit">Search</button></form>`;
    if (!hits.length) {
      html += `<div class="muted">No matching knowledge notes.</div>`;
    } else {
      html += hits.map((h, i) => {
        const n = h.note || h;
        const key = `${n.base || ""}:${n.id || i}`;
        const score = data.semantic !== false && typeof h.score === "number" && h.score >= 0.01
          ? `<span class="score">${(h.score * 100).toFixed(0)}%</span>` : "";
        const full = expanded[key];
        const body = full !== undefined ? full : ((n.body || "").slice(0, 320) + ((n.body || "").length > 320 ? "…" : ""));
        return `<div class="hit">
          <div class="row">
            <span class="hit-title" data-base="${app.esc(n.base || "")}" data-id="${app.esc(n.id || "")}" data-key="${app.esc(key)}">${app.esc(n.title || n.id || "Untitled")}</span>
            ${score}
          </div>
          <div class="muted mono">${app.esc(n.base || "")}</div>
          <div class="snippet">${app.esc(body)}</div>
        </div>`;
      }).join("");
    }
    if (errMsg) html += `<div class="err">${app.esc(errMsg)}</div>`;
    root.innerHTML = html;

    const form = document.getElementById("searchForm");
    if (form) form.onsubmit = async (ev) => {
      ev.preventDefault();
      const inp = document.getElementById("qInput");
      const q = inp ? inp.value.trim() : "";
      if (!q) return;
      lastQuery = q; errMsg = "";
      const btn = form.querySelector("button");
      if (btn) { btn.disabled = true; btn.textContent = "…"; }
      try {
        const res = await app.callTool("adi_knowledge_search", { query: q });
        if (res && res.isError) {
          errMsg = app.extractError(res);
        } else {
          const next = app.extractResultPayload(res);
          if (next) { data = next; expanded = {}; }
        }
      } catch (e) { errMsg = e.message || String(e); }
      render();
    };

    root.querySelectorAll(".hit-title").forEach(el => {
      el.onclick = async () => {
        const key = el.dataset.key;
        const base = el.dataset.base;
        const id = el.dataset.id;
        if (expanded[key] !== undefined) { delete expanded[key]; render(); return; }
        if (!base || !id) return;
        expanded[key] = "Loading full note…";
        render();
        try {
          const res = await app.callTool("adi_knowledge_get", { base, id });
          if (res && res.isError) {
            expanded[key] = "Error: " + app.extractError(res);
          } else {
            const payload = app.extractResultPayload(res);
            const note = payload && (payload.note || payload);
            expanded[key] = (note && note.body) || (payload && payload.text) || "";
          }
        } catch (e) { expanded[key] = "Error: " + (e.message || String(e)); }
        render();
      };
    });
    app.reportSize();
  }

  app.onToolInput((args) => { if (args && args.query) lastQuery = args.query; });
  app.onToolResult((res) => {
    errMsg = res.isError ? app.extractError(res) : "";
    const payload = app.extractResultPayload(res);
    if (payload && !res.isError) data = payload;
    render();
  });
  render();
  app.connect("ADI Knowledge Viewer");
})();
"#;
