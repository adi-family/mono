import { settingsRequest } from "./settings-api";

export const MCP_APP_PROTOCOL_VERSION = "2026-01-26";
export const MCP_APP_MIME = "text/html;profile=mcp-app";
export const SKYBRIDGE_MIME = "text/html+skybridge";

export type McpAppToolDto = {
  name: string;
  title?: string | null;
  description?: string | null;
  input_schema?: Record<string, unknown>;
  ui_resource_uri?: string | null;
  visibility?: string[];
  read_only?: boolean;
};

export type McpAppToolsResp = {
  server_id: string;
  tools: McpAppToolDto[];
};

export type McpAppServerCatalogDto = {
  server_id: string;
  tools: McpAppToolDto[];
  error?: string | null;
};

export type McpAppAgentCatalogResp = {
  agent: string;
  servers: McpAppServerCatalogDto[];
};

export type McpAppCspDto = {
  connect_domains?: string[];
  resource_domains?: string[];
  frame_domains?: string[];
  base_uri_domains?: string[];
};

export type McpAppResourceResp = {
  uri: string;
  mime_type: string;
  html: string;
  prefers_border?: boolean | null;
  csp?: McpAppCspDto;
  permissions?: Record<string, unknown>;
  domain?: string | null;
};

export type McpAppRpcResp = {
  result: unknown;
};

export type McpAppDisplayMode = "inline" | "fullscreen";

export type McpAppModelContext = {
  frameKey?: string;
  serverId: string;
  toolName: string;
  text: string;
  structuredContent?: Record<string, unknown>;
};

export const mcpAppAgentCatalogKey = (agent: string, source?: string) =>
  ["mcp-app-agent-catalog", source ?? "", agent] as const;

export const mcpAppToolsKey = (serverId: string, agent?: string, source?: string) =>
  ["mcp-app-tools", source ?? "", serverId, agent ?? ""] as const;

export const mcpAppResourceKey = (serverId: string, uri: string, agent?: string, source?: string) =>
  ["mcp-app-resource", source ?? "", serverId, agent ?? "", uri] as const;

export async function loadMcpAppAgentCatalog(
  agent: string,
  source?: string,
  signal?: AbortSignal,
): Promise<McpAppAgentCatalogResp> {
  return settingsRequest<McpAppAgentCatalogResp>(
    source,
    "/mcp/app/agent-catalog",
    { agent },
    signal,
  );
}

export async function loadMcpAppTools(
  serverId: string,
  agent?: string,
  source?: string,
  refresh = false,
  signal?: AbortSignal,
): Promise<McpAppToolsResp> {
  return settingsRequest<McpAppToolsResp>(
    source,
    "/mcp/app/tools",
    { server_id: serverId, ...(agent ? { agent } : {}), refresh },
    signal,
  );
}

export async function loadMcpAppResource(
  serverId: string,
  uri: string,
  agent?: string,
  source?: string,
  signal?: AbortSignal,
): Promise<McpAppResourceResp> {
  return settingsRequest<McpAppResourceResp>(
    source,
    "/mcp/app/resource",
    { server_id: serverId, uri, ...(agent ? { agent } : {}) },
    signal,
  );
}

export async function listMcpAppResources(
  serverId: string,
  agent?: string,
  source?: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const resp = await settingsRequest<McpAppRpcResp>(
    source,
    "/mcp/app/resources",
    { server_id: serverId, ...(agent ? { agent } : {}) },
    signal,
  );
  return resp.result;
}

export async function readMcpAppRawResource(
  serverId: string,
  uri: string,
  agent?: string,
  source?: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const resp = await settingsRequest<McpAppRpcResp>(
    source,
    "/mcp/app/resource/raw",
    { server_id: serverId, uri, ...(agent ? { agent } : {}) },
    signal,
  );
  return resp.result;
}

export async function callMcpAppTool(
  serverId: string,
  tool: string,
  args: Record<string, unknown>,
  agent?: string,
  source?: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const resp = await settingsRequest<McpAppRpcResp>(
    source,
    "/mcp/app/call",
    { server_id: serverId, tool, arguments: args, ...(agent ? { agent } : {}) },
    signal,
  );
  return resp.result;
}

