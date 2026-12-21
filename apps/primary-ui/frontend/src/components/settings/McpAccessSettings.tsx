import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  KeyRound,
  Pencil,
  Plug,
  RefreshCw,
  Server,
  Shield,
  Trash2,
  X,
} from "lucide-react";

import { Button, Card, SettingsSection, Switch } from "@design-system/ui";

import { useChatFleet } from "../../lib/app-chat-selection";
import { sourceName } from "../../lib/app-chat-sources";
import { useSettingsSource } from "../../lib/settings-source";
import {
  ALL_CAPABILITIES,
  READ_ONLY_CAPABILITIES,
  detachGrantNode,
  inviteMcpNode,
  joinMcpGrant,
  loadGrantNodes,
  loadMcpBridgeGrants,
  loadMcpBridgeStatus,
  mcpBridgeGrantsKey,
  mcpBridgeStatusKey,
  pairMcpGrant,
  pauseMcpGrant,
  revokeMcpGrant,
  saveMcpGrant,
  type InvitedMcpNode,
  type McpCapability,
  type McpGrant,
  type PairedMcpGrant,
  type ScopeList,
} from "../../lib/mcp-bridge";
import { LoadProblem, StatusBadge } from "./shared";

const WRITE_CAPABILITIES: McpCapability[] = [
  "knowledge_write",
  "tasks_write",
  "agents_chat",
  "agents_stop",
];

function isReadOnlyGrant(capabilities: McpCapability[]): boolean {
  return !capabilities.some((c) => WRITE_CAPABILITIES.includes(c));
}

function formatScope(scope: ScopeList): string {
  if (scope.mode === "all") return "All";
  if (scope.mode === "none") return "None";
  return scope.ids.length ? scope.ids.join(", ") : "None";
}

function scopeToInput(scope: ScopeList): string {
  if (scope.mode === "all") return "*";
  if (scope.mode === "none") return "";
  return scope.ids.join(", ");
}

