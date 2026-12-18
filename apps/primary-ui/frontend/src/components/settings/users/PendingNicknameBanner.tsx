import { Button, Card } from "@design-system/ui";

import type { FleetNode } from "../../../lib/users";
import type { UserActions } from "./useUserActions";

export function PendingNicknameBanner({
  nodes,
  actions,
}: {
  nodes: FleetNode[];
  actions: UserActions;
}) {
  const pending = nodes.filter((node) => node.pending_nickname);
  if (pending.length === 0) return null;

  return (
    <Card
      data-slot="users-pending-nicknames"
      className="border-amber-500/40 bg-amber-500/[0.04] p-4"
    >
      <h3 className="text-sm font-semibold">Pending nickname changes</h3>
      <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
        These paired devices announced a different nickname. Accept to update the displayed nickname
        or dismiss to keep the current one.
      </p>
      <ul className="mt-3 divide-y rounded-lg border bg-background">
        {pending.map((node) => {
          const busy =
            actions.busy === `nick-accept:${node.petname}` ||
            actions.busy === `nick-dismiss:${node.petname}`;
          return (
            <li
              key={node.petname}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm"
            >
              <div className="min-w-0">
                <span className="font-mono font-medium">{node.petname}</span>
                <span className="text-muted-foreground mx-1.5">·</span>
                <span className="text-muted-foreground">
                  {node.nickname || "unnamed"} →{" "}
                  <strong className="text-foreground font-medium">{node.pending_nickname}</strong>
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  disabledReason="Updating nickname…"
                  onClick={() => void actions.dismissNickname(node.petname)}
                >
                  Dismiss
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  disabledReason="Updating nickname…"
                  onClick={() => void actions.acceptNickname(node.petname)}
                >
                  Accept
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
