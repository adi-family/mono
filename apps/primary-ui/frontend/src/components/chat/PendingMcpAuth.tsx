import { useEffect, useState } from "react";
import { ArrowUpRight, ExternalLink, LoaderCircle } from "lucide-react";
import { Button } from "@design-system/ui";

import { startMcpOAuth } from "../../lib/agents";
import type { AgentAwait } from "../../lib/app-chat";

/**
 * How long the machine waits for the provider to send somebody back: `start_oauth_flow` in adi-mcp.
 * The provider's page opens after that too, but returns to an address where nobody answers.
 */
const signInLastsMs = 5 * 60_000;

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
  /**
   * The provider's page for the sign-in being waited for. The card links to it, because a browser
   * may take the page for a pop-up and block it, and nothing here can tell that it did: with
   * `noopener`, and in the Mac app always, `window.open` answers null when the page opens too.
   */
  const [signInUrl, setSignInUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!signInUrl) return;
    const timer = setTimeout(() => {
      setSignInUrl(null);
      setError("The sign-in was not finished within 5 minutes. Start it again.");
    }, signInLastsMs);
    return () => clearTimeout(timer);
  }, [signInUrl]);

  if (!auth) return null;

  const label = auth.serverName?.trim() || auth.server;
  const scopeLabel = auth.agent ? `for ${auth.agent}` : "global";

  async function handleSignIn() {
    if (!auth) return;
    setBusy(true);
    setError(null);
    setSignInUrl(null);
    try {
      const started = await startMcpOAuth(auth.server, auth.agent ?? undefined, source);
      setSignInUrl(started.authorize_url);
      // Never without `noopener`: the tool server names this address, and in a window that this page
      // can reach, a `javascript:` one would run as the panel.
      window.open(started.authorize_url, "_blank", "noopener");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-slot="chat-mcp-auth"
      className="border-border border-t-brand bg-card mb-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-t-2 px-3.5 py-2.5 text-sm"
    >
      <div className="min-w-0 flex-1 basis-64">
        <p className="font-medium text-foreground">
          Sign in to {label}{" "}
          <span className="text-muted-foreground font-normal text-xs">({scopeLabel})</span>
        </p>
        {item.note.trim() && (
          <p className="text-muted-foreground mt-0.5 text-xs">{item.note.trim()}</p>
        )}
        {signInUrl && (
          <p role="status" className="text-muted-foreground mt-1 text-xs">
            Waiting for sign-in… If no page opened, your browser blocked it: open it from here.
          </p>
        )}
        {error && (
          <p role="alert" className="text-destructive mt-1 text-xs">
            {error}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {signInUrl ? (
          <>
            <Button asChild variant="brand" size="sm">
              <a
                href={signInUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-slot="chat-mcp-auth-link"
              >
                Open the sign-in page
                <ArrowUpRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              </a>
            </Button>
            {/* Not the same sign-in once more: one that was refused or failed at the provider is
                over on the machine too, and the card does not hear of it. */}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={cancelling}
              disabledReason="Cancelling login request."
              onClick={() => void handleSignIn()}
            >
              Start again
            </Button>
          </>
        ) : (
          <Button
            type="button"
            variant="brand"
            size="sm"
            disabled={busy || cancelling}
            disabledReason={cancelling ? "Cancelling login request." : "The sign-in is starting."}
            onClick={() => void handleSignIn()}
          >
            {busy ? (
              <>
                <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                Starting…
              </>
            ) : (
              <>
                <ExternalLink aria-hidden="true" className="size-3.5" />
                Sign in to {label}
              </>
            )}
          </Button>
        )}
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
