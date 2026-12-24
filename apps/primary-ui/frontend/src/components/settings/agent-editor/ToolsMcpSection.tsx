import { useState } from "react";
import {
  AppWindow,
  Code,
  Eye,
  LoaderCircle,
  Play,
  Save,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";

import { Badge, Button, cn } from "@design-system/ui";

import {
  disconnectMcpOAuth,
  startMcpOAuth,
  type AgentDraft,
  type AgentFormField,
  type McpServerDto,
  type ToolDto,
} from "../../../lib/agents";
import { callMcpAppTool, loadMcpAppTools, type McpAppToolDto } from "../../../lib/mcp-apps";
import { loadToolUi, saveToolUi } from "../../../lib/ui-snippets";
import { InlineSnippetFrame, McpAppFrame } from "../../McpAppFrame";
import { ComplexMultiSelect, type ComplexSelectItem } from "../ComplexMultiSelect";
import { Section } from "../shared";
import { McpSignInWait, type McpSignIn } from "./McpSignInWait";
import { SchemaFieldControl } from "./SchemaFieldControl";
import { SwitchRow } from "./SwitchRow";

export function ToolsMcpSection({
  source,
  savedAgentName,
  savedAgentMcp,
  draft,
  activeTools = [],
  activeToolsCount,
  toolItems,
  toolsSchemaField,
  mcpServers,
  onRefetchMcp,
  onRefetchTools,
  onUpdate,
  onSetArg,
}: {
  source?: string;
  savedAgentName?: string;
  savedAgentMcp?: string[];
  draft: AgentDraft;
  activeTools?: ToolDto[];
  activeToolsCount: number;
  toolItems: ComplexSelectItem[];
  toolsSchemaField?: AgentFormField;
  mcpServers: McpServerDto[];
  onRefetchMcp: () => Promise<{ data?: { servers: McpServerDto[] } }>;
  onRefetchTools?: () => Promise<unknown>;
  onUpdate: (patch: Partial<AgentDraft>) => void;
  onSetArg: (name: string, value: string) => void;
}) {
  /** The sign-in that the machine is asked to start or to drop right now, by its `signInKey`. */
  const [oauthBusyKey, setOauthBusyKey] = useState<string | null>(null);
  /** The sign-ins that are waited for, each under its `signInKey`. */
  const [signIns, setSignIns] = useState<Record<string, McpSignIn | undefined>>({});
  /** What went wrong with a sign-in, under the same key. */
  const [signInErrors, setSignInErrors] = useState<Record<string, string | undefined>>({});
  const [inspectServerId, setInspectServerId] = useState<string | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspectedTools, setInspectedTools] = useState<McpAppToolDto[]>([]);
  const [previewApp, setPreviewApp] = useState<{
    serverId: string;
    tool: McpAppToolDto;
    result: unknown;
  } | null>(null);
  const [launchingTool, setLaunchingTool] = useState<string | null>(null);

  // Inline `ui.html` snippet editor state for custom `adi-tools`.
  const [uiEditorTool, setUiEditorTool] = useState<ToolDto | null>(null);
  const [uiEditorPath, setUiEditorPath] = useState<string>("");
  const [uiEditorDraft, setUiEditorDraft] = useState<string>("");
  const [uiEditorHasSaved, setUiEditorHasSaved] = useState(false);
  const [uiEditorLoading, setUiEditorLoading] = useState(false);
  const [uiEditorSaving, setUiEditorSaving] = useState(false);
  const [uiEditorError, setUiEditorError] = useState<string | null>(null);
  const [uiEditorStatus, setUiEditorStatus] = useState<string | null>(null);
  const [uiEditorPreview, setUiEditorPreview] = useState(false);

  // Only pass `savedAgentName` to MCP App inspection when the server is already saved on this
  // agent; otherwise use standalone preview (`undefined`) so inspecting unsaved or unchecked
  // servers works cleanly without a 403 "not attached to agent" error.
  const agentForServer = (serverId: string) =>
    savedAgentName && savedAgentMcp?.includes(serverId) ? savedAgentName : undefined;

  async function handleOpenToolUiEditor(tool: ToolDto) {
    if (uiEditorTool?.id === tool.id) {
      setUiEditorTool(null);
      return;
    }
    setUiEditorTool(tool);
    setUiEditorLoading(true);
    setUiEditorError(null);
    setUiEditorStatus(null);
    setUiEditorPreview(false);
    setUiEditorDraft("");
    setUiEditorPath("");
    setUiEditorHasSaved(Boolean(tool.has_ui));
    try {
      const ui = await loadToolUi(tool.id, source);
      setUiEditorPath(ui.path);
      setUiEditorDraft(ui.content);
      setUiEditorHasSaved(ui.has_ui);
    } catch (e) {
      setUiEditorError(e instanceof Error ? e.message : String(e));
    } finally {
      setUiEditorLoading(false);
    }
  }

  async function handleSaveToolUi(content: string) {
    if (!uiEditorTool) return;
    setUiEditorSaving(true);
    setUiEditorError(null);
    setUiEditorStatus(null);
    try {
      const saved = await saveToolUi(uiEditorTool.id, content, source);
      setUiEditorPath(saved.path);
      setUiEditorDraft(saved.content);
      setUiEditorHasSaved(saved.has_ui);
      setUiEditorStatus(saved.has_ui ? "Saved ui.html" : "Cleared ui.html");
      await onRefetchTools?.();
    } catch (e) {
      setUiEditorError(e instanceof Error ? e.message : String(e));
    } finally {
      setUiEditorSaving(false);
    }
  }

  async function handleInspectApps(serverId: string) {
    if (inspectServerId === serverId) {
      setInspectServerId(null);
      setPreviewApp(null);
      return;
    }
    setInspectServerId(serverId);
    setInspectLoading(true);
    setInspectError(null);
    setInspectedTools([]);
    setPreviewApp(null);
    try {
      const resp = await loadMcpAppTools(serverId, agentForServer(serverId), source, true);
      setInspectedTools(resp.tools.filter((t) => Boolean(t.ui_resource_uri)));
    } catch (e) {
      setInspectError(e instanceof Error ? e.message : String(e));
    } finally {
      setInspectLoading(false);
    }
  }

  async function handleLaunchApp(serverId: string, tool: McpAppToolDto) {
    if (!tool.ui_resource_uri) return;
    setLaunchingTool(tool.name);
    setInspectError(null);
    try {
      const result = await callMcpAppTool(
        serverId,
        tool.name,
        {},
        agentForServer(serverId),
        source,
      );
      setPreviewApp({ serverId, tool, result });
    } catch (e) {
      // Even if empty-arg launch fails, still open the app so interactive views can render.
      setPreviewApp({
        serverId,
        tool,
        result: {
          content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
          isError: true,
        },
      });
    } finally {
      setLaunchingTool(null);
    }
  }

  const selectedCustomTools = activeTools.filter(
    (tool) => !tool.system && draft.bin_tools.includes(tool.id),
  );

  const toggleInList = (list: string[], value: string) =>
    list.includes(value) ? list.filter((item) => item !== value) : [...list, value];

  /**
   * The editor goes from one agent to another without closing. What becomes of an agent's sign-in is
   * shown only with that agent, and of one without an agent with each that has none of its own.
   */
  const signInKey = (serverId: string, agent?: string) => [source, agent, serverId].join("|");
  const setSignIn = (serverId: string, agent?: string, signIn?: McpSignIn) =>
    setSignIns((all) => ({ ...all, [signInKey(serverId, agent)]: signIn }));
  const setSignInError = (serverId: string, agent?: string, error?: string) =>
    setSignInErrors((all) => ({ ...all, [signInKey(serverId, agent)]: error }));
  /** Either kind of sign-in makes up for a failure of the other: the agent then has one. */
  function clearSignInErrors(serverId: string) {
    setSignInError(serverId, savedAgentName);
    setSignInError(serverId);
  }
  /** How the sign-in to a server stands for the agent on screen. */
  function signInTo({ id, oauth }: McpServerDto) {
    const keys = [signInKey(id, savedAgentName)];
    if (!oauth?.connected || oauth.source !== "agent") keys.push(signInKey(id));
    return {
      busy: keys.some((key) => key === oauthBusyKey),
      signIn: keys.map((key) => signIns[key]).find(Boolean),
      error: keys.map((key) => signInErrors[key]).find(Boolean),
    };
  }

  async function handleMcpSignIn(serverId: string, agentTarget?: string) {
    const key = signInKey(serverId, agentTarget);
    setOauthBusyKey(key);
    clearSignInErrors(serverId);
    setSignIn(serverId, agentTarget);
    try {
      const started = await startMcpOAuth(serverId, agentTarget, source);
      setSignIn(serverId, agentTarget, {
        url: started.authorize_url,
        agent: agentTarget,
        startedAt: Date.now(),
      });
      // Never without `noopener`: the tool server names this address, and in a window that this page
      // can reach, a `javascript:` one would run as the panel.
      window.open(started.authorize_url, "_blank", "noopener");
    } catch (e) {
      setSignInError(serverId, agentTarget, e instanceof Error ? e.message : String(e));
    } finally {
      setOauthBusyKey((cur) => (cur === key ? null : cur));
    }
  }

  async function handleMcpDisconnect(serverId: string, agentTarget?: string) {
    const key = signInKey(serverId, agentTarget);
    setOauthBusyKey(key);
    clearSignInErrors(serverId);
    try {
      await disconnectMcpOAuth(serverId, agentTarget, source);
      await onRefetchMcp();
    } catch (e) {
      setSignInError(serverId, agentTarget, e instanceof Error ? e.message : String(e));
    } finally {
      setOauthBusyKey((cur) => (cur === key ? null : cur));
    }
  }

  return (
    <Section
      title="Tools & MCP servers"
      hint="Configure code interpreters, ADI CLI tools (shimmed into PATH), and external MCP servers."
    >
      <div className="space-y-3">
        <p className="text-xs font-medium text-muted-foreground">Code interpreters</p>
        <div className="rounded-lg border px-3.5 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">Code-only mode</p>
              <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                Restricts this agent to a single code interpreter tool with every other tool exposed
                as a function.
              </p>
            </div>
            <div
              role="radiogroup"
              aria-label="Code-only mode"
              data-slot="agent-code-only-picker"
              data-value={draft.code_only}
              className="bg-muted inline-flex shrink-0 items-center rounded-lg p-0.5 text-xs"
            >
              {(
                [
                  { value: "", label: "Off", icon: Wrench },
                  { value: "typescript", label: "TypeScript", icon: Code },
                  { value: "python", label: "Python", icon: Terminal },
                ] as const
              ).map((option) => {
                const Icon = option.icon;
                const active = draft.code_only === option.value;
                return (
                  <button
                    key={option.value || "off"}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onUpdate({ code_only: option.value })}
                    className={cn(
                      "focus-visible:ring-ring/50 flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 transition-colors outline-none focus-visible:ring-2",
                      active
                        ? "bg-background text-foreground font-medium shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        {!draft.code_only && (
          <div className="grid gap-3 sm:grid-cols-2">
            <SwitchRow
              label="PyCode"
              hint="Enable a persistent Python interpreter tool beside Bash."
              checked={draft.pycode}
              onCheckedChange={(checked) => onUpdate({ pycode: checked })}
            />
            <SwitchRow
              label="TsCode"
              hint="Enable a persistent TypeScript (Bun) interpreter tool beside Bash."
              checked={draft.tscode}
              onCheckedChange={(checked) => onUpdate({ tscode: checked })}
            />
          </div>
        )}
      </div>

      <div className="space-y-3">
        <p className="text-xs font-medium text-muted-foreground">
          ADI bug &amp; feedback reporting
        </p>
        <div className="rounded-lg border px-3.5 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">ReportToAdi tool</p>
              <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                Lets this agent report platform bugs, send feedback, or request features to ADI.
                Defaults to platform telemetry settings (enabled without confirmation). Disabled
                globally if platform reports are turned off.
              </p>
            </div>
            <div
              role="radiogroup"
              aria-label="ReportToAdi policy"
              data-slot="agent-adi-reports-picker"
              data-value={draft.adi_reports}
              className="bg-muted inline-flex shrink-0 flex-wrap items-center rounded-lg p-0.5 text-xs"
            >
              {(
                [
                  { value: "inherit", label: "Platform default" },
                  { value: "auto", label: "Auto-send" },
                  { value: "confirm", label: "Ask first" },
                  { value: "disabled", label: "Disabled" },
                ] as const
              ).map((option) => {
                const active = draft.adi_reports === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onUpdate({ adi_reports: option.value })}
                    className={cn(
                      "focus-visible:ring-ring/50 cursor-pointer rounded-md px-2.5 py-1 transition-colors outline-none focus-visible:ring-2",
                      active
                        ? "bg-background text-foreground font-medium shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {(activeToolsCount > 0 || draft.bin_tools.length > 0) && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">ADI tools</p>
          <ComplexMultiSelect
            slot="agent-tools-picker"
            title="Select ADI tools"
            placeholder="No ADI tools attached."
            searchPlaceholder="Search tools by name or description…"
            emptyText="No matching tools."
            addLabel="Select tools"
            editLabel="Edit tools"
            items={toolItems}
            selectedIds={draft.bin_tools}
            onChange={(nextIds) => onUpdate({ bin_tools: nextIds })}
          />
          {selectedCustomTools.length > 0 && (
            <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[11px] font-medium text-muted-foreground">
                  Custom tool UI templates (<code>ui.html</code>)
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {selectedCustomTools.map((tool) => {
                  const isEditing = uiEditorTool?.id === tool.id;
                  return (
                    <button
                      key={tool.id}
                      type="button"
                      onClick={() => void handleOpenToolUiEditor(tool)}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors",
                        isEditing
                          ? "border-primary bg-primary/10 text-foreground"
                          : "border-border/70 bg-background/70 text-foreground hover:bg-muted",
                      )}
                    >
                      <AppWindow className="size-3 text-muted-foreground" aria-hidden="true" />
                      <span className="font-mono text-[11px]">{tool.bin_name || tool.name}</span>
                      {tool.has_ui && (
                        <Badge variant="outline" className="h-4 px-1 text-[10px]">
                          UI
                        </Badge>
                      )}
                      <span className="text-muted-foreground text-[11px]">
                        {isEditing ? "Close" : tool.has_ui ? "Edit UI" : "Add UI"}
                      </span>
                    </button>
                  );
                })}
              </div>
              {uiEditorTool && (
                <div className="mt-2 space-y-2 rounded-md border border-border/70 bg-background p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-foreground">
                        {uiEditorTool.name} — <code>ui.html</code>
                      </p>
                      {uiEditorPath && (
                        <p className="text-muted-foreground truncate font-mono text-[11px]">
                          {uiEditorPath}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 gap-1 px-2 text-xs"
                        disabled={!uiEditorDraft.trim()}
                        disabledReason="Enter HTML markup to preview"
                        onClick={() => setUiEditorPreview((v) => !v)}
                      >
                        <Eye className="size-3" aria-hidden="true" />
                        {uiEditorPreview ? "Hide preview" : "Preview"}
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="size-7"
                        aria-label="Close UI editor"
                        onClick={() => setUiEditorTool(null)}
                      >
                        <X className="size-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                  {uiEditorLoading ? (
                    <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
                      <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                      Loading ui.html…
                    </p>
                  ) : (
                    <>
                      <textarea
                        value={uiEditorDraft}
                        onChange={(e) => {
                          setUiEditorDraft(e.target.value);
                          setUiEditorStatus(null);
                        }}
                        rows={8}
                        spellCheck={false}
                        placeholder="<div>&#10;  <p id=&quot;out&quot;>Waiting for tool output…</p>&#10;  <script>window.adiSnippet.onData(d => { document.getElementById('out').textContent = JSON.stringify(d, null, 2); });</script>&#10;</div>"
                        className="border-input bg-background text-foreground placeholder:text-muted-foreground focus-visible:ring-ring w-full rounded-md border p-2 font-mono text-xs focus-visible:ring-1 focus-visible:outline-none"
                      />
                      {uiEditorPreview && uiEditorDraft.trim() && (
                        <InlineSnippetFrame
                          title={`${uiEditorTool.name} (preview)`}
                          badge={`tool:${uiEditorTool.id}`}
                          html={uiEditorDraft}
                        />
                      )}
                      {uiEditorError && (
                        <p className="text-destructive text-xs" role="alert">
                          {uiEditorError}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs text-emerald-600 dark:text-emerald-400">
                          {uiEditorStatus ?? ""}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {uiEditorHasSaved && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 gap-1 px-2 text-xs text-destructive hover:text-destructive"
                              disabled={uiEditorSaving}
                              disabledReason="Saving UI template…"
                              onClick={() => void handleSaveToolUi("")}
                            >
                              <Trash2 className="size-3" aria-hidden="true" />
                              Clear UI
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            className="h-7 gap-1 px-2.5 text-xs"
                            disabled={uiEditorSaving}
                            disabledReason="Saving UI template…"
                            onClick={() => void handleSaveToolUi(uiEditorDraft)}
                          >
                            {uiEditorSaving ? (
                              <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                            ) : (
                              <Save className="size-3" aria-hidden="true" />
                            )}
                            Save UI
                          </Button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {toolsSchemaField && (
        <div className="grid gap-4 sm:grid-cols-2">
          <SchemaFieldControl
            field={toolsSchemaField}
            value={draft.argumentValues.tools ?? ""}
            onChange={(value) => onSetArg("tools", value)}
          />
        </div>
      )}

      {mcpServers.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">MCP servers</p>
          {mcpServers.map((server) => {
            const { error } = signInTo(server);
            return (
              error && (
                <p key={server.id} role="alert" className="text-xs text-destructive">
                  {server.name || server.id}: {error}
                </p>
              )
            );
          })}
          <div className="grid gap-2 sm:grid-cols-2">
            {mcpServers.map((server) => {
              const checked = draft.mcp.includes(server.id);
              const missing = server.missing_secrets ?? [];
              const isHttpNoSecret =
                server.transport?.kind === "http" && (server.required_secrets ?? []).length === 0;
              const oauthConnected = Boolean(server.oauth?.connected);
              const oauthSource = server.oauth?.source;
              const isAgentOverride = oauthConnected && oauthSource === "agent";
              const isGlobalInherited = oauthConnected && oauthSource === "global";
              const { busy, signIn } = signInTo(server);
              return (
                <label
                  key={server.id}
                  className={cn(
                    "flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-sm transition-colors",
                    checked ? "border-primary/50 bg-primary/5" : "hover:bg-muted/40",
                  )}
                >
                  <input
                    type="checkbox"
                    className="mt-1 accent-primary"
                    checked={checked}
                    onChange={() => onUpdate({ mcp: toggleInList(draft.mcp, server.id) })}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5 font-mono text-xs font-medium">
                      {server.name || server.id}
                      {missing.length > 0 && (
                        <Badge variant="warning">Missing {missing.length} secret(s)</Badge>
                      )}
                      {isAgentOverride && <Badge variant="success">Connected (agent)</Badge>}
                      {isGlobalInherited && <Badge variant="success">Connected (global)</Badge>}
                      <span className="ml-auto flex items-center gap-1">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            void handleInspectApps(server.id);
                          }}
                          className="inline-flex items-center gap-1 rounded border border-border/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-foreground hover:bg-muted"
                        >
                          <AppWindow className="size-3" aria-hidden="true" />
                          {inspectServerId === server.id ? "Hide Apps" : "Apps"}
                        </button>
                        {(isHttpNoSecret || oauthConnected) && (
                          <>
                            {isAgentOverride && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  void handleMcpDisconnect(server.id, savedAgentName);
                                }}
                                className="rounded border border-border/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                              >
                                {busy ? "Removing…" : "Clear override"}
                              </button>
                            )}
                            {isGlobalInherited && savedAgentName && !signIn && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  void handleMcpSignIn(server.id, savedAgentName);
                                }}
                                className="rounded border border-border/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                              >
                                {busy ? "Starting…" : "Override"}
                              </button>
                            )}
                            {isGlobalInherited && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  void handleMcpDisconnect(server.id, undefined);
                                }}
                                className="rounded border border-border/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-muted-foreground hover:bg-muted disabled:opacity-50"
                              >
                                Disconnect
                              </button>
                            )}
                            {!oauthConnected && !signIn && (
                              <>
                                {savedAgentName && (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      void handleMcpSignIn(server.id, savedAgentName);
                                    }}
                                    className="rounded border border-border/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                                  >
                                    {busy ? "Starting…" : "Sign in (agent)"}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    void handleMcpSignIn(server.id, undefined);
                                  }}
                                  className="rounded border border-border/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-muted-foreground hover:bg-muted disabled:opacity-50"
                                >
                                  {busy ? "Starting…" : "Global"}
                                </button>
                              </>
                            )}
                          </>
                        )}
                      </span>
                    </span>
                    {server.description && (
                      <span className="text-muted-foreground mt-0.5 block text-xs">
                        {server.description}
                      </span>
                    )}
                    {signIn && (
                      <McpSignInWait
                        signIn={signIn}
                        serverId={server.id}
                        onRefetch={onRefetchMcp}
                        onStartAgain={() => void handleMcpSignIn(server.id, signIn.agent)}
                        onEnd={() => setSignIn(server.id, signIn.agent)}
                        onTimeUp={() => {
                          setSignIn(server.id, signIn.agent);
                          setSignInError(
                            server.id,
                            signIn.agent,
                            "The sign-in was not finished within 5 minutes. Start it again.",
                          );
                        }}
                      />
                    )}
                    {inspectServerId === server.id && (
                      <div
                        className="mt-2 space-y-2 border-t border-border/60 pt-2"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                        }}
                      >
                        {inspectLoading ? (
                          <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
                            <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                            Discovering MCP Apps…
                          </p>
                        ) : inspectError ? (
                          <p className="text-destructive text-xs" role="alert">
                            {inspectError}
                          </p>
                        ) : inspectedTools.length === 0 ? (
                          <p className="text-muted-foreground text-xs">
                            No MCP App UI resources declared by this server.
                          </p>
                        ) : (
                          <div className="space-y-1.5">
                            {inspectedTools.map((tool) => (
                              <div
                                key={tool.name}
                                className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-xs"
                              >
                                <div className="min-w-0">
                                  <div className="font-medium text-foreground">
                                    {tool.title || tool.name}
                                  </div>
                                  <div className="text-muted-foreground truncate font-mono text-[11px]">
                                    {tool.ui_resource_uri}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  disabled={launchingTool === tool.name}
                                  onClick={() => void handleLaunchApp(server.id, tool)}
                                  className="inline-flex shrink-0 items-center gap-1 rounded border border-border/70 px-2 py-1 font-sans text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                                >
                                  <Play className="size-3" aria-hidden="true" />
                                  {launchingTool === tool.name ? "Opening…" : "Open"}
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                        {previewApp?.serverId === server.id && previewApp.tool.ui_resource_uri && (
                          <McpAppFrame
                            serverId={server.id}
                            resourceUri={previewApp.tool.ui_resource_uri}
                            toolName={previewApp.tool.name}
                            toolTitle={previewApp.tool.title}
                            rawToolResult={previewApp.result}
                            agent={agentForServer(server.id)}
                            source={source}
                          />
                        )}
                      </div>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
        </div>
      )}
    </Section>
  );
}
