import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Copy, Plug, RefreshCw, Server, Shield, Trash2 } from "lucide-react";

import { Button, Card, SettingsSection, Switch } from "@design-system/ui";

import { useChatFleet } from "../../lib/app-chat-selection";
import { sourceName } from "../../lib/app-chat-sources";
import { useSettingsSource } from "../../lib/settings-source";
import {
  inviteMcpNode,
  joinMcpGrant,
  loadGrantNodes,
  loadMcpBridgeGrants,
  loadMcpBridgeStatus,
  mcpBridgeGrantsKey,
  mcpBridgeStatusKey,
  pauseMcpGrant,
  revokeMcpGrant,
  type InvitedMcpNode,
  type McpGrant,
  type ScopeList,
} from "../../lib/mcp-bridge";
import { LoadProblem, StatusBadge } from "./shared";

function formatScope(scope: ScopeList): string {
  if (scope.mode === "all") return "All";
  if (scope.mode === "none") return "None";
  return scope.ids.length ? scope.ids.join(", ") : "None";
}

function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }
  return (
    <Button type="button" variant="outline" size="sm" onClick={copy}>
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      <span>{copied ? "Copied" : label}</span>
    </Button>
  );
}

function RemoteMachinesPanel({
  grant,
  source,
  onError,
}: {
  grant: McpGrant;
  source: string | undefined;
  onError: (msg: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const { fleetNodes } = useChatFleet();
  const [attachingNode, setAttachingNode] = useState<string | null>(null);
  const [attachedNotice, setAttachedNotice] = useState<string | null>(null);
  const [invite, setInvite] = useState<InvitedMcpNode | null>(null);
  const [inviting, setInviting] = useState(false);

  const nodesQuery = useQuery({
    queryKey: ["mcp-bridge", "grant-nodes", source ?? "local", grant.id],
    queryFn: () => loadGrantNodes(source, grant.id),
    refetchInterval: 10_000,
  });

  const attachedNodes = nodesQuery.data ?? [];
  const attachedNames = new Set(attachedNodes.map((n) => n.node_name.toLowerCase()));
  const availableFleetNodes = fleetNodes.filter(
    (n) => !n.locked && n.node !== source && !attachedNames.has(n.node.toLowerCase()),
  );

  async function handleAttachFleetNode(petname: string) {
    setAttachingNode(petname);
    setAttachedNotice(null);
    onError(null);
    try {
      const minted = await inviteMcpNode(source, grant.id);
      await joinMcpGrant(
        petname,
        minted.join_code,
        {
          label: grant.manifest.label || "ChatGPT",
          client: grant.manifest.client || "chatgpt",
          capabilities: grant.manifest.capabilities,
          allowed_agents: grant.manifest.allowed_agents,
          allowed_knowledge_bases: grant.manifest.allowed_knowledge_bases,
          allowed_projects: grant.manifest.allowed_projects,
          paused: false,
          linked: true,
        },
        petname,
      );
      setAttachedNotice(
        `Connected "${petname}". It now talks directly to mcp.withadi.dev even when this machine is offline.`,
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["mcp-bridge", "grant-nodes", source ?? "local", grant.id],
        }),
        queryClient.invalidateQueries({ queryKey: mcpBridgeGrantsKey(petname) }),
        queryClient.invalidateQueries({ queryKey: mcpBridgeStatusKey(petname) }),
      ]);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setAttachingNode(null);
    }
  }

  async function handleGenerateSshCommand() {
    setInviting(true);
    onError(null);
    try {
      const minted = await inviteMcpNode(source, grant.id);
      setInvite(minted);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setInviting(false);
    }
  }

  return (
    <div className="mt-3 rounded-lg border border-border bg-muted/30 p-3.5 space-y-3">
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-muted-foreground">Machines on this connection</div>
        {nodesQuery.isPending ? (
          <div className="text-xs text-muted-foreground">Loading machines…</div>
        ) : attachedNodes.length === 0 ? (
          <div className="text-xs text-muted-foreground">This machine only.</div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {attachedNodes.map((n) => (
              <div
                key={n.node_id}
                className="flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs"
              >
                <span
                  aria-hidden="true"
                  className={
                    n.online
                      ? "size-1.5 rounded-full bg-emerald-500"
                      : "size-1.5 rounded-full bg-muted-foreground/40"
                  }
                />
                <span className="font-mono">{n.node_name}</span>
                <span className="text-muted-foreground">{n.online ? "online" : "offline"}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {availableFleetNodes.length > 0 && (
        <div className="space-y-1.5 border-t border-border pt-3">
          <div className="text-xs font-medium text-muted-foreground">
            Add from your ADI Fleet (1-click)
          </div>
          <div className="flex flex-wrap gap-2">
            {availableFleetNodes.map((node) => {
              const busy = attachingNode === node.node;
              return (
                <Button
                  key={node.node}
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleAttachFleetNode(node.node)}
                  disabled={attachingNode !== null}
                  disabledReason={`Connecting ${attachingNode ?? node.node}…`}
                >
                  <Server className="h-3.5 w-3.5" />
                  <span>{busy ? `Connecting ${node.node}…` : `Connect ${node.node}`}</span>
                </Button>
              );
            })}
          </div>
        </div>
      )}

      {attachedNotice && (
        <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs">
          {attachedNotice}
        </div>
      )}

      <div className="space-y-2 border-t border-border pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs text-muted-foreground">
            Need to add a standalone / headless server not in your Fleet?
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleGenerateSshCommand}
            disabled={inviting}
            disabledReason="Generating join command…"
          >
            <Server className="h-3.5 w-3.5" />
            <span>
              {inviting ? "Generating…" : invite ? "Refresh SSH Command" : "Get SSH Command"}
            </span>
          </Button>
        </div>

        {invite && (
          <div className="rounded-md border border-border bg-background p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs text-muted-foreground">
                Run on the remote server (valid {Math.round(invite.expires_in / 60)} min):
              </div>
              <CopyButton
                value={`adi-mono mcp expose join ${invite.join_code} --name server-1 --all-agents --all-bases`}
                label="Copy Command"
              />
            </div>
            <pre className="overflow-x-auto rounded bg-muted/60 px-2.5 py-2 text-xs font-mono">
              {`adi-mono mcp expose join ${invite.join_code} --name server-1 --all-agents --all-bases`}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}

export function McpAccessSettings() {
  const [source] = useSettingsSource();
  const queryClient = useQueryClient();

  const statusQuery = useQuery({
    queryKey: mcpBridgeStatusKey(source),
    queryFn: () => loadMcpBridgeStatus(source),
    refetchInterval: 10_000,
  });

  const grantsQuery = useQuery({
    queryKey: mcpBridgeGrantsKey(source),
    queryFn: () => loadMcpBridgeGrants(source),
    refetchInterval: 10_000,
  });

  const [expandedGrantId, setExpandedGrantId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function refreshAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: mcpBridgeStatusKey(source) }),
      queryClient.invalidateQueries({ queryKey: mcpBridgeGrantsKey(source) }),
    ]);
  }

  async function handleTogglePause(grant: McpGrant) {
    setActionError(null);
    try {
      await pauseMcpGrant(source, grant.id, !grant.manifest.paused);
      await refreshAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRevoke(grant: McpGrant) {
    setActionError(null);
    try {
      await revokeMcpGrant(source, grant.id);
      if (expandedGrantId === grant.id) setExpandedGrantId(null);
      await refreshAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  const status = statusQuery.data;
  const grants = grantsQuery.data ?? [];

  return (
    <div className="space-y-6">
      <SettingsSection
        title="ChatGPT & Remote MCP Access"
        description="Connect ChatGPT, Claude, or any remote MCP client to your ADI agents, tasks, and knowledge bases while keeping all data on your machine."
      >
        {statusQuery.isError && (
          <LoadProblem
            query={statusQuery}
            subject="MCP bridge status"
            machine={sourceName(source)}
          />
        )}

        {status && (
          <Card className="p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Plug className="h-4 w-4 text-muted-foreground" />
                <span className="font-medium text-sm">MCP Endpoint</span>
                <StatusBadge
                  variant={status.connected ? "success" : "muted"}
                  status={status.connected ? "connected" : "ready"}
                >
                  {status.connected ? "Connected" : "Ready to connect"}
                </StatusBadge>
              </div>
              <Button type="button" variant="ghost" size="sm" onClick={refreshAll}>
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Refresh</span>
              </Button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
              <code className="truncate text-sm font-mono">{status.mcp_url}</code>
              <CopyButton value={status.mcp_url} label="Copy URL" />
            </div>

            <p className="text-xs text-muted-foreground leading-relaxed">
              Add this URL in <strong>ChatGPT</strong> (Settings → Apps / Developer Mode) or{" "}
              <strong>Claude</strong> (Connectors). Click Connect and you’ll be redirected right
              back here to approve in one click — no pairing code required.
            </p>
          </Card>
        )}

        {actionError && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {actionError}
          </div>
        )}

        <Card className="p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-medium">Active Connections ({grants.length})</h3>
          </div>

          {grants.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No AI clients connected yet. Copy the MCP URL above and add it in ChatGPT or Claude to
              connect.
            </p>
          ) : (
            <div className="divide-y divide-border">
              {grants.map((grant) => {
                const expanded = expandedGrantId === grant.id;
                return (
                  <div key={grant.id} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-sm">
                            {grant.manifest.label || grant.id}
                          </span>
                          <StatusBadge
                            variant={
                              grant.manifest.paused
                                ? "warning"
                                : grant.manifest.linked
                                  ? "success"
                                  : "muted"
                            }
                            status={
                              grant.manifest.paused
                                ? "paused"
                                : grant.manifest.linked
                                  ? "linked"
                                  : "pending"
                            }
                          >
                            {grant.manifest.paused
                              ? "Paused"
                              : grant.manifest.linked
                                ? "Connected"
                                : "Pending"}
                          </StatusBadge>
                        </div>
                        <div className="text-xs text-muted-foreground font-mono">
                          agents: {formatScope(grant.manifest.allowed_agents)} · knowledge:{" "}
                          {formatScope(grant.manifest.allowed_knowledge_bases)}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant={expanded ? "secondary" : "outline"}
                          size="sm"
                          onClick={() => setExpandedGrantId(expanded ? null : grant.id)}
                        >
                          <Server className="h-3.5 w-3.5" />
                          <span>Remote Machines</span>
                          <ChevronDown
                            className={`h-3.5 w-3.5 transition-transform ${expanded ? "rotate-180" : ""}`}
                          />
                        </Button>
                        <Switch
                          checked={!grant.manifest.paused}
                          onCheckedChange={() => handleTogglePause(grant)}
                          aria-label={`Toggle ${grant.manifest.label}`}
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => handleRevoke(grant)}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-destructive" />
                          <span>Revoke</span>
                        </Button>
                      </div>
                    </div>

                    {expanded && (
                      <RemoteMachinesPanel grant={grant} source={source} onError={setActionError} />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      </SettingsSection>
    </div>
  );
}
