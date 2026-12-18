import { Badge, Button, Card } from "@design-system/ui";

import { formatRemaining, normalizeRole, type FleetPendingInvite } from "../../../lib/users";
import type { UserActions } from "./useUserActions";

export function OpenInvitesList({
  invites,
  nowUnix,
  actions,
}: {
  invites: FleetPendingInvite[];
  nowUnix: number;
  actions: UserActions;
}) {
  if (invites.length === 0) return null;

  return (
    <div data-slot="users-open-invites" className="space-y-2.5">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">Open invites ({invites.length})</h3>
      </div>
      <div className="space-y-2">
        {invites.map((invite) => {
          const cancelling = actions.busy === `cancel:${invite.nonce}`;
          const target = invite.petname || invite.username || "Any device";
          const role = invite.role ? normalizeRole(invite.role) : "admin";
          return (
            <Card
              key={invite.nonce}
              data-slot="users-open-invite-row"
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-sm font-medium">{target}</span>
                  {invite.petname && invite.username && (
                    <span className="text-muted-foreground font-mono text-xs">
                      user: {invite.username}
                    </span>
                  )}
                  <Badge variant={role === "admin" ? "default" : "secondary"} dot={false}>
                    {role}
                  </Badge>
                  <Badge variant="warning">
                    Expires in {formatRemaining(invite.expires, nowUnix)}
                  </Badge>
                </div>
                {invite.grants && invite.grants.length > 0 && (
                  <div className="text-muted-foreground font-mono text-xs">
                    Grants: {invite.grants.join(", ")}
                  </div>
                )}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-slot="users-invite-cancel"
                disabled={cancelling}
                disabledReason="Cancelling invite…"
                onClick={() => void actions.cancelInvite(invite.nonce)}
              >
                {cancelling ? "Cancelling…" : "Cancel invite"}
              </Button>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
