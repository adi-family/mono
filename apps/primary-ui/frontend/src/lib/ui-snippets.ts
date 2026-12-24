import type { ToolDto } from "./agents";
import {
  buildCspPolicy,
  buildInitialThemeStyleTag,
  buildToolResult,
  detectHostTheme,
  injectIntoHtmlHead,
  MCP_APP_PROTOCOL_VERSION,
} from "./mcp-apps";
import { settingsRequest } from "./settings-api";

export type ToolUiDto = {
  id: string;
  path: string;
  content: string;
  has_ui: boolean;
};

export type ToolRunResp = {
  id: string;
  exit_code?: number | null;
  ok: boolean;
  output: string;
};

export type ExtractedSnippet =
  | {
      kind: "inline";
      title?: string;
      html: string;
      data?: unknown;
    }
  | {
      kind: "tool-template";
      toolId: string;
      title?: string;
      data?: unknown;
    };

export const toolUiKey = (toolId: string, source?: string) =>
  ["adi-tool-ui", source ?? "", toolId] as const;

export async function loadToolUi(
  toolId: string,
  source?: string,
  signal?: AbortSignal,
): Promise<ToolUiDto> {
  return settingsRequest<ToolUiDto>(source, "/tools/ui/read", { id: toolId }, signal);
}

export async function saveToolUi(
  toolId: string,
  content: string,
  source?: string,
): Promise<ToolUiDto> {
  return settingsRequest<ToolUiDto>(source, "/tools/ui/write", { id: toolId, content });
}

/**
 * Invoke a registered `adi-tools` tool from inside its own `ui.html` snippet (`tools/call`),
 * returning a standard MCP `CallToolResult` shape.
 */
export async function runAdiToolAsCallResult(
  toolId: string,
  args: string[],
  source?: string,
  signal?: AbortSignal,
): Promise<{
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}> {
  const resp = await settingsRequest<ToolRunResp>(
    source,
    "/tools/run",
    { id: toolId, args },
    signal,
  );
  return buildToolResult(resp.output ?? "", resp.ok ? "ok" : "error");
}

/** Parse CLI args from a `tools/call` arguments object (`{ args: [...] }` or `{ flag: val }`). */
export function coerceToolCliArgs(rawArgs: Record<string, unknown>): string[] {
  if (Array.isArray(rawArgs.args)) {
    return rawArgs.args.map((item) => String(item));
  }
  const out: string[] = [];
  for (const [key, val] of Object.entries(rawArgs)) {
    if (val === undefined || val === null || val === false) continue;
    const flag = key.startsWith("-") ? key : `--${key.replace(/_/g, "-")}`;
    if (val === true) {
      out.push(flag);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        out.push(flag, String(item));
      }
    } else {
      out.push(flag, String(val));
    }
  }
  return out;
}

function parseTitleAttr(info: string): string | undefined {
  const match = /\btitle=(?:"([^"]+)"|'([^']+)'|([^\s]+))/i.exec(info);
  const raw = match?.[1] ?? match?.[2] ?? match?.[3];
  return raw?.trim() || undefined;
}

