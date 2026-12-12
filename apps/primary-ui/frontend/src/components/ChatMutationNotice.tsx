import { useEffect, useState } from "react";
import { EyeOff, Undo2, X } from "lucide-react";

import { Button } from "@design-system/ui";

import { useChatList } from "../lib/app-chat-list";

const HIDE_NOTICE_TIMEOUT_MS = 8000;

export function ChatMutationNotice() {
  const {
    mutationError,
    dismissMutationError,
    hiddenUndo,
    hiddenUndoCount,
    undoingHide,
    undoHideChat,
    dismissHiddenUndo,
  } = useChatList();
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (!hiddenUndo) {
      setPaused(false);
      return;
    }
    if (paused || undoingHide) return;
    const timer = window.setTimeout(() => {
      dismissHiddenUndo();
    }, HIDE_NOTICE_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [hiddenUndo, paused, undoingHide, dismissHiddenUndo]);

  if (!mutationError && !hiddenUndo) return null;

  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-4 z-50 flex flex-col items-center gap-2">
      {hiddenUndo && (
        <div
          role="status"
          aria-live="polite"
          data-slot="chat-hide-notice"
          className="bg-popover text-popover-foreground border-border pointer-events-auto flex w-full max-w-md items-center gap-2.5 rounded-lg border px-3 py-2 text-sm shadow-lg"
          onMouseEnter={() => setPaused(true)}
          onMouseLeave={() => setPaused(false)}
          onFocus={() => setPaused(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setPaused(false);
          }}
        >
          <EyeOff aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
          <p className="min-w-0 flex-1 truncate text-xs">
            Hidden <span className="font-medium">“{hiddenUndo.title}”</span>
            {hiddenUndoCount > 1 && (
              <span className="text-muted-foreground ml-1">({hiddenUndoCount})</span>
            )}
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-slot="chat-hide-undo"
            disabled={undoingHide}
            disabledReason="Restoring chat…"
            className="h-7 shrink-0 gap-1 px-2.5 text-xs"
            onClick={() => void undoHideChat()}
          >
            <Undo2 aria-hidden="true" className="size-3.5" />
            Undo
          </Button>
          <button
            type="button"
            data-slot="chat-hide-dismiss"
            aria-label="Dismiss hide notification"
            className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:ring-ring flex size-6 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2"
            onClick={dismissHiddenUndo}
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      )}
      {mutationError && (
        <div
          role="alert"
          data-slot="chat-mutation-error"
          className="bg-popover text-popover-foreground border-border pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-md border p-3 text-sm shadow-md"
        >
          <p className="min-w-0 flex-1">{mutationError}</p>
          <button
            type="button"
            aria-label="Dismiss chat error"
            className="shrink-0 underline"
            onClick={dismissMutationError}
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
