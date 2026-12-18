import { useState } from "react";
import { Code, Terminal, Wrench } from "lucide-react";

import { Badge, cn } from "@design-system/ui";

import {
  disconnectMcpOAuth,
  startMcpOAuth,
  type AgentDraft,
  type AgentFormField,
  type McpServerDto,
} from "../../../lib/agents";
import { ComplexMultiSelect, type ComplexSelectItem } from "../ComplexMultiSelect";
import { Section } from "../shared";
import { SchemaFieldControl } from "./SchemaFieldControl";
import { SwitchRow } from "./SwitchRow";

export function ToolsMcpSection({
  source,
  savedAgentName,
  draft,
  activeToolsCount,
  toolItems,
  toolsSchemaField,
  mcpServers,
  onRefetchMcp,
  onUpdate,
  onSetArg,
}: {
  source?: string;
  savedAgentName?: string;
  draft: AgentDraft;
  activeToolsCount: number;
  toolItems: ComplexSelectItem[];
  toolsSchemaField?: AgentFormField;
  mcpServers: McpServerDto[];
  onRefetchMcp: () => Promise<{ data?: { servers: McpServerDto[] } }>;
  onUpdate: (patch: Partial<AgentDraft>) => void;
  onSetArg: (name: string, value: string) => void;
}) {
  const [oauthBusyId, setOauthBusyId] = useState<string | null>(null);
  const [oauthError, setOauthError] = useState<string | null>(null);

  const toggleInList = (list: string[], value: string) =>
    list.includes(value) ? list.filter((item) => item !== value) : [...list, value];

  async function handleMcpSignIn(serverId: string, agentTarget?: string) {
    setOauthBusyId(serverId);
    setOauthError(null);
    const expectSource = agentTarget ? "agent" : "global";
    try {
      const started = await startMcpOAuth(serverId, agentTarget, source);
      window.open(started.authorize_url, "_blank", "noopener");
      // Poll briefly so the badge updates once the loopback callback lands.
      let tries = 0;
      const timer = window.setInterval(async () => {
        tries += 1;
        const res = await onRefetchMcp();
        const found = res.data?.servers.find((s) => s.id === serverId);
        if ((found?.oauth?.connected && found.oauth.source === expectSource) || tries >= 60) {
          window.clearInterval(timer);
          setOauthBusyId((cur) => (cur === serverId ? null : cur));
        }
      }, 2000);
    } catch (e) {
      setOauthError(e instanceof Error ? e.message : String(e));
      setOauthBusyId(null);
    }
  }

  async function handleMcpDisconnect(serverId: string, agentTarget?: string) {
    setOauthBusyId(serverId);
    setOauthError(null);
    try {
      await disconnectMcpOAuth(serverId, agentTarget, source);
      await onRefetchMcp();
    } catch (e) {
      setOauthError(e instanceof Error ? e.message : String(e));
    } finally {
      setOauthBusyId(null);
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
          {oauthError && <p className="text-xs text-destructive">{oauthError}</p>}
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
              const busy = oauthBusyId === server.id;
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
                      {(isHttpNoSecret || oauthConnected) && (
                        <span className="ml-auto flex items-center gap-1">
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
                          {isGlobalInherited && savedAgentName && (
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
                              {busy ? "Waiting…" : "Override"}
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
                          {!oauthConnected && (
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
                                  {busy ? "Waiting…" : "Sign in (agent)"}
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
                                {busy ? "Waiting…" : "Global"}
                              </button>
                            </>
                          )}
                        </span>
                      )}
                    </span>
                    {server.description && (
                      <span className="text-muted-foreground mt-0.5 block text-xs">
                        {server.description}
                      </span>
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