function parseScopeInput(raw: string): ScopeList {
  const trimmed = raw.trim();
  if (trimmed === "*" || trimmed.toLowerCase() === "all") {
    return { mode: "all" };
  }
  if (!trimmed || trimmed.toLowerCase() === "none") {
    return { mode: "none" };
  }
  const ids = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.length > 0 ? { mode: "allow", ids } : { mode: "none" };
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
  const [detachingNodeId, setDetachingNodeId] = useState<string | null>(null);
  const [attachedNotice, setAttachedNotice] = useState<string | null>(null);
  const [invite, setInvite] = useState<InvitedMcpNode | null>(null);
  const [inviting, setInviting] = useState(false);

  const nodesQuery = useQuery({
    queryKey: ["mcp-bridge", "grant-nodes", source ?? "local", grant.id],
    queryFn: () => loadGrantNodes(source, grant.id),
    refetchInterval: 10_000,
  });

  // When viewing a remote node's settings, inspect local bridge status so the local machine itself
  // can also be attached in one click if it isn't already on this grant.
  const localStatusQuery = useQuery({
    queryKey: mcpBridgeStatusKey(undefined),
    queryFn: () => loadMcpBridgeStatus(undefined),
    enabled: source !== undefined,
  });

  const attachedNodes = nodesQuery.data ?? [];
  const attachedNames = new Set(attachedNodes.map((n) => n.node_name.toLowerCase()));
  const attachedIds = new Set(attachedNodes.map((n) => n.node_id));

  const availableTargets: { key: string; targetSource: string | undefined; displayName: string }[] =
    [];
  if (
    source !== undefined &&
    localStatusQuery.data &&
    !attachedIds.has(localStatusQuery.data.node_id)
  ) {
    availableTargets.push({
      key: "__local__",
      targetSource: undefined,
      displayName: "This machine",
    });
  }
  for (const n of fleetNodes) {
    if (!n.locked && n.node !== source && !attachedNames.has(n.node.toLowerCase())) {
      availableTargets.push({
        key: n.node,
        targetSource: n.node,
        displayName: n.node,
      });
    }
  }

  async function handleAttachTarget(target: {
    key: string;
    targetSource: string | undefined;
    displayName: string;
  }) {
    setAttachingNode(target.key);
    setAttachedNotice(null);
    onError(null);
    try {
      const minted = await inviteMcpNode(source, grant.id);
      await joinMcpGrant(
        target.targetSource,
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
        target.targetSource,
      );
      setAttachedNotice(
        `Connected "${target.displayName}". It now talks directly to mcp.withadi.dev even when other machines are offline.`,
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["mcp-bridge", "grant-nodes", source ?? "local", grant.id],
        }),
        queryClient.invalidateQueries({ queryKey: mcpBridgeGrantsKey(target.targetSource) }),
        queryClient.invalidateQueries({ queryKey: mcpBridgeStatusKey(target.targetSource) }),
      ]);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setAttachingNode(null);
    }
  }

  async function handleDetachNode(nodeId: string, nodeName: string) {
    setDetachingNodeId(nodeId);
    setAttachedNotice(null);
    onError(null);
    try {
      await detachGrantNode(source, grant.id, nodeId);
      setAttachedNotice(`Detached "${nodeName}" from this connection.`);
      await queryClient.invalidateQueries({
        queryKey: ["mcp-bridge", "grant-nodes", source ?? "local", grant.id],
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setDetachingNodeId(null);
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

  const readOnlyFlag = isReadOnlyGrant(grant.manifest.capabilities) ? " --read-only" : "";
  const sshJoinCmd = invite
    ? `adi-mono mcp expose join ${invite.join_code} --name <machine-name>${readOnlyFlag} --all-agents --all-bases`
    : "";

  return (
    <div className="mt-3 rounded-lg border border-border bg-muted/30 p-3.5 space-y-3">
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-muted-foreground">Machines on this connection</div>
        {nodesQuery.isPending ? (
          <div className="text-xs text-muted-foreground">Loading machines…</div>
        ) : nodesQuery.isError ? (
          <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              Could not load attached machines:{" "}
              {nodesQuery.error instanceof Error
                ? nodesQuery.error.message
                : String(nodesQuery.error)}
            </span>
          </div>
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
                {attachedNodes.length > 1 && (
                  <button
                    type="button"
                    title={`Detach ${n.node_name}`}
                    aria-label={`Detach ${n.node_name}`}
                    disabled={detachingNodeId === n.node_id}
                    onClick={() => handleDetachNode(n.node_id, n.node_name)}
                    className="ml-1 inline-flex items-center rounded p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {availableTargets.length > 0 && (
        <div className="space-y-1.5 border-t border-border pt-3">
          <div className="text-xs font-medium text-muted-foreground">
            Add from your ADI Fleet (1-click)
          </div>
          <div className="flex flex-wrap gap-2">
            {availableTargets.map((target) => {
              const busy = attachingNode === target.key;
              return (
                <Button
                  key={target.key}
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleAttachTarget(target)}
                  disabled={attachingNode !== null}
                  disabledReason={`Connecting ${target.displayName}…`}
                >
                  <Server className="h-3.5 w-3.5" />
                  <span>
                    {busy ? `Connecting ${target.displayName}…` : `Connect ${target.displayName}`}
                  </span>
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
              <CopyButton value={sshJoinCmd} label="Copy Command" />
            </div>
            <pre className="overflow-x-auto rounded bg-muted/60 px-2.5 py-2 text-xs font-mono">
              {sshJoinCmd}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}

function GrantScopeEditor({
  grant,
  source,
  onSaved,
  onCancel,
  onError,
}: {
  grant: McpGrant;
  source: string | undefined;
  onSaved: () => Promise<void>;
  onCancel: () => void;
  onError: (msg: string | null) => void;
}) {
  const [label, setLabel] = useState(grant.manifest.label || "");
  const [readOnly, setReadOnly] = useState(isReadOnlyGrant(grant.manifest.capabilities));
  const [agentsRaw, setAgentsRaw] = useState(scopeToInput(grant.manifest.allowed_agents));
  const [basesRaw, setBasesRaw] = useState(scopeToInput(grant.manifest.allowed_knowledge_bases));
  const [projectsRaw, setProjectsRaw] = useState(scopeToInput(grant.manifest.allowed_projects));
  const [saving, setSaving] = useState(false);

  async function handleSave() {
    setSaving(true);
    onError(null);
    try {
      await saveMcpGrant(source, grant.id, {
        ...grant.manifest,
        label: label.trim() || grant.manifest.label || "MCP Client",
        capabilities: readOnly ? READ_ONLY_CAPABILITIES : ALL_CAPABILITIES,
        allowed_agents: parseScopeInput(agentsRaw),
        allowed_knowledge_bases: parseScopeInput(basesRaw),
        allowed_projects: parseScopeInput(projectsRaw),
      });
      await onSaved();
      onCancel();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mt-3 rounded-lg border border-border bg-muted/30 p-3.5 space-y-3">
      <div className="text-xs font-medium text-muted-foreground">Edit connection scope</div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1 text-xs">
          <span className="text-muted-foreground">Label</span>
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="border-input bg-background w-full rounded-md border px-2.5 py-1.5 text-xs outline-none focus:ring-2 focus:ring-blue-500/40"
          />
        </label>
        <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-1.5">
          <div>
            <div className="text-xs font-medium">Read-only</div>
            <div className="text-[11px] text-muted-foreground">Disable writes &amp; agent chat</div>
          </div>
          <Switch checked={readOnly} onCheckedChange={setReadOnly} aria-label="Read-only scope" />
        </div>
        <label className="block space-y-1 text-xs">
          <span className="text-muted-foreground">Allowed agents (`*` or comma-separated)</span>
          <input
            type="text"
            value={agentsRaw}
            onChange={(e) => setAgentsRaw(e.target.value)}
            placeholder="* or agent-a, agent-b"
            className="border-input bg-background w-full rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-blue-500/40"
          />
        </label>
        <label className="block space-y-1 text-xs">
          <span className="text-muted-foreground">
            Allowed knowledge bases (`*` or comma-separated)
          </span>
          <input
            type="text"
            value={basesRaw}
            onChange={(e) => setBasesRaw(e.target.value)}
            placeholder="* or project:adi/practices"
            className="border-input bg-background w-full rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-blue-500/40"
          />
        </label>
        <label className="block space-y-1 text-xs sm:col-span-2">
          <span className="text-muted-foreground">Allowed projects (`*` or comma-separated)</span>
          <input
            type="text"
            value={projectsRaw}
            onChange={(e) => setProjectsRaw(e.target.value)}
            placeholder="* or adi, website"
            className="border-input bg-background w-full rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-blue-500/40"
          />
        </label>
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={handleSave}
          disabled={saving}
          disabledReason="Saving grant…"
        >
          {saving ? "Saving…" : "Save Scope"}
        </Button>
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
  const [editingGrantId, setEditingGrantId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Collapsible manual pairing code generator (for headless/remote or cross-browser pairing).
  const [showManualPair, setShowManualPair] = useState(false);
  const [pairLabel, setPairLabel] = useState("ChatGPT");
  const [pairReadOnly, setPairReadOnly] = useState(false);
  const [pairAgents, setPairAgents] = useState("*");
  const [pairBases, setPairBases] = useState("*");
  const [pairProjects, setPairProjects] = useState("*");
  const [pairing, setPairing] = useState(false);
  const [pairedResult, setPairedResult] = useState<PairedMcpGrant | null>(null);

  async function refreshAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: mcpBridgeStatusKey(source) }),
      queryClient.invalidateQueries({ queryKey: mcpBridgeGrantsKey(source) }),
    ]);
  }

  async function handleGeneratePairingCode() {
    setPairing(true);
    setActionError(null);
    try {
      const res = await pairMcpGrant(source, {
        label: pairLabel.trim() || "ChatGPT",
        client: "chatgpt",
        capabilities: pairReadOnly ? READ_ONLY_CAPABILITIES : ALL_CAPABILITIES,
        allowed_agents: parseScopeInput(pairAgents),
        allowed_knowledge_bases: parseScopeInput(pairBases),
        allowed_projects: parseScopeInput(pairProjects),
        paused: false,
        linked: false,
      });
      setPairedResult(res);
      await refreshAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setPairing(false);
    }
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
      if (editingGrantId === grant.id) setEditingGrantId(null);
      setConfirmRevokeId(null);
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

            <div className="border-t border-border pt-3">
              <button
                type="button"
                onClick={() => setShowManualPair((v) => !v)}
                className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                <KeyRound className="h-3.5 w-3.5" />
                <span>Manual pairing code (for another device or browser)</span>
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform ${showManualPair ? "rotate-180" : ""}`}
                />
              </button>

              {showManualPair && (
                <div className="mt-3 space-y-3 rounded-lg border border-border bg-muted/30 p-3.5">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block space-y-1 text-xs">
                      <span className="text-muted-foreground">Connection label</span>
                      <input
                        type="text"
                        value={pairLabel}
                        onChange={(e) => setPairLabel(e.target.value)}
                        placeholder="ChatGPT"
                        className="border-input bg-background w-full rounded-md border px-2.5 py-1.5 text-xs outline-none focus:ring-2 focus:ring-blue-500/40"
                      />
                    </label>
                    <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-1.5">
                      <div>
                        <div className="text-xs font-medium">Read-only</div>
                        <div className="text-[11px] text-muted-foreground">
                          Search &amp; inspect only
                        </div>
                      </div>
                      <Switch
                        checked={pairReadOnly}
                        onCheckedChange={setPairReadOnly}
                        aria-label="Manual pairing read-only"
                      />
                    </div>
                    <label className="block space-y-1 text-xs">
                      <span className="text-muted-foreground">Agents (`*` or comma-separated)</span>
                      <input
                        type="text"
                        value={pairAgents}
                        onChange={(e) => setPairAgents(e.target.value)}
                        className="border-input bg-background w-full rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-blue-500/40"
                      />
                    </label>
                    <label className="block space-y-1 text-xs">
                      <span className="text-muted-foreground">
                        Knowledge bases (`*` or comma-separated)
                      </span>
                      <input
                        type="text"
                        value={pairBases}
                        onChange={(e) => setPairBases(e.target.value)}
                        className="border-input bg-background w-full rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-blue-500/40"
                      />
                    </label>
                    <label className="block space-y-1 text-xs sm:col-span-2">
                      <span className="text-muted-foreground">
                        Projects (`*` or comma-separated)
                      </span>
                      <input
                        type="text"
                        value={pairProjects}
                        onChange={(e) => setPairProjects(e.target.value)}
                        className="border-input bg-background w-full rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus:ring-2 focus:ring-blue-500/40"
                      />
                    </label>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-muted-foreground">
                      Code expires in 10 minutes and can be used once.
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      onClick={handleGeneratePairingCode}
                      disabled={pairing}
                      disabledReason="Generating pairing code…"
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      <span>{pairing ? "Generating…" : "Generate Pairing Code"}</span>
                    </Button>
                  </div>

                  {pairedResult && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2">
                      <div className="space-y-0.5">
                        <div className="text-[11px] text-muted-foreground">
                          Enter this code on the consent page (valid{" "}
                          {Math.round(pairedResult.expires_in / 60)} min):
                        </div>
                        <div className="font-mono text-base font-semibold tracking-widest">
                          {pairedResult.pairing_code}
                        </div>
                      </div>
                      <CopyButton value={pairedResult.pairing_code} label="Copy Code" />
                    </div>
                  )}
                </div>
              )}
            </div>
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
                const editing = editingGrantId === grant.id;
                const confirmingRevoke = confirmRevokeId === grant.id;
                const readOnly = isReadOnlyGrant(grant.manifest.capabilities);
                return (
                  <div key={grant.id} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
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
                          {readOnly && (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                              Read-only
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-muted-foreground font-mono">
                          agents: {formatScope(grant.manifest.allowed_agents)} · knowledge:{" "}
                          {formatScope(grant.manifest.allowed_knowledge_bases)} · projects:{" "}
                          {formatScope(grant.manifest.allowed_projects)}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant={editing ? "secondary" : "outline"}
                          size="sm"
                          onClick={() => {
                            setEditingGrantId(editing ? null : grant.id);
                            if (!editing) setExpandedGrantId(null);
                          }}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          <span>Scope</span>
                        </Button>
                        <Button
                          type="button"
                          variant={expanded ? "secondary" : "outline"}
                          size="sm"
                          onClick={() => {
                            setExpandedGrantId(expanded ? null : grant.id);
                            if (!expanded) setEditingGrantId(null);
                          }}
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
                        {confirmingRevoke ? (
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              variant="destructive"
                              size="sm"
                              onClick={() => handleRevoke(grant)}
                            >
                              Confirm Revoke
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setConfirmRevokeId(null)}
                            >
                              Cancel
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setConfirmRevokeId(grant.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-destructive" />
                            <span>Revoke</span>
                          </Button>
                        )}
                      </div>
                    </div>

                    {editing && (
                      <GrantScopeEditor
                        grant={grant}
                        source={source}
                        onSaved={refreshAll}
                        onCancel={() => setEditingGrantId(null)}
                        onError={setActionError}
                      />
                    )}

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
