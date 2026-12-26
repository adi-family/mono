import { useEffect, useRef, useState } from "react";
import { Camera, Check, LoaderCircle, RotateCcw, Upload, X } from "lucide-react";
import { Button, cn } from "@design-system/ui";
import { useQueryClient } from "@tanstack/react-query";
import { AgentAvatar } from "./AgentAvatar";
import {
  PREDEFINED_AGENT_AVATARS,
  predefinedAvatarLabel,
  setAgentAvatar,
  uploadAgentAvatar,
} from "../lib/agent-avatars";
import { agentsKey } from "../lib/agents";
import { chatQueryKeys } from "../lib/app-chat-queries";
import { useFocusTrap } from "../lib/focus";

export function AgentAvatarPicker({
  value,
  source,
  disabled,
  onChange,
  compact = false,
}: {
  value: string;
  source?: string;
  disabled?: boolean;
  onChange: (next: string) => void;
  compact?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");

  const currentLabel = value
    ? (predefinedAvatarLabel(value) ?? (value.startsWith("upload:") ? "Custom image" : "Custom"))
    : "Default icon";

  async function handleFile(file: File | undefined) {
    if (!file) return;
    setError("");
    setUploading(true);
    try {
      const uploaded = await uploadAgentAvatar(file, source);
      onChange(uploaded.avatar);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not upload image.");
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <div data-slot="agent-avatar-picker" className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <AgentAvatar avatar={value || null} source={source} size={compact ? "lg" : "xl"} />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="text-sm font-medium">{currentLabel}</div>
          <p className="text-muted-foreground text-xs">
            Stored on the server and synced to everyone who views this agent.
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <input
              ref={inputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="sr-only"
              onChange={(e) => {
                void handleFile(e.target.files?.[0]);
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={Boolean(disabled || uploading)}
              disabledReason={uploading ? "Uploading avatar image…" : "Saving changes…"}
              onClick={() => inputRef.current?.click()}
            >
              {uploading ? (
                <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              ) : (
                <Upload className="size-3.5" aria-hidden="true" />
              )}
              {uploading ? "Uploading…" : "Upload image"}
            </Button>
            {value && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={Boolean(disabled || uploading)}
                disabledReason={uploading ? "Uploading avatar image…" : "Saving changes…"}
                onClick={() => {
                  setError("");
                  onChange("");
                }}
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
                Reset
              </Button>
            )}
          </div>
        </div>
      </div>

      <div
        role="radiogroup"
        aria-label="Predefined agent avatars"
        className={cn(
          "grid gap-2",
          compact ? "grid-cols-5 sm:grid-cols-7" : "grid-cols-5 sm:grid-cols-7 md:grid-cols-9",
        )}
      >
        {PREDEFINED_AGENT_AVATARS.map((preset) => {
          const selected = value === preset.value;
          return (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={preset.label}
              title={preset.label}
              disabled={disabled || uploading}
              data-slot="agent-avatar-preset"
              data-preset={preset.id}
              onClick={() => {
                setError("");
                onChange(preset.value);
              }}
              className={cn(
                "focus-visible:ring-ring relative aspect-square overflow-hidden rounded-full border bg-white p-0.5 transition-all outline-none focus-visible:ring-2",
                selected
                  ? "border-primary ring-primary/40 ring-2"
                  : "border-border/70 hover:border-foreground/40 hover:scale-[1.03]",
              )}
            >
              <img
                src={preset.src}
                alt={preset.label}
                loading="lazy"
                decoding="async"
                className="size-full rounded-full object-cover"
              />
              {selected && (
                <span
                  aria-hidden="true"
                  className="bg-primary text-primary-foreground absolute right-0 bottom-0 flex size-4 items-center justify-center rounded-full shadow-xs"
                >
                  <Check className="size-2.5 stroke-[3]" />
                </span>
              )}
            </button>
          );
        })}
      </div>

      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </div>
  );
}

export function AgentAvatarButton({
  value,
  source,
  disabled,
  size = "xl",
  onChange,
}: {
  value: string;
  source?: string;
  disabled?: boolean;
  size?: "md" | "lg" | "xl";
  onChange: (next: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);

  const currentLabel = value
    ? (predefinedAvatarLabel(value) ?? (value.startsWith("upload:") ? "Custom image" : "Custom"))
    : "Default icon";

  return (
    <>
      <button
        type="button"
        data-slot="agent-avatar-trigger"
        aria-label={`Change avatar (${currentLabel})`}
        title={`Change avatar (${currentLabel})`}
        disabled={disabled}
        onClick={() => setOpen(true)}
        className="group focus-visible:ring-ring relative inline-flex shrink-0 cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <AgentAvatar
          avatar={value || null}
          source={source}
          size={size}
          className="transition-all group-hover:brightness-90 group-hover:ring-2 group-hover:ring-primary/40"
        />
        <span
          aria-hidden="true"
          className="bg-background text-foreground border-border group-hover:border-primary/60 group-hover:text-primary absolute right-0 bottom-0 flex size-7 items-center justify-center rounded-full border shadow-sm transition-colors"
        >
          <Camera className="size-3.5" />
        </span>
      </button>

      {open && (
        <dialog
          ref={dialogRef}
          data-slot="agent-avatar-picker-dialog"
          aria-label="Choose agent avatar"
          onCancel={(event) => {
            event.preventDefault();
            setOpen(false);
          }}
          onClick={(event) => {
            if (event.target === dialogRef.current) setOpen(false);
          }}
          className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 flex max-h-[85dvh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border p-0 shadow-xl backdrop:bg-black/50"
        >
          <div className="flex items-center justify-between gap-3 border-b px-5 py-4">
            <div className="min-w-0">
              <h2 className="text-base font-semibold">Choose avatar</h2>
              <p className="text-muted-foreground mt-0.5 text-xs">
                Pick a preset picture, upload a custom image, or reset to the default icon.
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close"
              onClick={() => setOpen(false)}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <AgentAvatarPicker
              value={value}
              source={source}
              disabled={disabled}
              compact
              onChange={onChange}
            />
          </div>

          <div className="flex items-center justify-end border-t px-5 py-3">
            <Button
              type="button"
              size="sm"
              data-slot="agent-avatar-picker-done"
              onClick={() => setOpen(false)}
            >
              Done
            </Button>
          </div>
        </dialog>
      )}
    </>
  );
}

export function AgentAvatarDialog({
  agentName,
  displayName,
  initialAvatar,
  source,
  onClose,
}: {
  agentName: string;
  displayName: string;
  initialAvatar?: string | null;
  source?: string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const dialogPanelRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState(initialAvatar ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useFocusTrap(dialogPanelRef, true);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function save(nextValue: string) {
    setDraft(nextValue);
    setError("");
    setSaving(true);
    try {
      await setAgentAvatar(agentName, nextValue || null, source);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: chatQueryKeys.agents(source) }),
        queryClient.invalidateQueries({ queryKey: agentsKey(source) }),
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save avatar.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Avatar for ${displayName}`}
      data-slot="agent-avatar-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        ref={dialogPanelRef}
        className="bg-popover text-popover-foreground border-border w-full max-w-md rounded-xl border p-4 shadow-lg"
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold">Avatar for {displayName}</h2>
          </div>
          <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={onClose}>
            <X className="size-4" />
          </Button>
        </div>

        <AgentAvatarPicker
          value={draft}
          source={source}
          disabled={saving}
          compact
          onChange={(next) => {
            void save(next);
          }}
        />

        {error && (
          <p role="alert" className="text-destructive mt-2 text-xs">
            {error}
          </p>
        )}

        <div className="mt-4 flex items-center justify-end gap-2">
          {saving && (
            <span className="text-muted-foreground mr-auto flex items-center gap-1.5 text-xs">
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              Saving…
            </span>
          )}
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Done
          </Button>
        </div>
      </div>
    </div>
  );
}
