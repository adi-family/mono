import { useMemo, useState } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { Check, Users, X } from "lucide-react";

import { Button } from "@design-system/ui";

import { aclMeKey } from "../lib/acl";
import { useChatList } from "../lib/app-chat-list";
import { sourceKey, sourceName } from "../lib/app-chat-sources";
import {
  loadSiblings,
  settingsRequest,
  siblingsKey,
  usersKey,
  type SiblingRequest,
  type SiblingsMe,
} from "../lib/users";

const POLL_MS = 8_000;

type PendingSiblingAlert = {
  key: string;
  source?: string;
  localNickname: string;
  request: SiblingRequest;
};

function memberLabel(id: string, localNickname: string): string {
  if (id === "local") {
    return localNickname ? `This machine (${localNickname})` : "This machine (local)";
  }
  return id;
}

export function SiblingRequestNotice() {
  const { sourceStates } = useChatList();
  const queryClient = useQueryClient();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  const sources = useMemo(() => {
    const out: (string | undefined)[] = [undefined];
    const seen = new Set<string>([""]);
    for (const state of sourceStates) {
      const k = sourceKey(state.source);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(state.source);
      }
    }
    return out;
  }, [sourceStates]);

  const results = useQueries({
    queries: sources.map((source) => ({
      queryKey: siblingsKey(source),
      queryFn: loadSiblings(source),
      refetchInterval: POLL_MS,
      refetchIntervalInBackground: false,
      staleTime: 5_000,
      retry: false,
    })),
  });

  const alerts = useMemo<PendingSiblingAlert[]>(() => {
    const out: PendingSiblingAlert[] = [];
    sources.forEach((source, index) => {
      const data = results[index]?.data;
      if (!data || data.incoming.length === 0) return;
      for (const req of data.incoming) {
        const key = `${sourceKey(source)}:${req.from}->${req.to}`;
        if (dismissed.has(key)) continue;
        out.push({
          key,
          source,
          localNickname: data.local_nickname,
          request: req,
        });
      }
    });
    return out;
  }, [sources, results, dismissed]);

  if (alerts.length === 0) return null;

  async function respond(alert: PendingSiblingAlert, action: "confirm" | "cancel") {
    if (busyKey !== null) return;
    setBusyKey(alert.key);
    setError(null);
    try {
      const path = action === "confirm" ? "/siblings/confirm" : "/siblings/cancel";
      const body =
        action === "confirm" ? { from: alert.request.from } : { other: alert.request.from };
      const updated = await settingsRequest<SiblingsMe>(alert.source, path, body);
      queryClient.setQueryData(siblingsKey(alert.source), updated);
      await queryClient.invalidateQueries({ queryKey: usersKey(alert.source) });
      await queryClient.invalidateQueries({ queryKey: aclMeKey(alert.source) });
      await queryClient.invalidateQueries({ queryKey: ["app-chat"] });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update sibling request.");
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="sibling-request-notice"
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex max-w-sm flex-col gap-2"
    >
      {alerts.map((alert) => {
        const isBusy = busyKey === alert.key;
        const fromLabel = memberLabel(alert.request.from, alert.localNickname);
        const hostLabel = alert.source ? sourceName(alert.source) : null;
        return (
          <div
            key={alert.key}
            data-slot="sibling-request-toast"
            className="bg-popover text-popover-foreground border-border pointer-events-auto rounded-lg border p-3.5 text-sm shadow-lg"
          >
            <div className="flex items-start gap-2.5">
              <Users className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-xs font-semibold">Sibling account confirmation</p>
                  <button
                    type="button"
                    aria-label="Hide sibling confirmation notice"
                    className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground -mt-0.5 -mr-1 flex size-5 shrink-0 items-center justify-center rounded-md"
                    onClick={() =>
                      setDismissed((prev) => {
                        const next = new Set(prev);
                        next.add(alert.key);
                        return next;
                      })
                    }
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
                <p className="text-muted-foreground text-xs leading-relaxed">
                  <span className="text-foreground font-mono font-medium">{fromLabel}</span> wants
                  to link as your sibling account
                  {hostLabel ? (
                    <>
                      {" "}
                      on <span className="text-foreground font-medium">{hostLabel}</span>
                    </>
                  ) : null}
                  . Chats, awaits, rooms, and unread state will sync across both machines.
                </p>
                {error && <p className="text-destructive text-xs">{error}</p>}
                <div className="flex items-center gap-2 pt-1.5">
                  <Button
                    type="button"
                    size="sm"
                    data-slot="sibling-toast-confirm"
                    disabled={busyKey !== null}
                    disabledReason="Confirming…"
                    onClick={() => void respond(alert, "confirm")}
                  >
                    <Check className="size-3.5" aria-hidden="true" />
                    {isBusy ? "Saving…" : "Confirm"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-slot="sibling-toast-decline"
                    disabled={busyKey !== null}
                    disabledReason="Working…"
                    onClick={() => void respond(alert, "cancel")}
                  >
                    Decline
                  </Button>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
