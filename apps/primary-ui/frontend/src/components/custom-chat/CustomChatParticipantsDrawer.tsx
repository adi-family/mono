import { useEffect, useRef, type RefObject } from "react";
import { Bot, Check, Loader2 } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { UserAvatar } from "../UserAvatar";
import { errorText } from "../../lib/app-chat-errors";
import {
  participantKey,
  type CustomChatParticipant,
  type CustomChatRoom,
} from "../../lib/custom-chats";
import { scheduleFocusFrame } from "../../lib/focus";
import type { CandidateParticipantItem } from "./useCustomChatParticipants";

export function CustomChatParticipantsDrawer({
  room,
  source,
  participantSearch,
  onParticipantSearchChange,
  candidateParticipants,
  currentParticipantKeys,
  savingMeta,
  fleetUsersStatus,
  membersButtonRef,
  onToggleParticipant,
  onClose,
}: {
  room: CustomChatRoom;
  source?: string;
  participantSearch: string;
  onParticipantSearchChange: (next: string) => void;
  candidateParticipants: readonly CandidateParticipantItem[];
  currentParticipantKeys: ReadonlySet<string>;
  savingMeta: boolean;
  fleetUsersStatus: {
    isPending: boolean;
    allError: boolean;
    firstError: unknown;
    refetchAll: () => void;
  };
  membersButtonRef: RefObject<HTMLButtonElement | null>;
  onToggleParticipant: (participant: CustomChatParticipant) => void;
  onClose: () => void;
}) {
  const memberSearchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const cancelFrame = scheduleFocusFrame(() => {
      memberSearchInputRef.current?.focus({ preventScroll: true });
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        membersButtonRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelFrame();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose, membersButtonRef]);

  const userCandidates = candidateParticipants.filter((item) => item.participant.kind === "user");
  const agentCandidates = candidateParticipants.filter((item) => item.participant.kind === "agent");

  const renderCandidate = ({
    participant: candidate,
    unavailable,
    avatar,
    avatarSource,
    online,
  }: CandidateParticipantItem) => {
    const key = participantKey(candidate);
    const included = currentParticipantKeys.has(key);
    const isLastRemaining = included && room.participants.length <= 1;
    return (
      <button
        key={key}
        type="button"
        disabled={savingMeta || isLastRemaining}
        className={cn(
          "flex items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs transition-colors disabled:opacity-50",
          included
            ? "border-primary/40 bg-primary/10 text-foreground"
            : "border-border/60 bg-background/60 text-muted-foreground hover:text-foreground",
        )}
        onClick={() => onToggleParticipant(candidate)}
      >
        <span
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded border",
            included
              ? "border-primary bg-primary text-primary-foreground"
              : "border-muted-foreground/40",
          )}
        >
          {included && <Check aria-hidden="true" className="size-3" />}
        </span>
        {candidate.kind === "agent" ? (
          <Bot aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
        ) : (
          <UserAvatar
            id={candidate.id}
            label={candidate.label}
            avatar={avatar}
            source={avatarSource ?? source}
            size="2xs"
            online={online}
            className="size-4 text-[9px]"
          />
        )}
        <span className="min-w-0 flex-1 truncate font-medium">
          {candidate.label}
          {candidate.source && (
            <span className="text-muted-foreground ml-1 text-[10px] font-normal">
              · {candidate.source}
            </span>
          )}
          {unavailable && (
            <span className="text-muted-foreground ml-1 text-[10px] font-normal">(offline)</span>
          )}
        </span>
      </button>
    );
  };

  return (
    <div className="border-border bg-muted/30 mt-2.5 rounded-lg border p-2.5">
      <div className="mb-2 flex items-center gap-2">
        <input
          ref={memberSearchInputRef}
          type="search"
          value={participantSearch}
          onChange={(event) => onParticipantSearchChange(event.target.value)}
          placeholder="Add or remove agents & users…"
          className="border-input bg-background placeholder:text-muted-foreground focus-visible:ring-ring h-7 min-w-0 flex-1 rounded-md border px-2 text-xs outline-none focus-visible:ring-2"
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          onClick={() => {
            onClose();
            membersButtonRef.current?.focus({ preventScroll: true });
          }}
        >
          Done
        </Button>
      </div>
      {fleetUsersStatus.isPending && (
        <p className="text-muted-foreground mb-1.5 flex items-center gap-1.5 text-[11px]">
          <Loader2 aria-hidden="true" className="size-3 animate-spin" />
          Loading paired users…
        </p>
      )}
      {fleetUsersStatus.allError && (
        <div
          role="alert"
          className="border-destructive/30 bg-destructive/5 text-destructive mb-1.5 flex items-center justify-between gap-2 rounded border px-2 py-1 text-[11px]"
        >
          <span className="min-w-0 flex-1">
            Could not load paired users: {errorText(fleetUsersStatus.firstError)}
          </span>
          <button
            type="button"
            className="shrink-0 font-medium underline underline-offset-2"
            onClick={fleetUsersStatus.refetchAll}
          >
            Retry
          </button>
        </div>
      )}
      {userCandidates.length === 0 && agentCandidates.length === 0 ? (
        <p className="text-muted-foreground py-3 text-center text-xs">
          {participantSearch.trim()
            ? "No agents or users match your search."
            : "No agents or users available."}
        </p>
      ) : (
        <div className="max-h-60 space-y-2.5 overflow-y-auto pr-0.5">
          {userCandidates.length > 0 && (
            <div>
              <p className="text-muted-foreground mb-1 px-0.5 text-[10px] font-semibold tracking-wider uppercase">
                Users ({userCandidates.length})
              </p>
              <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                {userCandidates.map(renderCandidate)}
              </div>
            </div>
          )}
          {agentCandidates.length > 0 && (
            <div>
              <p className="text-muted-foreground mb-1 px-0.5 text-[10px] font-semibold tracking-wider uppercase">
                Agents ({agentCandidates.length})
              </p>
              <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                {agentCandidates.map(renderCandidate)}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
