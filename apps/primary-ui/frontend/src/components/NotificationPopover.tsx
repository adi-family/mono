import { useEffect, useEffectEvent, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Check, X } from "lucide-react";

import { cn } from "../lib/utils";

const DEFAULT_AUTO_HIDE_MS = 5000;

export interface NotificationPopoverProps {
  /** Informational / success notification message. Auto-dismisses after `autoHideMs`. */
  notice?: string | null;
  /** Error notification message. Stays visible until dismissed. */
  error?: string | null;
  /** Optional `data-slot` applied to the notice toast element (preserves domain-specific slots). */
  noticeSlot?: string;
  /** Optional `data-slot` applied to the error toast element. */
  errorSlot?: string;
  /**
   * Optional callback invoked when the user or timer dismisses the notice. The owner has to clear
   * `notice` in it: as long as the same text is passed in, that text stays hidden.
   */
  onDismissNotice?: () => void;
  /** Optional callback invoked when the user dismisses the error. The same goes for `error`. */
  onDismissError?: () => void;
  /** Auto-hide delay for notices in ms (`0` disables auto-hide). Defaults to 5000ms. */
  autoHideMs?: number;
}

/**
 * Floating bottom-right notification popover (toast) rendered via portal so status
 * confirmations and errors never shift page layout like inline text blocks.
 */
export function NotificationPopover({
  notice,
  error,
  noticeSlot,
  errorSlot,
  onDismissNotice,
  onDismissError,
  autoHideMs = DEFAULT_AUTO_HIDE_MS,
}: NotificationPopoverProps) {
  const [dismissedNotice, setDismissedNotice] = useState<string | null>(null);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);

  // Clear local dismissal whenever the underlying message changes or clears.
  useEffect(() => {
    if (!notice || notice !== dismissedNotice) {
      setDismissedNotice(null);
    }
  }, [notice, dismissedNotice]);

  useEffect(() => {
    if (!error || error !== dismissedError) {
      setDismissedError(null);
    }
  }, [error, dismissedError]);

  const visibleNotice = notice && notice !== dismissedNotice ? notice : null;
  const visibleError = error && error !== dismissedError ? error : null;

  // An owner may pass a new callback every time it is drawn, which must not start the delay again.
  const hideNotice = useEffectEvent(dismissNotice);

  useEffect(() => {
    if (!visibleNotice || autoHideMs <= 0 || paused) return;
    const timer = window.setTimeout(hideNotice, autoHideMs);
    return () => window.clearTimeout(timer);
    // `visibleError` starts the delay again, because some owners forget both messages at once: an
    // error that has only just come would go with the notice before anybody could read it.
  }, [visibleNotice, visibleError, autoHideMs, paused]);

  if (!visibleNotice && !visibleError) return null;

  function dismissNotice() {
    if (visibleNotice) setDismissedNotice(visibleNotice);
    onDismissNotice?.();
  }

  function dismissError() {
    if (visibleError) setDismissedError(visibleError);
    onDismissError?.();
  }

  const content = (
    <div
      data-slot="notification-popover"
      className="pointer-events-none fixed inset-x-4 bottom-4 z-50 flex flex-col items-end gap-2 sm:left-auto sm:right-5 sm:bottom-5 sm:w-full sm:max-w-sm"
    >
      {visibleError && (
        <div
          role="alert"
          data-slot={errorSlot ?? "notification-error"}
          className={cn(
            "adi-toast-enter bg-popover/95 text-popover-foreground border-destructive/40 pointer-events-auto flex w-full items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm shadow-lg backdrop-blur-md",
          )}
        >
          <span
            aria-hidden="true"
            className="bg-destructive/12 text-destructive mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full"
          >
            <AlertCircle className="size-3.5" strokeWidth={2.2} />
          </span>
          <p className="text-foreground min-w-0 flex-1 leading-snug break-words">{visibleError}</p>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={dismissError}
            className="text-muted-foreground hover:bg-foreground/8 hover:text-foreground focus-visible:ring-ring -mr-1 flex size-6 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {visibleNotice && (
        <div
          role="status"
          aria-live="polite"
          data-slot={noticeSlot ?? "notification-notice"}
          onMouseEnter={() => setPaused(true)}
          onMouseLeave={() => setPaused(false)}
          onFocus={() => setPaused(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setPaused(false);
          }}
          className={cn(
            "adi-toast-enter bg-popover/95 text-popover-foreground border-border pointer-events-auto flex w-full items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm shadow-lg backdrop-blur-md",
          )}
        >
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
          >
            <Check className="size-3.5" strokeWidth={2.4} />
          </span>
          <p className="text-foreground min-w-0 flex-1 leading-snug break-words">{visibleNotice}</p>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={dismissNotice}
            className="text-muted-foreground hover:bg-foreground/8 hover:text-foreground focus-visible:ring-ring -mr-1 flex size-6 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}