export type MatchedMcpAppTool = {
  serverId: string;
  tool: McpAppToolDto;
  resourceUri: string;
};

/**
 * Match a transcript tool step name (Claude `mcp__<server>__<tool>`, Antigravity
 * `mcp_<server>_<tool>`, Codex `<server>.<tool>`, or `<server>:<tool>` / `<server>/<tool>`)
 * against an agent's MCP Apps catalog.
 */
export function matchMcpToolStep(
  stepName: string,
  servers: McpAppServerCatalogDto[] | undefined,
): MatchedMcpAppTool | null {
  if (!stepName || !servers?.length) return null;
  const trimmed = stepName.trim();
  if (!trimmed) return null;

  // Sort longer server ids first so prefix matching is unambiguous (e.g. `foo_bar` before `foo`).
  const ordered = [...servers].sort((a, b) => b.server_id.length - a.server_id.length);
  for (const server of ordered) {
    if (!server.tools.length) continue;
    const id = server.server_id;
    const normalized = id.replace(/[^a-zA-Z0-9_]/g, "_");
    const prefixes = [
      `mcp__${id}__`,
      ...(normalized !== id ? [`mcp__${normalized}__`] : []),
      `mcp_${id}_`,
      ...(normalized !== id ? [`mcp_${normalized}_`] : []),
      `${id}.`,
      `${id}:`,
      `${id}/`,
    ];
    for (const prefix of prefixes) {
      if (!trimmed.startsWith(prefix)) continue;
      const candidateTool = trimmed.slice(prefix.length);
      if (!candidateTool) continue;
      const match =
        server.tools.find(
          (tool) => tool.name === candidateTool && typeof tool.ui_resource_uri === "string",
        ) ??
        server.tools.find(
          (tool) =>
            tool.name.replace(/[^a-zA-Z0-9_]/g, "_") === candidateTool &&
            typeof tool.ui_resource_uri === "string",
        );
      if (match?.ui_resource_uri) {
        return { serverId: id, tool: match, resourceUri: match.ui_resource_uri };
      }
    }
  }
  return null;
}

/** Parse a tool step's serialized input into a plain JSON object for `ui/notifications/tool-input`. */
export function parseToolInput(input: string): Record<string, unknown> {
  const trimmed = input.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { input: parsed };
  } catch {
    return { input };
  }
}

