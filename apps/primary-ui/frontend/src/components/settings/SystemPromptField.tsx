import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Columns2, Copy, Eye, Pencil, X } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { copyText } from "../../lib/copy-text";
import { useBackdropClose } from "../../lib/use-backdrop-close";
import { ChatMarkdown } from "../ChatMarkdown";
import { ConfirmDialog } from "./ConfirmDialog";

type EditorMode = "edit" | "split" | "preview";

function promptStats(text: string): { lines: number; words: number; chars: number } {
  const trimmed = text.trim();
  if (!trimmed) return { lines: 0, words: 0, chars: 0 };
  return {
    lines: text.split(/\r?\n/).length,
    words: trimmed.split(/\s+/).length,
    chars: text.length,
  };
}

function PromptModal({
  value,
  placeholder,
  source,
  onApply,
  onClose,
}: {
  value: string;
  placeholder?: string;
  source?: string;
  onApply: (next: string) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Null while there are no edits: the editor then shows what the form has, which is filled in again
  // when somebody else saves the agent. A copy would count as changed, and applying it undo theirs.
  const [edited, setEdited] = useState<string | null>(null);
  const draft = edited ?? value;
  const setDraft = (text: string) => setEdited(text === value ? null : text);
  const [mode, setMode] = useState<EditorMode>("edit");
  const [copied, setCopied] = useState(false);
  const [askingToDiscard, setAskingToDiscard] = useState(false);

  /** For the ways out that do not say what to do with the changes: asks, if there are any. */
  function leave() {
    if (draft === value) onClose();
    else setAskingToDiscard(true);
  }
  const backdrop = useBackdropClose(dialogRef, leave);

  useEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    textareaRef.current?.focus({ preventScroll: true });
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const stats = useMemo(() => promptStats(draft), [draft]);

  const handleCopy = async () => {
    await copyText(draft);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      onApply(draft);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      const target = event.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = `${draft.slice(0, start)}  ${draft.slice(end)}`;
      setDraft(next);
      requestAnimationFrame(() => {
        target.selectionStart = start + 2;
        target.selectionEnd = start + 2;
      });
    }
  };

  return (
    <>
      <dialog
        ref={dialogRef}
        data-slot="system-prompt-dialog"
        aria-label="System prompt editor"
        onCancel={(event) => {
          event.preventDefault();
          leave();
        }}
        {...backdrop}
        className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 flex h-[85dvh] w-[calc(100vw-2rem)] max-w-5xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border p-0 shadow-xl backdrop:bg-black/50"
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="text-base font-semibold">System prompt</h2>
            <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
              {stats.chars === 0
                ? "Empty"
                : `${stats.lines} ${stats.lines === 1 ? "line" : "lines"} · ${stats.words} ${stats.words === 1 ? "word" : "words"} · ${stats.chars.toLocaleString()} chars`}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <div
              role="radiogroup"
              aria-label="Editor view mode"
              className="bg-muted inline-flex items-center rounded-lg p-0.5 text-xs"
            >
              {(
                [
                  { value: "edit", label: "Edit", icon: Pencil },
                  { value: "split", label: "Split", icon: Columns2 },
                  { value: "preview", label: "Preview", icon: Eye },
                ] as const
              ).map((opt) => {
                const Icon = opt.icon;
                const active = mode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setMode(opt.value)}
                    className={cn(
                      "focus-visible:ring-ring/50 flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 transition-colors outline-none focus-visible:ring-2",
                      active
                        ? "bg-background text-foreground font-medium shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={leave}>
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </div>

        {/* Editor / Preview body */}
        <div
          className={cn(
            "min-h-0 flex-1 overflow-hidden",
            mode === "split"
              ? "grid grid-cols-1 divide-y md:grid-cols-2 md:divide-x md:divide-y-0"
              : "flex flex-col",
          )}
        >
          {(mode === "edit" || mode === "split") && (
            <textarea
              ref={textareaRef}
              name="system_prompt_modal"
              aria-label="System prompt"
              spellCheck={false}
              placeholder={placeholder || "You are…"}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              className="bg-background text-foreground placeholder:text-muted-foreground h-full min-h-0 w-full flex-1 resize-none border-0 p-5 font-mono text-[13px] leading-6 outline-none"
            />
          )}

          {(mode === "preview" || mode === "split") && (
            <div className="min-h-0 flex-1 overflow-y-auto p-5 text-sm">
              {draft.trim() ? (
                <ChatMarkdown source={source}>{draft}</ChatMarkdown>
              ) : (
                <p className="text-muted-foreground text-sm italic">Nothing to preview yet.</p>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t px-5 py-3">
          <div className="flex items-center gap-1.5">
            {draft.length > 0 && (
              <>
                <Button type="button" variant="ghost" size="sm" onClick={() => void handleCopy()}>
                  {copied ? (
                    <Check className="size-3.5 text-emerald-500" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3.5" aria-hidden="true" />
                  )}
                  {copied ? "Copied" : "Copy"}
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setDraft("")}>
                  Clear
                </Button>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            <span className="text-muted-foreground hidden text-xs sm:inline">⌘↵ to apply</span>
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button type="button" size="sm" onClick={() => onApply(draft)}>
              Apply
            </Button>
          </div>
        </div>
      </dialog>
      {/* Beside the dialog: React hands a dialog's cancel event to the dialogs around it as well. */}
      {askingToDiscard && (
        <ConfirmDialog
          title="Discard your changes to the prompt?"
          confirmLabel="Discard changes"
          busy={false}
          onConfirm={onClose}
          onClose={() => {
            setAskingToDiscard(false);
            // Chrome lets a page refuse one Escape, not two in a row: then it closes the dialog.
            if (!dialogRef.current?.open) dialogRef.current?.showModal();
          }}
        >
          They have not been applied and will be lost.
        </ConfirmDialog>
      )}
    </>
  );
}

/**
 * Inline preview card for an agent's system prompt that opens a full-height modal editor with
 * Edit / Split / Markdown Preview modes.
 */
export function SystemPromptField({
  value,
  placeholder,
  source,
  onChange,
}: {
  value: string;
  placeholder?: string;
  source?: string;
  onChange: (next: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const stats = useMemo(() => promptStats(value), [value]);

  return (
    <div data-slot="agent-system-prompt-field">
      <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border bg-background px-3.5 py-3">
        <div className="min-w-0 flex-1">
          {value.trim() ? (
            <>
              <pre className="text-foreground line-clamp-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
                {value.trim()}
              </pre>
              <p className="text-muted-foreground mt-2 text-xs tabular-nums">
                {stats.lines} {stats.lines === 1 ? "line" : "lines"} · {stats.words}{" "}
                {stats.words === 1 ? "word" : "words"} · {stats.chars.toLocaleString()} chars
              </p>
            </>
          ) : (
            <p className="text-muted-foreground py-0.5 text-xs">
              No system prompt set. Standing instructions prepended to every conversation.
            </p>
          )}
        </div>

        <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
          <Pencil className="size-3.5" aria-hidden="true" />
          {value.trim() ? "Edit prompt" : "Write prompt"}
        </Button>
      </div>

      {open && (
        <PromptModal
          value={value}
          placeholder={placeholder}
          source={source}
          onApply={(next) => {
            onChange(next);
            setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