function parseJsonSnippetPayload(rawJson: string, fallbackTitle?: string): ExtractedSnippet | null {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const title =
      typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : fallbackTitle;
    if (typeof obj.html === "string" && obj.html.trim()) {
      return {
        kind: "inline",
        title,
        html: obj.html,
        ...(obj.data !== undefined ? { data: obj.data } : {}),
      };
    }
    if (typeof obj.tool === "string" && obj.tool.trim()) {
      return {
        kind: "tool-template",
        toolId: obj.tool.trim(),
        title,
        ...(obj.data !== undefined ? { data: obj.data } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Parse a fenced `adi-ui` or `adi-snippet` block (used both for tool stdout and assistant markdown).
 */
export function parseFencedSnippetBlock(
  lang: string,
  meta: string,
  body: string,
): ExtractedSnippet | null {
  const normalized = lang.trim().toLowerCase();
  if (normalized !== "adi-ui" && normalized !== "adi-snippet") return null;
  const trimmed = body.trim();
  if (!trimmed) return null;
  const title = parseTitleAttr(meta);
  if (normalized === "adi-snippet" && trimmed.startsWith("{")) {
    const structured = parseJsonSnippetPayload(trimmed, title);
    if (structured) return structured;
  }
  return {
    kind: "inline",
    title,
    html: trimmed,
  };
}

/**
 * Extract interactive UI snippets emitted by ANY agent tool (`Bash`, `PyCode`, `TsCode`, CLI tools,
 * etc.) via:
 *   1. Fenced ```adi-ui [title="..."] ... ``` or ```adi-snippet ... ``` blocks
 *   2. Line-prefixed `ADI_SNIPPET:{...}` JSON envelopes
 */
export function extractSnippetsFromOutput(output: string): ExtractedSnippet[] {
  if (!output) return [];
  const snippets: ExtractedSnippet[] = [];

  // 1. Fenced blocks (```adi-ui or ```adi-snippet)
  const fencePattern = /^(`{3,}|~{3,})(adi-ui|adi-snippet)([^\r\n]*)\r?\n([\s\S]*?)^\1[ \t]*$/gim;
  let stripped = output;
  const ranges: Array<[number, number]> = [];
  for (const match of output.matchAll(fencePattern)) {
    const [, , lang, meta, body] = match;
    const parsed = parseFencedSnippetBlock(lang, meta ?? "", body ?? "");
    if (parsed) {
      snippets.push(parsed);
      if (match.index !== undefined) {
        ranges.push([match.index, match.index + match[0].length]);
      }
    }
  }
  if (ranges.length) {
    let cursor = 0;
    const parts: string[] = [];
    for (const [start, end] of ranges) {
      parts.push(output.slice(cursor, start));
      cursor = end;
    }
    parts.push(output.slice(cursor));
    stripped = parts.join("\n");
  }

  // 2. Single-line `ADI_SNIPPET:{...}` sentinels (ergonomic for shell / jq / Python / TS scripts)
  const sentinelPattern = /^[ \t]*ADI_SNIPPET:[ \t]*(\{.*\})[ \t]*$/gm;
  for (const match of stripped.matchAll(sentinelPattern)) {
    const payload = match[1];
    if (!payload) continue;
    const parsed = parseJsonSnippetPayload(payload);
    if (parsed) snippets.push(parsed);
  }

  return snippets;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Detect whether a tool step (`Bash`, `PyCode`, `TsCode`, or shell command) ran one of the
 * registered `adi-tools` that declares a `ui.html` template (`has_ui === true`).
 */
export function matchAdiToolInvocation(
  stepName: string,
  stepInput: string,
  tools: ToolDto[] | undefined,
): ToolDto | null {
  if (!tools?.length) return null;
  const uiTools = tools.filter((t) => t.has_ui && !t.archived_at);
  if (!uiTools.length) return null;

  // Direct tool-name match (if a harness invokes a tool by its id/bin_name directly).
  const direct = uiTools.find((t) => t.id === stepName || t.bin_name === stepName);
  if (direct) return direct;

  // Command/code match inside Bash/shell/PyCode/TsCode arguments.
  if (!/(?:^|[._:-])(?:bash|shell|terminal|exec_command|exec|pycode|tscode)$/i.test(stepName)) {
    return null;
  }
  let command = stepInput;
  try {
    const parsed: unknown = JSON.parse(stepInput);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const text = obj.command ?? obj.cmd ?? obj.code;
      if (typeof text === "string") command = text;
    }
  } catch {
    // Raw command string.
  }
  if (!command.trim()) return null;

  // Prefer longer names first so `my-tool-v2` matches ahead of `my-tool`.
  const ordered = [...uiTools].sort((a, b) => b.bin_name.length - a.bin_name.length);
  for (const tool of ordered) {
    const idRe = escapeRegExp(tool.id);
    const binRe = escapeRegExp(tool.bin_name);
    // Match `adi-mono tools run <id>` / `adi tools run <id>`
    if (
      new RegExp(
        `\\badi(?:-mono)?\\s+tools\\s+run\\s+['"]?(?:${idRe}|${binRe})['"]?(?:\\s|$|[;&|])`,
      ).test(command)
    ) {
      return tool;
    }
    // Match direct bin invocation at command boundary or inside code cell string.
    if (new RegExp(`(?:^|[;&|\\n\\r\\s'"(\\/])${binRe}(?=[\\s'"\\),;&|\\n\\r]|$)`).test(command)) {
      return tool;
    }
  }
  return null;
}

export type FormMessageOptions = {
  title?: string;
  template?: string;
};

/**
 * Format form/selection values into a clean chat prompt.
 * - With `template`: interpolates `{field}` placeholders (arrays joined by `, `).
 * - Without `template`: unwraps a single `message`/`prompt` field, or formats a titled bullet list.
 */
export function formatFormChatMessage(
  values: Record<string, unknown>,
  options?: FormMessageOptions,
): string {
  const stringify = (val: unknown): string => {
    if (Array.isArray(val)) return val.map((item) => String(item)).join(", ");
    if (val === null || val === undefined) return "";
    return String(val);
  };

  if (options?.template && options.template.trim()) {
    return options.template
      .replace(/\{([a-zA-Z0-9_.-]+)\}/g, (_, key: string) => {
        if (!Object.hasOwn(values, key)) return "";
        return stringify(values[key]);
      })
      .trim();
  }

  const entries = Object.entries(values)
    .map(([key, val]) => [key, stringify(val).trim()] as const)
    .filter(([, val]) => val.length > 0);
  if (!entries.length) return "";

  if (
    !options?.title &&
    entries.length === 1 &&
    (entries[0][0] === "message" || entries[0][0] === "prompt")
  ) {
    return entries[0][1];
  }

  const lines = entries.map(([key, val]) => `- ${key}: ${val}`);
  return options?.title?.trim()
    ? `${options.title.trim()}:\n${lines.join("\n")}`
    : lines.join("\n");
}

/** The height of a frame until a view in it reports one: `DEFAULT_INLINE_HEIGHT` in McpAppFrame. */
const FIRST_FRAME_HEIGHT = 84;

const SNIPPET_BASE_STYLE = `<style id="__adi-snippet-base">
:where(*, *::before, *::after){box-sizing:border-box}
:where(html){color-scheme:light dark;background:transparent}
:where(body){
  margin:0;
  padding:14px 16px;
  font-family:var(--font-sans,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);
  font-size:13.5px;
  line-height:1.5;
  color:var(--color-text-primary,#f5f5f5);
  background:transparent;
  -webkit-font-smoothing:antialiased;
  font-variant-numeric:tabular-nums;
}
:root[data-adi-no-fill]>body{min-height:${FIRST_FRAME_HEIGHT}px !important}
:where(h1,h2,h3,h4){margin:0 0 8px;font-weight:600;line-height:1.3;letter-spacing:-0.01em;color:var(--color-text-primary)}
:where(h1){font-size:16px}:where(h2){font-size:14.5px}:where(h3,h4){font-size:13.5px}
:where(p){margin:0 0 10px;color:var(--color-text-primary)}:where(p:last-child){margin-bottom:0}
:where(small,.muted){font-size:12px;color:var(--color-text-secondary)}
:where(hr){border:0;border-top:1px solid var(--color-border-primary);margin:12px 0}
:where(a){color:var(--color-text-primary);text-decoration:underline;text-underline-offset:3px}
:where(code){
  font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:12px;
  padding:1px 5px;
  border-radius:5px;
  background:var(--color-background-tertiary);
  color:var(--color-text-primary);
}
:where(form){display:flex;flex-direction:column;gap:12px;margin:0}
:where(fieldset){
  margin:0;
  padding:12px;
  border:1px solid var(--color-border-primary);
  border-radius:10px;
  background:color-mix(in srgb,var(--color-background-tertiary) 45%,transparent);
  display:flex;
  flex-direction:column;
  gap:10px;
}
:where(legend){padding:0 6px;font-size:12px;font-weight:600;color:var(--color-text-secondary)}
:where(label){
  display:block;
  font-size:12px;
  font-weight:500;
  color:var(--color-text-secondary);
  margin-bottom:5px;
}
:where(label:has(> input[type="checkbox"]), label:has(> input[type="radio"])){
  display:inline-flex;
  align-items:center;
  gap:8px;
  margin-bottom:0;
  font-size:13px;
  font-weight:400;
  color:var(--color-text-primary);
  cursor:pointer;
  user-select:none;
}
:where(input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="submit"]):not([type="button"]):not([type="reset"]), select, textarea){
  width:100%;
  min-height:34px;
  padding:6px 10px;
  font:inherit;
  font-size:13px;
  line-height:1.4;
  color:var(--color-text-primary);
  background-color:var(--color-background-input,var(--color-background-primary));
  border:1px solid var(--color-border-secondary);
  border-radius:8px;
  outline:none;
  transition:border-color 120ms ease,box-shadow 120ms ease,background-color 120ms ease,opacity 120ms ease;
}
:where(textarea){min-height:76px;resize:vertical}
:where(select){
  appearance:none;
  -webkit-appearance:none;
  padding-right:30px;
  cursor:pointer;
  background-repeat:no-repeat;
  background-position:right 10px center;
  background-size:14px 14px;
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%238a8a8e' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6l4 4 4-4'/%3E%3C/svg%3E");
}
:where(select option, select optgroup){
  background-color:var(--color-background-secondary,#242426);
  color:var(--color-text-primary,#f5f5f5);
}
:where(input:not([type="checkbox"]):not([type="radio"]):hover:not(:disabled), select:hover:not(:disabled), textarea:hover:not(:disabled)){
  border-color:color-mix(in srgb,var(--color-text-secondary) 45%,var(--color-border-secondary));
}
:where(input:focus-visible, select:focus-visible, textarea:focus-visible, button:focus-visible){
  border-color:var(--color-ring-primary);
  box-shadow:0 0 0 2px color-mix(in srgb,var(--color-ring-primary) 28%,transparent);
  outline:none;
}
:where(input[type="checkbox"], input[type="radio"]){
  width:15px;
  height:15px;
  margin:0;
  flex-shrink:0;
  accent-color:var(--color-background-inverse);
  cursor:pointer;
}
:where(button, input[type="submit"], input[type="button"]){
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:6px;
  min-height:32px;
  padding:6px 12px;
  border-radius:8px;
  font:inherit;
  font-size:12.5px;
  font-weight:500;
  line-height:1.2;
  cursor:pointer;
  border:1px solid var(--color-border-secondary);
  background:var(--color-background-tertiary);
  color:var(--color-text-primary);
  transition:background-color 120ms ease,border-color 120ms ease,opacity 120ms ease,transform 80ms ease;
}
:where(button:hover:not(:disabled), input[type="submit"]:hover:not(:disabled), input[type="button"]:hover:not(:disabled)){
  background:color-mix(in srgb,var(--color-background-tertiary) 75%,var(--color-text-primary) 10%);
}
:where(button:active:not(:disabled), input[type="submit"]:active:not(:disabled)){transform:scale(0.985)}
:where(button[type="submit"], input[type="submit"], button.primary){
  background:var(--color-background-inverse);
  color:var(--color-text-inverse);
  border-color:transparent;
}
:where(button[type="submit"]:hover:not(:disabled), input[type="submit"]:hover:not(:disabled), button.primary:hover:not(:disabled)){
  opacity:0.9;
  background:var(--color-background-inverse);
}
:where(button:disabled, input:disabled, select:disabled, textarea:disabled){
  opacity:0.55;
  cursor:not-allowed;
}
:where(table){width:100%;border-collapse:collapse;font-size:12.5px}
:where(th,td){padding:7px 10px;text-align:left;border-bottom:1px solid var(--color-border-primary)}
:where(th){font-size:11.5px;font-weight:600;color:var(--color-text-secondary)}
form[data-adi-submitted="true"] :where(input,select,textarea,fieldset){opacity:0.72}
.adi-receipt{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  padding:8px 11px;
  border-radius:8px;
  border:1px solid color-mix(in srgb,var(--color-text-success,#34d399) 32%,transparent);
  background:color-mix(in srgb,var(--color-background-success,#34d399) 10%,transparent);
  color:var(--color-text-primary);
  font-size:12px;
}
.adi-receipt-main{display:flex;align-items:center;gap:7px;min-width:0;flex:1}
.adi-receipt-badge{
  display:inline-flex;
  align-items:center;
  gap:4px;
  font-weight:600;
  color:var(--color-text-success,#4ade80);
  flex-shrink:0;
}
.adi-receipt-text{
  color:var(--color-text-secondary);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.adi-receipt-edit{
  min-height:24px;
  padding:2px 8px;
  font-size:11.5px;
  border-radius:6px;
  background:transparent;
  border:1px solid var(--color-border-secondary);
  color:var(--color-text-secondary);
  flex-shrink:0;
}
.adi-receipt-edit:hover{color:var(--color-text-primary);background:var(--color-background-tertiary)}
.adi-inline-status{
  display:inline-flex;
  align-items:center;
  gap:5px;
  margin-top:6px;
  padding:3px 9px;
  border-radius:999px;
  font-size:11.5px;
  font-weight:500;
  border:1px solid color-mix(in srgb,var(--color-text-success,#34d399) 30%,transparent);
  background:color-mix(in srgb,var(--color-background-success,#34d399) 10%,transparent);
  color:var(--color-text-success,#4ade80);
  max-width:100%;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.adi-inline-status[data-state="sending"]{
  border-color:var(--color-border-secondary);
  background:var(--color-background-tertiary);
  color:var(--color-text-secondary);
}
.adi-inline-status[data-state="error"], .adi-error{
  margin-top:6px;
  padding:6px 10px;
  border-radius:8px;
  font-size:12px;
  border:1px solid color-mix(in srgb,var(--color-text-danger,#ef4444) 35%,transparent);
  background:color-mix(in srgb,var(--color-background-danger,#ef4444) 10%,transparent);
  color:var(--color-text-danger,#f87171);
}
[data-adi-sent="true"]{
  border-color:color-mix(in srgb,var(--color-text-success,#34d399) 40%,transparent) !important;
  color:var(--color-text-success,#4ade80) !important;
}
</style>`;

/**
 * Lightweight zero-boilerplate bootstrap injected into non-MCP snippets (`adi-ui`, `adi-snippet`,
 * and `adi-tools` `ui.html`). Automatically syncs host theme CSS variables, reports auto-resize
 * via `ResizeObserver`, wires declarative form/select/button chat triggers (`<form data-adi-chat>`,
 * `data-adi-prompt`, `data-adi-chat-on-change`, `data-adi-context-on-change`, `data-adi-send`,
 * `data-adi-context`) with settled confirmation receipts, and exposes `window.adiSnippet`.
 *
 * An inline frame is as tall as its view reports. A view that follows its frame is never shorter
 * than that, so the two could only ever grow. The script lets such a view get shorter in two ways:
 *
 * - `checkFill` recognises a body whose `min-height` follows the frame, as `100vh` does: no fixed
 *   one is within a pixel of two frame heights that are two or more apart. A report that finds it
 *   different from the frame starts over, since a frame also comes to match a fixed one that the
 *   app has changed. One in px on the body itself is fixed, even if it and the frame both changed
 *   before a report. While the view is inline, `FIRST_FRAME_HEIGHT` takes the place of the
 *   `min-height`. A `height` stays, as a part of the view that scrolls may have its limit from it.
 * - Any other view can only be measured in a short frame. After a close, one that is just as tall
 *   as its frame `asks` for `FIRST_FRAME_HEIGHT`. It looks again after a moment, because a frame
 *   that was last painted with that height sends no `resize`. The page jumps meanwhile, so a view
 *   asks only if its markup changed while it was expanded, and if it was not `shorter` than its
 *   expanded frame. That is the tallest one, as a frame may shrink before its view hears of the
 *   close.
 *
 * `checkSize` runs at every height of the frame, also when the body keeps its own. It changes the
 * root for a moment, to see how tall an expanded view is without its `min-height`. The `reportSize`
 * that apps can call must not: from an observer of the root it would go on forever.
 */
const ADI_SNIPPET_BOOTSTRAP = `<script>(function(){
if(window.adiSnippet)return;
let nextId=800000;const pending=new Map();
const dataListeners=[];const themeListeners=[];
let curData=null,curInput={},curResult=null,curTheme=document.documentElement.dataset.theme||"dark",curMode="inline";
let filled=0,fills=false,markup="",tallest=0,shorter=false,asks=false;
function post(m){if(window.parent&&window.parent!==window)window.parent.postMessage(m,"*");}
function req(method,params,timeoutMs){return new Promise((resolve,reject)=>{const id=nextId++;pending.set(id,{resolve,reject});post({jsonrpc:"2.0",id,method,params:params||{}});setTimeout(()=>{if(pending.has(id)){pending.delete(id);reject(new Error("Timed out: "+method));}},timeoutMs||45000);});}
function applyCtx(ctx){if(!ctx||typeof ctx!=="object")return;if(ctx.displayMode)setMode(ctx.displayMode);if(ctx.theme==="dark"||ctx.theme==="light"){curTheme=ctx.theme;document.documentElement.dataset.theme=ctx.theme;document.documentElement.classList.toggle("dark",ctx.theme==="dark");document.documentElement.classList.toggle("light",ctx.theme==="light");document.documentElement.style.colorScheme=ctx.theme;themeListeners.forEach(fn=>{try{fn(curTheme);}catch(_){}});}const vars=ctx.styles&&ctx.styles.variables;if(vars&&typeof vars==="object"){for(const[k,v]of Object.entries(vars)){if(k.startsWith("--")&&typeof v==="string")document.documentElement.style.setProperty(k,v);}}}
function setMode(mode){
  if(mode===curMode)return;
  const now=document.body?document.body.outerHTML:"";
  asks=mode==="inline"&&!shorter&&now!==markup;
  curMode=mode;markup=now;tallest=0;shorter=false;
}
function checkFill(){
  const body=document.body;if(fills||!body)return;
  const frame=window.innerHeight,same=!body.style.minHeight.endsWith("px")&&Math.abs(parseFloat(getComputedStyle(body).minHeight)-frame)<1;
  fills=same&&filled>0&&Math.abs(frame-filled)>=2;
  filled=same?filled||frame:0;
}
function measure(noFill){
  document.documentElement.toggleAttribute("data-adi-no-fill",noFill);
  return Math.ceil(Math.max(document.body?document.body.scrollHeight:0,44));
}
function reportSize(){
  checkFill();
  const frame=window.innerHeight;
  let h=measure(fills&&curMode==="inline");
  asks=asks&&frame>${FIRST_FRAME_HEIGHT}&&Math.abs(h-frame)<2;
  if(asks){h=${FIRST_FRAME_HEIGHT};setTimeout(()=>{if(asks)reportSize();},50);}
  const w=Math.ceil(document.documentElement?document.documentElement.scrollWidth:0);
  post({jsonrpc:"2.0",method:"ui/notifications/size-changed",params:{width:w,height:h}});
}
function checkSize(){
  reportSize();
  const frame=window.innerHeight;
  if(curMode==="inline"||frame<tallest)return;
  tallest=frame;
  shorter=measure(fills)<frame-1;
  measure(false);
}
function extractData(res){if(!res||typeof res!=="object")return null;if(res.structuredContent!==undefined)return res.structuredContent;const txt=Array.isArray(res.content)?res.content.filter(c=>c&&c.type==="text"&&typeof c.text==="string").map(c=>c.text).join("\\n"):"";if(txt){try{return JSON.parse(txt);}catch(_){}return txt;}return null;}
function serializeForm(form,submitter){
  const out={};if(!form||!(form instanceof HTMLFormElement))return out;
  const fd=new FormData(form);
  if(submitter&&submitter.name&&!fd.has(submitter.name)){fd.append(submitter.name,submitter.value||"");}
  for(const[k,v]of fd.entries()){const s=typeof v==="string"?v:(v&&v.name)||"";if(Object.prototype.hasOwnProperty.call(out,k)){out[k]=Array.isArray(out[k])?out[k].concat(s):[out[k],s];}else{out[k]=s;}}
  return out;
}
function formatMessage(values,opts){
  opts=opts||{};
  if(typeof values==="string")return values.trim();
  if(!values||typeof values!=="object")return "";
  const str=v=>Array.isArray(v)?v.map(String).join(", "):(v==null?"":String(v));
  if(opts.template&&String(opts.template).trim()){
    return String(opts.template).replace(/\\{([a-zA-Z0-9_.-]+)\\}/g,(_,k)=>Object.prototype.hasOwnProperty.call(values,k)?str(values[k]):"").trim();
  }
  const entries=Object.entries(values).map(([k,v])=>[k,str(v).trim()]).filter(([,v])=>v.length>0);
  if(!entries.length)return "";
  if(!opts.title&&entries.length===1&&(entries[0][0]==="message"||entries[0][0]==="prompt"))return entries[0][1];
  const lines=entries.map(([k,v])=>"- "+k+": "+v);
  return opts.title&&String(opts.title).trim()?String(opts.title).trim()+":\\n"+lines.join("\\n"):lines.join("\\n");
}
function controlLabel(el){
  if(el.dataset&&el.dataset.adiLabel)return el.dataset.adiLabel;
  if(el.tagName==="SELECT"){const opt=el.selectedOptions&&el.selectedOptions[0];return opt?(opt.textContent||opt.value||"").trim():"";}
  if(el.id){const lbl=document.querySelector('label[for="'+CSS.escape(el.id)+'"]');if(lbl&&lbl.textContent)return lbl.textContent.trim();}
  const wrap=el.closest&&el.closest("label");if(wrap&&wrap.textContent)return wrap.textContent.trim();
  return (el.value||"").trim();
}
function setFormReceipt(form,mode,previewText,locked){
  const prevErr=form.querySelector(":scope > .adi-error");if(prevErr)prevErr.remove();
  let bar=form.querySelector(":scope > .adi-receipt");
  if(!bar){bar=document.createElement("div");bar.className="adi-receipt";form.appendChild(bar);}
  bar.textContent="";
  const main=document.createElement("div");main.className="adi-receipt-main";
  const badge=document.createElement("span");badge.className="adi-receipt-badge";
  badge.textContent=mode==="context"?"✓ Attached":"✓ Sent";
  const txt=document.createElement("span");txt.className="adi-receipt-text";
  txt.textContent=previewText.replace(/\\s+/g," ").slice(0,120);
  main.appendChild(badge);main.appendChild(txt);bar.appendChild(main);
  if(!locked){
    const editBtn=document.createElement("button");editBtn.type="button";editBtn.className="adi-receipt-edit";
    editBtn.textContent="Edit";
    editBtn.onclick=()=>{
      delete form.dataset.adiSubmitted;
      form.querySelectorAll("input,select,textarea,button").forEach(el=>{
        if(el.dataset&&el.dataset.adiWasDisabled==="1")return;
        el.disabled=false;
      });
      bar.remove();
      setTimeout(reportSize,0);
    };
    bar.appendChild(editBtn);
  }
  form.dataset.adiSubmitted="true";
  form.querySelectorAll("input,select,textarea,button").forEach(el=>{
    if(bar.contains(el))return;
    if(el.disabled)el.dataset.adiWasDisabled="1";
    el.disabled=true;
  });
  setTimeout(reportSize,0);
}
function setFormError(form,msg){
  let err=form.querySelector(":scope > .adi-error");
  if(!err){err=document.createElement("div");err.className="adi-error";err.setAttribute("role","alert");form.appendChild(err);}
  err.textContent=msg||"Could not send message.";
  setTimeout(reportSize,0);
}
function setInlineStatus(el,state,text){
  const anchor=el.closest("label")||el;
  let pill=anchor.nextElementSibling;
  if(!pill||!pill.classList.contains("adi-inline-status")){
    pill=document.createElement("div");
    pill.className="adi-inline-status";
    anchor.insertAdjacentElement("afterend",pill);
  }
  pill.dataset.state=state;
  pill.textContent=text;
  setTimeout(reportSize,0);
}
function triggerChat(messageOrData,opts){
  opts=opts||{};
  const text=formatMessage(messageOrData,opts);
  if(opts.mode==="context")return api.updateModelContext(text);
  if(!text)return Promise.resolve(null);
  return api.sendMessage(text);
}
function sendForm(form,opts){
  opts=opts||{};
  const values=serializeForm(form,opts.submitter);
  return triggerChat(values,{
    title:opts.title||(form&&form.dataset&&form.dataset.adiTitle)||undefined,
    template:opts.template||(form&&form.dataset&&(form.dataset.adiPrompt||form.dataset.adiTemplate))||undefined,
    mode:opts.mode||(form&&form.dataset&&form.dataset.adiMode)||(form&&form.hasAttribute&&form.hasAttribute("data-adi-context")?"context":"send")
  });
}
const api={
  get data(){return curData;},
  get input(){return curInput;},
  get result(){return curResult;},
  get theme(){return curTheme;},
  onData(fn){dataListeners.push(fn);if(curData!==null||curResult!==null){try{fn(curData,curResult);}catch(_){}}},
  onTheme(fn){themeListeners.push(fn);try{fn(curTheme);}catch(_){}},
  sendMessage(text){return req("ui/message",{role:"user",content:[{type:"text",text:String(text)}]});},
  updateModelContext(text){return req("ui/update-model-context",{content:text?[{type:"text",text:String(text)}]:[]});},
  openLink(url){return req("ui/open-link",{url:String(url)});},
  setDisplayMode(mode){return req("ui/request-display-mode",{mode:mode==="fullscreen"?"fullscreen":"inline"});},
  callTool(nameOrArgs,maybeArgs){if(Array.isArray(nameOrArgs))return req("tools/call",{name:"self",arguments:{args:nameOrArgs}});if(typeof nameOrArgs==="string")return req("tools/call",{name:nameOrArgs,arguments:maybeArgs||{}});return req("tools/call",{name:"self",arguments:nameOrArgs||{}});},
  serializeForm,
  formatMessage,
  triggerChat,
  sendForm,
  reportSize
};
window.adiSnippet=api;
function bindDeclarativeTriggers(){
  document.addEventListener("submit",(ev)=>{
    const form=ev.target;
    if(!(form instanceof HTMLFormElement))return;
    if(form.dataset&&form.dataset.adiChat==="false")return;
    const optedIn=form.hasAttribute("data-adi-chat")||form.hasAttribute("data-adi-context")||form.hasAttribute("data-adi-prompt")||form.hasAttribute("data-adi-template")||form.getAttribute("data-adi-action")==="chat";
    if(!optedIn&&ev.defaultPrevented)return;
    if(!optedIn&&form.onsubmit)return;
    ev.preventDefault();
    const submitter=ev.submitter instanceof HTMLElement?ev.submitter:null;
    const mode=(submitter&&submitter.dataset&&submitter.dataset.adiMode)||(form.dataset&&form.dataset.adiMode)||(form.hasAttribute("data-adi-context")?"context":"send");
    const template=(submitter&&submitter.dataset&&(submitter.dataset.adiPrompt||submitter.dataset.adiTemplate))||(form.dataset&&(form.dataset.adiPrompt||form.dataset.adiTemplate))||undefined;
    const title=(submitter&&submitter.dataset&&submitter.dataset.adiTitle)||(form.dataset&&form.dataset.adiTitle)||undefined;
    const values=serializeForm(form,submitter);
    const preview=formatMessage(values,{template,title});
    if(mode==="send"&&!preview)return;
    const prevDisabled=submitter&&"disabled"in submitter?submitter.disabled:false;
    const prevText=submitter?submitter.textContent:"";
    if(submitter&&"disabled"in submitter){submitter.disabled=true;submitter.textContent="Sending…";}
    triggerChat(preview,{mode}).then(()=>{
      if(submitter){submitter.textContent=prevText;}
      setFormReceipt(form,mode,preview,form.hasAttribute("data-adi-once"));
      form.dispatchEvent(new CustomEvent("adi:sent",{bubbles:true,detail:{mode,text:preview}}));
    }).catch((err)=>{
      if(submitter&&"disabled"in submitter){submitter.disabled=prevDisabled;submitter.textContent=prevText;}
      setFormError(form,err&&err.message?err.message:"Failed to send.");
    });
  });
  document.addEventListener("change",(ev)=>{
    const el=ev.target;
    if(!(el instanceof HTMLElement))return;
    const sendAttr=el.getAttribute("data-adi-chat-on-change");
    const ctxAttr=el.getAttribute("data-adi-context-on-change");
    if(sendAttr===null&&ctxAttr===null)return;
    const mode=sendAttr!==null?"send":"context";
    const tpl=(sendAttr!==null?sendAttr:ctxAttr)||"";
    const isCheck=el instanceof HTMLInputElement&&(el.type==="checkbox"||el.type==="radio");
    if(el instanceof HTMLInputElement&&el.type==="radio"&&!el.checked)return;
    const rawVal=isCheck?(el.checked?(el.value&&el.value!=="on"?el.value:"true"):""):("value"in el?String(el.value||""):"");
    if(mode==="send"&&!rawVal.trim()&&!el.hasAttribute("data-adi-allow-empty"))return;
    if(mode==="send"&&el.dataset&&el.dataset.adiLastSent===rawVal)return;
    const form=el.closest("form");
    const formVals=form?serializeForm(form):{};
    const name=el.getAttribute("name")||el.id||"selection";
    const label=controlLabel(el);
    const values=Object.assign({},formVals,{[name]:rawVal,value:rawVal,label,name,checked:isCheck?String(el.checked):""});
    const title=(el.dataset&&el.dataset.adiTitle)||(form&&form.dataset&&form.dataset.adiTitle)||undefined;
    let text="";
    if(tpl.trim()){text=formatMessage(values,{template:tpl,title});}
    else if(rawVal.trim()){text=formatMessage({[name]:label&&label!==rawVal?label+" ("+rawVal+")":rawVal},{title});}
    if(mode==="send"&&!text)return;
    if("disabled"in el)el.disabled=true;
    setInlineStatus(el,"sending",mode==="context"?"Updating…":"Sending…");
    triggerChat(text,{mode}).then(()=>{
      if(el.dataset)el.dataset.adiLastSent=rawVal;
      if("disabled"in el&&!el.hasAttribute("data-adi-once"))el.disabled=false;
      const summary=label||rawVal;
      setInlineStatus(el,"ok",mode==="context"?(text?"✓ Context: "+summary:"Context cleared"):"✓ Sent: "+summary);
      el.dispatchEvent(new CustomEvent("adi:sent",{bubbles:true,detail:{mode,value:rawVal,label,text}}));
    }).catch((err)=>{
      if("disabled"in el)el.disabled=false;
      setInlineStatus(el,"error",(err&&err.message)||"Failed to send");
    });
  });
  document.addEventListener("click",(ev)=>{
    const target=ev.target instanceof Element?ev.target.closest("[data-adi-send],[data-adi-chat],[data-adi-context]"):null;
    if(!target||target.tagName==="FORM")return;
    const sendAttr=target.getAttribute("data-adi-send");
    const chatAttr=target.getAttribute("data-adi-chat");
    const ctxAttr=target.getAttribute("data-adi-context");
    const mode=ctxAttr!==null&&sendAttr===null&&chatAttr===null?"context":"send";
    const tpl=sendAttr!==null?sendAttr:(chatAttr!==null?chatAttr:ctxAttr)||"";
    if(!tpl.trim())return;
    ev.preventDefault();
    const form=target.closest("form");
    const values=Object.assign({},form?serializeForm(form):{},target.dataset||{});
    const text=formatMessage(values,{template:tpl});
    if(!text&&mode==="send")return;
    const prevDisabled="disabled"in target?target.disabled:false;
    const origText=target.dataset&&target.dataset.adiOrigText?target.dataset.adiOrigText:(target.textContent||"");
    if(target.dataset)target.dataset.adiOrigText=origText;
    if("disabled"in target)target.disabled=true;
    target.textContent=mode==="context"?"Attaching…":"Sending…";
    triggerChat(text,{mode}).then(()=>{
      target.setAttribute("data-adi-sent","true");
      target.textContent=mode==="context"?"✓ Attached":"✓ Sent";
      if(!target.hasAttribute("data-adi-once")){
        setTimeout(()=>{
          if("disabled"in target)target.disabled=prevDisabled;
          target.textContent=origText;
          target.removeAttribute("data-adi-sent");
        },2200);
      }
      target.dispatchEvent(new CustomEvent("adi:sent",{bubbles:true,detail:{mode,text}}));
    }).catch(()=>{
      if("disabled"in target)target.disabled=prevDisabled;
      target.textContent=origText;
    });
  });
}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",bindDeclarativeTriggers,{once:true});else bindDeclarativeTriggers();
let initialized=false,initInFlight=false,initAttempts=0,retryTimer=null,observed=false;
function observeSize(){
  if(!observed&&typeof ResizeObserver==="function"&&document.body){
    observed=true;
    new ResizeObserver(checkSize).observe(document.body);
    window.addEventListener("resize",checkSize);
  }
  checkSize();
  if(typeof requestAnimationFrame==="function")requestAnimationFrame(checkSize);
}
function startInit(){
  if(initialized||initInFlight)return;
  if(retryTimer!==null){clearTimeout(retryTimer);retryTimer=null;}
  initInFlight=true;
  initAttempts+=1;
  req("ui/initialize",{protocolVersion:"${MCP_APP_PROTOCOL_VERSION}",appInfo:{name:"ADI Snippet",version:"1.0.0"},appCapabilities:{}},1500).then((init)=>{
    initInFlight=false;
    if(initialized)return;
    initialized=true;
    if(init&&init.hostContext)applyCtx(init.hostContext);
    post({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}});
    observeSize();
  }).catch(()=>{
    initInFlight=false;
    if(!initialized&&initAttempts<6){
      const delay=Math.min(1500,100*Math.pow(2,initAttempts-1));
      retryTimer=setTimeout(startInit,delay);
    }
  });
}
window.addEventListener("message",(ev)=>{const m=ev.data;if(!m||typeof m!=="object"||m.jsonrpc!=="2.0")return;
if(m.id!==undefined&&!m.method&&pending.has(m.id)){const e=pending.get(m.id);pending.delete(m.id);if(m.error)e.reject(new Error(m.error.message||"RPC error"));else e.resolve(m.result);return;}
if(m.method==="ping"&&m.id!==undefined){post({jsonrpc:"2.0",id:m.id,result:{}});return;}
if(m.method==="ui/notifications/host-ready"){if(!initialized)startInit();reportSize();return;}
if(m.method==="ui/notifications/host-context-changed"){applyCtx(m.params);setTimeout(checkSize,0);}
if(m.method==="ui/notifications/tool-input"&&m.params){curInput=m.params.arguments||{};}
if(m.method==="ui/notifications/tool-result"&&m.params){curResult=m.params;curData=extractData(m.params);dataListeners.forEach(fn=>{try{fn(curData,curResult);}catch(_){}});setTimeout(reportSize,0);}
});
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",observeSize,{once:true});else observeSize();
window.addEventListener("load",observeSize,{once:true});
if(document.fonts&&document.fonts.ready)document.fonts.ready.then(reportSize).catch(()=>{});
startInit();
})();</script>`;

/**
 * Prepare a non-MCP tool or inline snippet HTML document with strict no-network CSP, first-paint
 * ADI theme variables, cohesive native form/control styles, and the `window.adiSnippet` bridge.
 */
export function prepareSnippetHtml(html: string): string {
  const theme = detectHostTheme();
  const policy = buildCspPolicy().replace(/"/g, "&quot;");
  const injected = `<meta http-equiv="Content-Security-Policy" content="${policy}" />${buildInitialThemeStyleTag()}${SNIPPET_BASE_STYLE}${ADI_SNIPPET_BOOTSTRAP}`;
  return injectIntoHtmlHead(html, injected, theme);
}
