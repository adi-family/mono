import { useEffect } from "react";
import { ArrowUpRight } from "lucide-react";

import { Button } from "@design-system/ui";

import type { McpServerDto } from "../../../lib/agents";

/**
 * How long the machine waits for the provider to send somebody back: `start_oauth_flow` in adi-mcp.
 * The provider's page opens after that too, but returns to an address where nobody answers.
 */
const signInLastsMs = 5 * 60_000;

/** A sign-in to a tool server that the machine waits for. */
export type McpSignIn = {
  /** The provider's page. */
  url: string;
  /** The agent it is for. Without one, it is for every agent that has no sign-in of its own. */
  agent?: string;
  startedAt: number;
};

/**
 * Asks the machine about a sign-in for as long as this is shown, and links to the provider's page. A
 * browser may take that page for a pop-up and block it, and nothing here can tell that it did: with
 * `noopener`, and in the Mac app always, `window.open` answers null when the page opens too.
 */
export function McpSignInWait({
  signIn,
  serverId,
  onRefetch,
  onStartAgain,
  onEnd,
  onTimeUp,
}: {
  signIn: McpSignIn;
  serverId: string;
  onRefetch: () => Promise<{ data?: { servers: McpServerDto[] } }>;
  onStartAgain: () => void;
  /** The sign-in is there, or the person gave it up. */
  onEnd: () => void;
  onTimeUp: () => void;
}) {
  useEffect(() => {
    let shown = true;
    async function wait() {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (!shown) return;
        const { data } = await onRefetch();
        if (!shown) return;
        const oauth = data?.servers.find((server) => server.id === serverId)?.oauth;
        if (oauth?.connected && oauth.source === (signIn.agent ? "agent" : "global"))
          return onEnd();
        if (Date.now() - signIn.startedAt >= signInLastsMs) return onTimeUp();
      }
    }
    void wait();
    return () => {
      shown = false;
    };
  }, [signIn]);

  return (
    <span
      data-slot="agent-mcp-sign-in"
      className="mt-2 flex flex-wrap items-center gap-1"
      // The card around this is the label of a checkbox, which a click in here must not tick. A
      // browser may pass on even one on a button, if the button is gone by the end of it.
      onClick={(event) => event.preventDefault()}
    >
      <span role="status" className="text-muted-foreground basis-full text-xs">
        Waiting for sign-in… If no page opened, your browser blocked it: open it from here.
      </span>
      <Button asChild variant="outline" size="sm" className="text-xs">
        <a
          href={signIn.url}
          target="_blank"
          rel="noopener noreferrer"
          data-slot="agent-mcp-sign-in-link"
          onClick={(event) => event.stopPropagation()}
        >
          Open the sign-in page
          <ArrowUpRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
        </a>
      </Button>
      {/* Not the same sign-in once more: one that was refused or failed at the provider is over on
          the machine too, and the page does not hear of it. */}
      <Button type="button" variant="ghost" size="sm" className="text-xs" onClick={onStartAgain}>
        Start again
      </Button>
      <Button type="button" variant="ghost" size="sm" className="text-xs" onClick={onEnd}>
        Cancel
      </Button>
    </span>
  );
}
