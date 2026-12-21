import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, Plug, Shield } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";

import { Button, Card, Switch } from "@design-system/ui";

import {
  ALL_CAPABILITIES,
  READ_ONLY_CAPABILITIES,
  approveAuthorizeSession,
  loadAuthorizeSession,
  mcpBridgeGrantsKey,
  mcpBridgeStatusKey,
} from "../lib/mcp-bridge";

export function McpConnect() {
  const [searchParams] = useSearchParams();
  const sessionId = searchParams.get("session")?.trim() ?? "";
  const queryClient = useQueryClient();

  const sessionQuery = useQuery({
    queryKey: ["mcp-bridge", "session", sessionId],
    queryFn: () => loadAuthorizeSession(sessionId),
    enabled: sessionId.length > 0,
    retry: false,
  });

  const [label, setLabel] = useState("");
  const seededSessionRef = useRef<string | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [approving, setApproving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [redirecting, setRedirecting] = useState(false);
  const [cancelled, setCancelled] = useState(false);

  // Seed default label once per session so the user can freely clear and type a custom label.
  useEffect(() => {
    if (sessionQuery.data && seededSessionRef.current !== sessionQuery.data.session_id) {
      seededSessionRef.current = sessionQuery.data.session_id;
      setLabel(sessionQuery.data.client_name || "");
    }
  }, [sessionQuery.data]);

  async function handleApprove() {
    if (!sessionId || !sessionQuery.data) return;
    setApproving(true);
    setError(null);
    try {
      const clientLabel = label.trim() || sessionQuery.data.client_name || "MCP Client";
      const res = await approveAuthorizeSession(sessionId, {
        label: clientLabel,
        client: sessionQuery.data.redirect_host || "mcp-client",
        capabilities: readOnly ? READ_ONLY_CAPABILITIES : ALL_CAPABILITIES,
        allowed_agents: { mode: "all" },
        allowed_knowledge_bases: { mode: "all" },
        allowed_projects: { mode: "all" },
        paused: false,
        linked: true,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: mcpBridgeStatusKey(undefined) }),
        queryClient.invalidateQueries({ queryKey: mcpBridgeGrantsKey(undefined) }),
      ]);
      setRedirecting(true);
      window.location.assign(res.complete_url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setApproving(false);
    }
  }

  function handleCancel() {
    const redirectUri = sessionQuery.data?.redirect_uri;
    if (redirectUri) {
      try {
        const target = new URL(redirectUri);
        target.searchParams.set("error", "access_denied");
        target.searchParams.set("error_description", "User cancelled authorization");
        if (sessionQuery.data?.state) {
          target.searchParams.set("state", sessionQuery.data.state);
        }
        window.location.assign(target.toString());
        return;
      } catch {
        // Fall through to inline cancelled state if redirect_uri cannot be parsed.
      }
    }
    setCancelled(true);
  }

  return (
    <div className="flex min-h-full w-full items-center justify-center p-6">
      <Card className="w-full max-w-md space-y-5 p-6">
        <div className="flex items-start gap-3">
          <div className="bg-primary/10 text-primary flex size-10 shrink-0 items-center justify-center rounded-lg">
            <Plug className="size-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold tracking-tight">Connect AI client to ADI</h1>
            <p className="text-muted-foreground mt-0.5 text-sm">
              Approve access directly on your local ADI instance — no pairing code needed.
            </p>
          </div>
        </div>

        {!sessionId ? (
          <div className="bg-destructive/10 text-destructive flex items-start gap-2 rounded-lg p-3 text-sm">
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            <div>
              Missing connection session. Start the connection from ChatGPT or Claude, or manage
              existing connections in{" "}
              <Link to="/settings/mcp-access" className="underline">
                MCP Access settings
              </Link>
              .
            </div>
          </div>
        ) : sessionQuery.isPending ? (
          <p className="text-muted-foreground py-4 text-sm">Verifying connection request…</p>
        ) : sessionQuery.isError ? (
          <div className="space-y-4">
            <div className="bg-destructive/10 text-destructive flex items-start gap-2 rounded-lg p-3 text-sm">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <div>
                {sessionQuery.error instanceof Error
                  ? sessionQuery.error.message
                  : "This connection session expired or could not be verified."}
              </div>
            </div>
            <div className="flex justify-end">
              <Link to="/settings/mcp-access">
                <Button type="button" variant="outline">
                  Open MCP Access
                </Button>
              </Link>
            </div>
          </div>
        ) : redirecting ? (
          <div className="flex items-center gap-2 py-4 text-sm text-emerald-500">
            <CheckCircle2 className="size-4 shrink-0" />
            <span>Approved! Returning to {sessionQuery.data.client_name}…</span>
          </div>
        ) : cancelled ? (
          <div className="space-y-4">
            <div className="border-border bg-muted/40 rounded-lg border p-3.5 text-sm">
              Connection request cancelled. No access was granted to {sessionQuery.data.client_name}
              .
            </div>
            <div className="flex justify-end">
              <Link to="/settings/mcp-access">
                <Button type="button" variant="outline">
                  Open MCP Access
                </Button>
              </Link>
            </div>
          </div>
        ) : sessionQuery.data.approved ? (
          <div className="space-y-4">
            <div className="flex items-start gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3.5 text-sm">
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-500" />
              <div>
                This connection request for <strong>{sessionQuery.data.client_name}</strong> has
                already been approved. You can close this tab or manage your connections in ADI.
              </div>
            </div>
            <div className="flex justify-end">
              <Link to="/settings/mcp-access">
                <Button type="button" variant="outline">
                  Open MCP Access
                </Button>
              </Link>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="border-border bg-muted/40 rounded-lg border p-3.5 text-sm">
              <div className="font-medium">{sessionQuery.data.client_name}</div>
              {sessionQuery.data.redirect_host ? (
                <div className="text-muted-foreground mt-0.5 text-xs">
                  Verified callback host: <code>{sessionQuery.data.redirect_host}</code>
                </div>
              ) : null}
              <div className="text-muted-foreground mt-2 flex items-center gap-1.5 text-xs">
                <Shield className="size-3.5 shrink-0" />
                <span>Your data stays on this machine. Pause or revoke anytime in ADI.</span>
              </div>
            </div>

            <label className="block space-y-1.5 text-sm">
              <span className="text-muted-foreground text-xs font-medium">Connection label</span>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={sessionQuery.data.client_name}
                className="border-input bg-background w-full rounded-md border px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-blue-500/40"
              />
            </label>

            <div className="border-border flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5">
              <div>
                <div className="text-sm font-medium">Read-only access</div>
                <div className="text-muted-foreground text-xs">
                  Allow searching knowledge, tasks, and agents without edits or starting runs.
                </div>
              </div>
              <Switch
                checked={readOnly}
                onCheckedChange={setReadOnly}
                aria-label="Read-only access"
              />
            </div>

            {error ? (
              <div className="bg-destructive/10 text-destructive flex items-start gap-2 rounded-lg p-3 text-sm">
                <AlertCircle className="mt-0.5 size-4 shrink-0" />
                <span>{error}</span>
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-2 pt-1">
              <Button type="button" variant="outline" onClick={handleCancel}>
                Cancel
              </Button>
              <Button
                type="button"
                onClick={handleApprove}
                disabled={approving}
                disabledReason="Approving connection…"
              >
                {approving ? "Connecting…" : "Approve & Connect"}
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
