import { useEffect, useRef, useState, type RefObject } from "react";
import { Check, LoaderCircle, X } from "lucide-react";
import { useForm } from "react-hook-form";
import { Button } from "@design-system/ui";
import type { ConversationRef } from "../lib/app-chat";

export function ChatTitle({
  title,
  conversation,
  onRename,
  editing,
  onEditingChange,
  returnFocusRef,
}: {
  title: string;
  conversation: ConversationRef | null;
  onRename: (conversation: ConversationRef, title: string) => Promise<void>;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { register, handleSubmit, reset } = useForm<{ name: string }>({
    defaultValues: { name: title },
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      reset({ name: title });
      input.current?.focus();
      input.current?.select();
    }
    // Only seed and focus the input when entering rename mode.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const nameField = register("name");
  function startRename() {
    if (!conversation) return;
    setError("");
    onEditingChange(true);
  }
  function close() {
    onEditingChange(false);
    setError("");
    requestAnimationFrame(() => returnFocusRef?.current?.focus());
  }
  const submit = handleSubmit(async ({ name }) => {
    if (!conversation || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const result = onRename(conversation, name);
      close();
      await result;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not rename this chat. Try again.");
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  });
  return editing ? (
    <form
      data-slot="chat-rename"
      aria-label="Rename chat"
      onSubmit={submit}
      className="min-w-0"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !saving) {
          event.preventDefault();
          close();
        }
      }}
    >
      <div className="flex min-w-0 items-center gap-1">
        <input
          {...nameField}
          ref={(node) => {
            nameField.ref(node);
            input.current = node;
          }}
          aria-label="Chat name"
          disabled={saving}
          placeholder="Default chat title"
          className="border-input focus-visible:ring-ring min-w-0 flex-1 rounded-md border px-2 py-1 text-sm outline-none focus-visible:ring-2"
        />
        <Button
          type="submit"
          size="icon"
          variant="ghost"
          className="size-7 shrink-0"
          aria-label="Save chat name"
          disabled={saving}
          disabledReason="The chat name is being saved."
        >
          {saving ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
          ) : (
            <Check aria-hidden="true" className="size-3.5" />
          )}
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-7 shrink-0"
          aria-label="Cancel rename"
          disabled={saving}
          disabledReason="The chat name is being saved."
          onClick={close}
        >
          <X aria-hidden="true" className="size-3.5" />
        </Button>
      </div>
      <p className="text-muted-foreground mt-1 text-[11px]">
        Leave empty to restore the default title.
      </p>
      {error && (
        <p role="alert" className="text-destructive mt-1 text-xs">
          {error}
        </p>
      )}
    </form>
  ) : (
    <div className="flex min-w-0 items-center gap-1">
      <h1
        className="truncate text-sm font-medium"
        title={title}
        onDoubleClick={conversation ? startRename : undefined}
      >
        {title}
      </h1>
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </div>
  );
}