/** Build a spec-compliant MCP `CallToolResult` from a transcript tool step's output string. */
export function buildToolResult(
  output: string,
  status: string,
): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
} {
  const isError = status === "error";
  const trimmed = output.trim();
  if (!trimmed) {
    return { content: [], ...(isError ? { isError: true } : {}) };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      // Codex and raw MCP responses already carry CallToolResult shape (`content` / `structuredContent`).
      if (
        Array.isArray(obj.content) ||
        (obj.structuredContent && typeof obj.structuredContent === "object")
      ) {
        const content = Array.isArray(obj.content)
          ? (obj.content as Array<{ type: "text"; text: string }>)
          : [{ type: "text" as const, text: trimmed }];
        return {
          content,
          ...(obj.structuredContent && typeof obj.structuredContent === "object"
            ? { structuredContent: obj.structuredContent as Record<string, unknown> }
            : {}),
          ...(isError || obj.isError === true ? { isError: true } : {}),
        };
      }
      return {
        content: [{ type: "text", text: trimmed }],
        structuredContent: obj,
        ...(isError ? { isError: true } : {}),
      };
    }
  } catch {
    // Plain text output.
  }
  return {
    content: [{ type: "text", text: output }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Validate a CSP origin entry per MCP Apps spec: bare `http(s)` or `ws(s)` origin, optionally with
 * a leading `*.` subdomain wildcard and `:port`. Paths, quotes, keywords, and semicolons are
 * dropped silently.
 */
export function sanitizeCspOrigin(entry: string): string | null {
  const trimmed = entry.trim();
  if (!trimmed || /[\s'";,\\/]/.test(trimmed.replace(/^(https?|wss?):\/\//i, ""))) {
    return null;
  }
  const match =
    /^(https?|wss?):\/\/(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*|localhost)(?::(\d{1,5}))?$/i.exec(
      trimmed,
    );
  if (!match) return null;
  const [, scheme, wildcard = "", host, port] = match;
  if (port) {
    const num = Number(port);
    if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  }
  return `${scheme.toLowerCase()}://${wildcard}${host.toLowerCase()}${port ? `:${port}` : ""}`;
}

function sanitizeOrigins(list?: string[]): string[] {
  if (!list?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const clean = sanitizeCspOrigin(item);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/** Build a strict Content Security Policy string from `_meta.ui.csp`. */
export function buildCspPolicy(csp?: McpAppCspDto): string {
  const resources = sanitizeOrigins(csp?.resource_domains);
  const connect = sanitizeOrigins(csp?.connect_domains);
  const frames = sanitizeOrigins(csp?.frame_domains);
  const baseUri = sanitizeOrigins(csp?.base_uri_domains);

  const join = (base: string[], extra: string[]) => [...base, ...extra].join(" ");
  const directives = [
    "default-src 'none'",
    `script-src ${join(["'unsafe-inline'"], resources)}`,
    `style-src ${join(["'unsafe-inline'"], resources)}`,
    `img-src ${join(["data:", "blob:"], resources)}`,
    `font-src ${join(["data:", "blob:"], resources)}`,
    `media-src ${join(["data:", "blob:"], resources)}`,
    `connect-src ${connect.length ? connect.join(" ") : "'none'"}`,
    `frame-src ${frames.length ? frames.join(" ") : "'none'"}`,
    `base-uri ${baseUri.length ? baseUri.join(" ") : "'none'"}`,
    "form-action 'none'",
    "object-src 'none'",
  ];
  return directives.join("; ");
}

/** Map declared `_meta.ui.permissions` onto safe iframe `allow` feature tokens. */
export function buildIframeAllow(permissions?: Record<string, unknown>): string {
  if (!permissions || typeof permissions !== "object") return "";
  const allowed: string[] = [];
  const mapping: Record<string, string> = {
    clipboardWrite: "clipboard-write",
    "clipboard-write": "clipboard-write",
    camera: "camera",
    microphone: "microphone",
    geolocation: "geolocation",
  };
  for (const [key, policy] of Object.entries(mapping)) {
    if (
      Object.hasOwn(permissions, key) &&
      permissions[key] !== false &&
      !allowed.includes(policy)
    ) {
      allowed.push(policy);
    }
  }
  return allowed.join("; ");
}

/**
 * Legacy `window.openai` Skybridge shim injected only for `text/html+skybridge` resources so older
 * OpenAI widgets also render and invoke `callTool` over the standard MCP Apps bridge.
 */
const SKYBRIDGE_SHIM_SCRIPT = `<script>(function(){
if(window.openai)return;
let nextId=900000;const pending=new Map();
function req(method,params,timeoutMs){return new Promise((resolve,reject)=>{const id=nextId++;pending.set(id,{resolve,reject});window.parent.postMessage({jsonrpc:"2.0",id,method,params:params||{}},"*");if(timeoutMs){setTimeout(()=>{if(pending.has(id)){pending.delete(id);reject(new Error("Timed out: "+method));}},timeoutMs);}});}
const api={toolInput:{},toolOutput:null,theme:"light",callTool:(name,args)=>req("tools/call",{name,arguments:args||{}}),sendFollowUpMessage:(p)=>req("ui/message",{role:"user",content:[{type:"text",text:typeof p==="string"?p:(p&&p.prompt)||""}]})};
window.openai=api;
let initialized=false,initInFlight=false,initAttempts=0,retryTimer=null;
function startInit(){
if(initialized||initInFlight)return;
if(retryTimer!==null){clearTimeout(retryTimer);retryTimer=null;}
initInFlight=true;initAttempts+=1;
req("ui/initialize",{protocolVersion:"${MCP_APP_PROTOCOL_VERSION}",appInfo:{name:"SkybridgeWidget",version:"1.0.0"},appCapabilities:{}},1500).then((init)=>{initInFlight=false;if(initialized)return;initialized=true;if(init&&init.hostContext&&init.hostContext.theme)api.theme=init.hostContext.theme;window.parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}},"*");}).catch(()=>{initInFlight=false;if(!initialized&&initAttempts<6){retryTimer=setTimeout(startInit,Math.min(1500,100*Math.pow(2,initAttempts-1)));}});
}
window.addEventListener("message",(ev)=>{const m=ev.data;if(!m||m.jsonrpc!=="2.0")return;
if(m.id!==undefined&&!m.method&&pending.has(m.id)){const e=pending.get(m.id);pending.delete(m.id);if(m.error)e.reject(new Error(m.error.message||"RPC error"));else e.resolve(m.result);return;}
if(m.method==="ui/notifications/host-ready"){if(!initialized)startInit();return;}
if(m.method==="ui/notifications/tool-input"&&m.params){api.toolInput=m.params.arguments||{};}
if(m.method==="ui/notifications/tool-result"&&m.params){api.toolOutput=m.params.structuredContent||m.params;window.dispatchEvent(new CustomEvent("openai:set_globals",{detail:{globals:{toolOutput:api.toolOutput}}}));}
if(m.method==="ui/notifications/host-context-changed"&&m.params&&m.params.theme){api.theme=m.params.theme;}
});
startInit();
})();</script>`;

export function detectHostTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "dark";
  const root = document.documentElement;
  if (root.classList.contains("dark") || root.dataset.theme === "dark") return "dark";
  if (root.classList.contains("light") || root.dataset.theme === "light") return "light";
  if (typeof getComputedStyle === "function") {
    const scheme = getComputedStyle(root).colorScheme;
    if (scheme.includes("dark") && !scheme.includes("light")) return "dark";
    if (scheme.includes("light") && !scheme.includes("dark")) return "light";
  }
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

export function collectHostStyleVariables(theme?: "dark" | "light"): Record<string, string> {
  const isDark = (theme ?? detectHostTheme()) === "dark";
  const readVar = (name: string, fallback: string): string => {
    if (typeof document === "undefined" || typeof getComputedStyle !== "function") return fallback;
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
  };

  return {
    "--color-background-primary": readVar("--card", isDark ? "#1c1c1e" : "#ffffff"),
    "--color-background-secondary": readVar("--secondary", isDark ? "#262629" : "#f5f5f5"),
    "--color-background-tertiary": readVar("--muted", isDark ? "#2a2a2e" : "#f3f3f4"),
    "--color-background-input": readVar("--background", isDark ? "#141416" : "#ffffff"),
    "--color-background-inverse": readVar("--primary", isDark ? "#ececec" : "#171717"),
    "--color-background-danger": readVar("--destructive", isDark ? "#ef4444" : "#dc2626"),
    "--color-background-success": readVar("--success", isDark ? "#34d399" : "#16a34a"),
    "--color-background-warning": readVar("--warning", isDark ? "#f59e0b" : "#d97706"),
    "--color-text-primary": readVar("--foreground", isDark ? "#f5f5f5" : "#171717"),
    "--color-text-secondary": readVar("--muted-foreground", isDark ? "#a3a3a3" : "#6b7280"),
    "--color-text-tertiary": readVar("--muted-foreground", isDark ? "#737373" : "#9ca3af"),
    "--color-text-inverse": readVar("--primary-foreground", isDark ? "#171717" : "#fafafa"),
    "--color-text-danger": readVar("--destructive", isDark ? "#f87171" : "#dc2626"),
    "--color-text-success": readVar("--success", isDark ? "#4ade80" : "#15803d"),
    "--color-text-warning": readVar("--warning", isDark ? "#fbbf24" : "#b45309"),
    "--color-border-primary": readVar(
      "--border",
      isDark ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.09)",
    ),
    "--color-border-secondary": readVar(
      "--input",
      isDark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.14)",
    ),
    "--color-ring-primary": readVar("--ring", isDark ? "#737373" : "#737373"),
    "--radius": readVar("--radius", "0.625rem"),
    "--font-sans": readVar(
      "--font-sans",
      'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    ),
    "--font-mono": readVar("--font-mono", "ui-monospace, SFMono-Regular, Menlo, monospace"),
  };
}

/**
 * Build a first-paint `<style>` block containing the host's current color-scheme and CSS variables
 * so sandboxed iframes render with zero white flash even before `ui/initialize` completes.
 */
export function buildInitialThemeStyleTag(): string {
  const theme = detectHostTheme();
  const vars = collectHostStyleVariables(theme);
  const decls = Object.entries(vars)
    .map(([k, v]) => `${k}:${v.replace(/[;<>]/g, "")}`)
    .join(";");
  return `<style id="__adi-host-theme">:root{color-scheme:${theme};${decls}}</style>`;
}

// Matches tag attributes safely even when quoted attribute values contain `>`.
const TAG_ATTRS = `(?:[^>"']|"[^"]*"|'[^']*')*`;
const LEADING_HTML_HEAD_RE = new RegExp(
  `^(?:\\uFEFF)?\\s*(?:<!doctype\\b${TAG_ATTRS}>\\s*)?<html\\b${TAG_ATTRS}>\\s*<head\\b${TAG_ATTRS}>`,
  "i",
);
const LEADING_HTML_RE = new RegExp(
  `^(?:\\uFEFF)?\\s*(?:<!doctype\\b${TAG_ATTRS}>\\s*)?<html\\b${TAG_ATTRS}>`,
  "i",
);
const LEADING_DOCTYPE_RE = new RegExp(`^(?:\\uFEFF)?\\s*<!doctype\\b${TAG_ATTRS}>`, "i");

/**
 * Unconditionally inject `<meta http-equiv="Content-Security-Policy">` (and host theme/bootstrap)
 * BEFORE any `<script>`, HTML comment, or body element can execute.
 *
 * Only matches anchored leading `<!doctype>` / `<html>` / `<head>` tokens with pure whitespace
 * between them so inputs like `<!--<head>-->` or `<script>...</script><head>` can never place
 * untrusted markup ahead of the CSP tag.
 */
export function injectIntoHtmlHead(
  html: string,
  injected: string,
  theme: "dark" | "light",
): string {
  const headMatch = LEADING_HTML_HEAD_RE.exec(html);
  if (headMatch) {
    const pos = headMatch[0].length;
    return `${html.slice(0, pos)}${injected}${html.slice(pos)}`;
  }
  const htmlMatch = LEADING_HTML_RE.exec(html);
  if (htmlMatch) {
    const pos = htmlMatch[0].length;
    return `${html.slice(0, pos)}${injected}${html.slice(pos)}`;
  }
  const doctypeMatch = LEADING_DOCTYPE_RE.exec(html);
  if (doctypeMatch) {
    const pos = doctypeMatch[0].length;
    return `${html.slice(0, pos)}${injected}${html.slice(pos)}`;
  }
  return `<!doctype html><html data-theme="${theme}" class="${theme}"><head>${injected}</head><body>${html}</body></html>`;
}

/**
 * Prepare an untrusted MCP App HTML document for an opaque `srcdoc` sandbox iframe by injecting
 * the strict `<meta http-equiv="Content-Security-Policy">` tag before any executable markup (and,
 * when the resource is legacy `text/html+skybridge`, adding the `window.openai` compatibility shim).
 */
export function prepareSandboxHtml(
  html: string,
  csp?: McpAppCspDto,
  options?: { mimeType?: string },
): string {
  const theme = detectHostTheme();
  const policy = buildCspPolicy(csp).replace(/"/g, "&quot;");
  const isSkybridge = (options?.mimeType ?? "").toLowerCase() === SKYBRIDGE_MIME;
  const injected = `<meta http-equiv="Content-Security-Policy" content="${policy}" />${buildInitialThemeStyleTag()}${isSkybridge ? SKYBRIDGE_SHIM_SCRIPT : ""}`;
  return injectIntoHtmlHead(html, injected, theme);
}

/** Validate a URL requested via `ui/open-link` (only `http:` and `https:` are allowed). */
export function validateExternalLink(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/** Read ADI's active theme and CSS variables to build the MCP Apps `hostContext` object. */
export function buildHostContext(
  displayMode: McpAppDisplayMode,
  maxHeight = 800,
): Record<string, unknown> {
  const theme = detectHostTheme();
  const variables = collectHostStyleVariables(theme);

  return {
    theme,
    platform: "web",
    displayMode,
    availableDisplayModes: ["inline", "fullscreen"],
    locale: typeof navigator !== "undefined" ? navigator.language : "en-US",
    timeZone:
      typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : "UTC",
    styles: { variables },
    ...(displayMode === "inline" ? { containerDimensions: { maxHeight } } : {}),
  };
}
