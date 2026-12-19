import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Link2, Plug, RefreshCw, Server, Shield, Trash2 } from "lucide-react";

import { Button, Card, SettingsSection, Switch } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import { useSettingsSource } from "../../lib/settings-source";
import {
  ALL_CAPABILITIES,
  READ_ONLY_CAPABILITIES,
  inviteMcpNode,
  joinMcpGrant,
  loadMcpBridgeGrants,
  loadMcpBridgeStatus,
  mcpBridgeGrantsKey,
  mcpBridgeStatusKey,
  pairMcpGrant,
  pauseMcpGrant,
  revokeMcpGrant,
  type InvitedMcpNode,
  type McpGrant,
  type PairedMcpGrant,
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

  const [label, setLabel] = useState("ChatGPT");
  const [nodeName, setNodeName] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [allAgents, setAllAgents] = useState(true);
  const [agentList, setAgentList] = useState("");
  const [allBases, setAllBases] = useState(true);
  const [baseList, setBaseList] = useState("");
  const [pairing, setPairing] = useState<PairedMcpGrant | null>(null);
  const [invite, setInvite] = useState<InvitedMcpNode | null>(null);
  const [joinCodeInput, setJoinCodeInput] = useState("");
  const [joinSuccess, setJoinSuccess] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  async function refreshAll() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: mcpBridgeStatusKey(source) }),
      queryClient.invalidateQueries({ queryKey: mcpBridgeGrantsKey(source) }),
    ]);
  }

  async function handlePair() {
    setBusy(true);
    setActionError(null);
    try {
      const parseIds = (raw: string) =>
        raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      const allowed_agents: ScopeList = allAgents
        ? { mode: "all" }
        : parseIds(agentList).length
          ? { mode: "allow", ids: parseIds(agentList) }
          : { mode: "none" };
      const allowed_knowledge_bases: ScopeList = allBases
        ? { mode: "all" }
        : parseIds(baseList).length
          ? { mode: "allow", ids: parseIds(baseList) }
          : { mode: "none" };

      const result = await pairMcpGrant(
        source,
        {
          label: label.trim() || "ChatGPT",
          client: "chatgpt",
          capabilities: readOnly ? READ_ONLY_CAPABILITIES : ALL_CAPABILITIES,
          allowed_agents,
          allowed_knowledge_bases,
          allowed_projects: { mode: "all" },
          paused: false,
          linked: false,
        },
        nodeName.trim() || undefined,
      );
      setPairing(result);
      await refreshAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleInvite(grant: McpGrant) {
    setActionError(null);
    try {
      const invited = await inviteMcpNode(source, grant.id);
      setInvite(invited);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleJoin() {
    if (!joinCodeInput.trim()) return;
    setBusy(true);
    setActionError(null);
    setJoinSuccess(null);
    try {
      const joined = await joinMcpGrant(
        source,
        joinCodeInput.trim(),
        {
          label: label.trim() || "ChatGPT",
          client: "chatgpt",
          capabilities: readOnly ? READ_ONLY_CAPABILITIES : ALL_CAPABILITIES,
          allowed_agents: allAgents ? { mode: "all" } : { mode: "none" },
          allowed_knowledge_bases: allBases ? { mode: "all" } : { mode: "none" },
          allowed_projects: { mode: "all" },
          paused: false,
          linked: true,
        },
        nodeName.trim() || undefined,
      );
      setJoinCodeInput("");
      setJoinSuccess(
        `Attached "${joined.node_name}" directly to grant ${joined.grant_id}. It stays reachable in ChatGPT even when your PC is offline.`,
      );
      await refreshAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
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
      if (pairing?.grant_id === grant.id) setPairing(null);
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
        description="Expose selected ADI agents, tasks, and knowledge bases to ChatGPT Apps / Connectors and other remote MCP clients while keeping all data on this machine."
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
                <span className="font-medium text-sm">Remote MCP Bridge</span>
                <StatusBadge
                  variant={status.connected ? "success" : "warning"}
                  status={status.connected ? "connected" : "offline"}
                >
                  {status.connected ? "Connected" : "Idle / Not linked"}
                </StatusBadge>
              </div>
              <Button type="button" variant="ghost" size="sm" onClick={refreshAll}>
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Refresh</span>
              </Button>
            </div>
            <div className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
              <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
                <span className="truncate font-mono">{status.mcp_url}</span>
                <CopyButton value={status.mcp_url} label="Copy URL" />
              </div>
              <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
                <span className="truncate font-mono">Node: {status.node_id}</span>
                <CopyButton value={status.local_url} label="Local /mcp" />
              </div>
            </div>
          </Card>
        )}

        <Card className="p-4 space-y-4">
          <div className="flex items-center gap-2">
            <Link2 className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-medium">Pair ChatGPT or an MCP Client</h3>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block space-y-1 text-xs">
              <span className="text-muted-foreground">Connection label</span>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="ChatGPT — Personal"
                className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm"
              />
            </label>

            <label className="block space-y-1 text-xs">
              <span className="text-muted-foreground">Machine name in ChatGPT</span>
              <input
                type="text"
                value={nodeName}
                onChange={(e) => setNodeName(e.target.value)}
                placeholder="macbook or hetzner-adi"
                className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm font-mono"
              />
            </label>

            <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
              <div>
                <div className="text-sm font-medium">Read-only mode</div>
                <div className="text-xs text-muted-foreground">
                  Allow search/read only; block agent runs and writes
                </div>
              </div>
              <Switch checked={readOnly} onCheckedChange={setReadOnly} />
            </div>

            <div className="space-y-2 rounded-md border border-border p-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium">Allow all agents</span>
                <Switch checked={allAgents} onCheckedChange={setAllAgents} />
              </div>
              {!allAgents && (
                <input
                  type="text"
                  value={agentList}
                  onChange={(e) => setAgentList(e.target.value)}
                  placeholder="adi-agent, researcher (comma-separated)"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1 text-xs font-mono"
                />
              )}
            </div>

            <div className="space-y-2 rounded-md border border-border p-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium">Allow all knowledge bases</span>
                <Switch checked={allBases} onCheckedChange={setAllBases} />
              </div>
              {!allBases && (
                <input
                  type="text"
                  value={baseList}
                  onChange={(e) => setBaseList(e.target.value)}
                  placeholder="project:adi/practices, global/notes"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1 text-xs font-mono"
                />
              )}
            </div>
          </div>

          {actionError && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {actionError}
            </div>
          )}

          <div className="flex items-center gap-3">
            <Button
              type="button"
              onClick={handlePair}
              disabled={busy}
              disabledReason="Generating pairing code"
            >
              {busy ? "Generating…" : "Generate Pairing Code"}
            </Button>
          </div>

          {pairing && (
            <div className="rounded-lg border border-border bg-muted/40 p-4 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs text-muted-foreground">
                    Pairing code (valid {Math.round(pairing.expires_in / 60)} min)
                  </div>
                  <div className="font-mono text-2xl font-semibold tracking-widest">
                    {pairing.pairing_code}
                  </div>
                </div>
                <CopyButton value={pairing.pairing_code} label="Copy Code" />
              </div>
              <p className="text-xs text-muted-foreground">
                In ChatGPT (<strong>Settings → Apps / Developer Mode</strong>), add{" "}
                <code className="font-mono">{pairing.mcp_url}</code> and enter this code on the
                authorization prompt.
              </p>
            </div>
          )}
        </Card>

        <Card className="p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-medium">Active Grants ({grants.length})</h3>
          </div>

          {grants.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No remote MCP clients have been paired with this node yet.
            </p>
          ) : (
            <div className="divide-y divide-border">
              {grants.map((grant) => (
                <div
                  key={grant.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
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
                            ? "Linked"
                            : "Pending"}
                      </StatusBadge>
                    </div>
                    <div className="text-xs text-muted-foreground font-mono">
                      {grant.id} · agents: {formatScope(grant.manifest.allowed_agents)} · bases:{" "}
                      {formatScope(grant.manifest.allowed_knowledge_bases)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => handleInvite(grant)}
                    >
                      <Server className="h-3.5 w-3.5" />
                      <span>Add Headless Node</span>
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
              ))}
            </div>
          )}

          {invite && (
            <div className="rounded-lg border border-border bg-muted/40 p-4 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs text-muted-foreground">
                    Headless node join code for {invite.grant_id} (valid{" "}
                    {Math.round(invite.expires_in / 60)} min)
                  </div>
                  <div className="font-mono text-xl font-semibold tracking-widest">
                    {invite.join_code}
                  </div>
                </div>
                <CopyButton
                  value={`adi-mono mcp expose join ${invite.join_code} --name server-1 --all-agents --all-bases`}
                  label="Copy SSH Command"
                />
              </div>
              <p className="text-xs text-muted-foreground">
                Run on any remote/headless ADI machine so it connects directly to{" "}
                <code className="font-mono">mcp.withadi.dev</code> even when your PC is off.
              </p>
            </div>
          )}
        </Card>

        <Card className="p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Server className="h-4 w-4 text-muted-foreground" />
            <h3 className="text-sm font-medium">Join Existing ChatGPT Connection</h3>
          </div>
          <p className="text-xs text-muted-foreground">
            Attach this machine directly to an existing ChatGPT grant using a join code from another
            ADI node — no re-login in ChatGPT needed.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={joinCodeInput}
              onChange={(e) => setJoinCodeInput(e.target.value)}
              placeholder="XXXX-YYYY"
              className="rounded-md border border-border bg-background px-3 py-1.5 text-sm font-mono uppercase tracking-wider"
            />
            <Button
              type="button"
              onClick={handleJoin}
              disabled={busy || !joinCodeInput.trim()}
              disabledReason={busy ? "Joining grant" : "Enter a join code first"}
            >
              Attach Node
            </Button>
          </div>
          {joinSuccess && (
            <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs">
              {joinSuccess}
            </div>
          )}
        </Card>
      </SettingsSection>
    </div>
  );
}
