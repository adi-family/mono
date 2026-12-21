import { useState } from "react";
import { ExternalLink, LoaderCircle } from "lucide-react";
import { Button } from "@design-system/ui";

import { startMcpOAuth } from "../../lib/agents";
import type { AgentAwait } from "../../lib/app-chat";

export interface PendingMcpAuthProps {
  item: AgentAwait;
  source?: string;
  cancelling: boolean;
  onCancel: () => void;
}

export function PendingMcpAuth({ item, source, cancelling, onCancel }: PendingMcpAuthProps) {
  const auth = item.mcpAuth;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!auth) return null;

  const label = auth.serverName?.trim() || auth.server;
  const scopeLabel = auth.agent ? `for ${auth.agent}` : "global";

  async function handleSignIn() {
    if (!auth) return;
    setBusy(true);
    setError(null);
    try {
      const started = await startMcpOAuth(auth.server, auth.agent ?? undefined, source);
      window.open(started.authorize_url, "_blank", "noopener");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <div
      data-slot="chat-mcp-auth"
      className="border-border border-t-brand bg-card mb-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-t-2 px-3.5 py-2.5 text-sm"
    >
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">
          Sign in to {label}{" "}
          <span className="text-muted-foreground font-normal text-xs">({scopeLabel})</span>
        </p>
        {item.note.trim() && (
          <p className="text-muted-foreground mt-0.5 text-xs">{item.note.trim()}</p>
        )}
        {error && (
          <p role="alert" className="text-destructive mt-1 text-xs">
            {error}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="brand"
          size="sm"
          disabled={busy || cancelling}
          disabledReason={
            cancelling ? "Cancelling login request." : "Waiting for sign-in to finish."
          }
          onClick={() => void handleSignIn()}
        >
          {busy ? (
            <>
              <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
              Waiting for sign-in…
            </>
          ) : (
            <>
              <ExternalLink aria-hidden="true" className="size-3.5" />
              Sign in to {label}
            </>
          )}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={cancelling}
          disabledReason="Cancelling login request."
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}
