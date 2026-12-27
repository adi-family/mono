import { useState } from "react";
import { Check, Link2, Unlink, Users, X } from "lucide-react";

import { Badge, Button, Card } from "@design-system/ui";

import type { SiblingsMe } from "../../../lib/users";
import type { UserActions } from "./useUserActions";

function memberLabel(id: string, localNickname: string): string {
  if (id === "local") {
    return localNickname ? `This machine (${localNickname})` : "This machine (local)";
  }
  return id;
}

export function SiblingsPanel({ state, actions }: { state: SiblingsMe; actions: UserActions }) {
  const [selectedTarget, setSelectedTarget] = useState("");
  const confirmed = state.siblings.length >= 2;
  const availableCandidates = state.candidates.filter(
    (c) =>
      !state.outgoing.some((r) => r.to === c.id) && !state.incoming.some((r) => r.from === c.id),
  );
  const chosenTarget =
    selectedTarget && availableCandidates.some((c) => c.id === selectedTarget)
      ? selectedTarget
      : (availableCandidates[0]?.id ?? "");

  if (
    !confirmed &&
    state.incoming.length === 0 &&
    state.outgoing.length === 0 &&
    availableCandidates.length === 0
  ) {
    return null;
  }

  return (
    <Card data-slot="siblings-panel" className="space-y-4 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Users className="text-muted-foreground size-4" aria-hidden="true" />
            <h4 className="text-sm font-semibold">Sibling accounts</h4>
            {confirmed && (
              <Badge variant="success" dot={false}>
                {state.siblings.length} linked
              </Badge>
            )}
            {state.incoming.length > 0 && (
              <Badge variant="warning" dot={false}>
                {state.incoming.length} awaiting confirmation
              </Badge>
            )}
          </div>
          <p className="text-muted-foreground text-xs">
            Link machines that belong to you. Both machines must confirm; once confirmed, chats,
            awaits, rooms, read state, and notifications are shared while config stays per machine.
          </p>
        </div>
        <span className="text-muted-foreground font-mono text-xs">
          You: {memberLabel(state.self_id, state.local_nickname)}
        </span>
      </div>

      {/* Incoming confirmation requests */}
      {state.incoming.length > 0 && (
        <div className="space-y-2 border-t pt-3" data-slot="siblings-incoming">
          <div className="text-xs font-medium">Awaiting your confirmation</div>
          <div className="space-y-2">
            {state.incoming.map((req) => (
              <div
                key={`${req.from}->${req.to}`}
                className="bg-muted/50 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2"
              >
                <div className="text-xs">
                  <span className="font-mono font-medium">
                    {memberLabel(req.from, state.local_nickname)}
                  </span>{" "}
                  <span className="text-muted-foreground">
                    wants to link as your sibling account.
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    data-slot="sibling-confirm"
                    disabled={actions.busy !== null}
                    disabledReason="Wait for the current fleet action to finish."
                    onClick={() => void actions.confirmSibling(req.from)}
                  >
                    <Check className="size-3.5" aria-hidden="true" />
                    Confirm
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-slot="sibling-decline"
                    disabled={actions.busy !== null}
                    disabledReason="Wait for the current fleet action to finish."
                    onClick={() => void actions.cancelSibling(req.from)}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                    Decline
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Confirmed sibling group */}
      {confirmed && (
        <div className="space-y-2 border-t pt-3" data-slot="siblings-group">
          <div className="text-xs font-medium">Grouped as me</div>
          <div className="flex flex-wrap items-center gap-1.5">
            {state.siblings.map((member) => (
              <span
                key={member}
                data-slot="sibling-member"
                className="bg-muted inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs"
              >
                <span className={member === "local" ? "font-medium" : "font-mono"}>
                  {memberLabel(member, state.local_nickname)}
                </span>
                {member === state.self_id && (
                  <span className="text-muted-foreground text-[11px]">(you)</span>
                )}
                <button
                  type="button"
                  disabled={actions.busy !== null}
                  aria-label={`Unlink ${member}`}
                  title={`Unlink ${member}`}
                  onClick={() => void actions.unlinkSibling(member)}
                  className="text-muted-foreground hover:text-destructive rounded p-0.5 transition-colors disabled:opacity-50"
                >
                  <Unlink className="size-3" aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Outgoing pending requests */}
      {state.outgoing.length > 0 && (
        <div className="space-y-2 border-t pt-3" data-slot="siblings-outgoing">
          <div className="text-xs font-medium">Pending confirmation on the other machine</div>
          <div className="flex flex-wrap items-center gap-2">
            {state.outgoing.map((req) => (
              <span
                key={`${req.from}->${req.to}`}
                className="bg-muted/40 inline-flex items-center gap-1.5 rounded-md border border-dashed px-2.5 py-1 text-xs"
              >
                <span className="font-mono">{memberLabel(req.to, state.local_nickname)}</span>
                <span className="text-muted-foreground">waiting…</span>
                <button
                  type="button"
                  disabled={actions.busy !== null}
                  aria-label={`Cancel request to ${req.to}`}
                  onClick={() => void actions.cancelSibling(req.to)}
                  className="text-muted-foreground hover:text-destructive rounded p-0.5 transition-colors disabled:opacity-50"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Request a new sibling link */}
      {availableCandidates.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t pt-3">
          <select
            aria-label="Choose a machine to link as sibling"
            data-slot="sibling-target-select"
            value={chosenTarget}
            onChange={(event) => setSelectedTarget(event.currentTarget.value)}
            className="bg-background border-input h-8 rounded-md border px-2.5 text-xs"
          >
            {availableCandidates.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.is_local
                  ? memberLabel("local", state.local_nickname)
                  : candidate.label !== candidate.id
                    ? `${candidate.id} (${candidate.label})`
                    : candidate.id}
              </option>
            ))}
          </select>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-slot="sibling-request-submit"
            disabled={!chosenTarget || actions.busy !== null}
            disabledReason={
              actions.busy !== null
                ? "Wait for the current fleet action to finish."
                : "Choose a machine to link first."
            }
            onClick={() => {
              if (chosenTarget) void actions.requestSibling(chosenTarget);
            }}
          >
            <Link2 className="size-3.5" aria-hidden="true" />
            Link as sibling
          </Button>
        </div>
      )}
    </Card>
  );
}
