import { useRef, type ChangeEvent } from "react";
import { Globe, Upload } from "lucide-react";

import { Button } from "@design-system/ui";

import {
  autoShortcutIconUrls,
  defaultShortcutName,
  normalizeShortcutUrl,
  prepareShortcutIconFile,
  validateBackgroundImage,
  type CustomShortcutIconMode,
} from "../../lib/home-layout";
import type { ShortcutInput } from "./types";

export interface ShortcutFormProps {
  mode: "create-shortcut" | "edit-shortcut";
  shortcutUrl: string;
  onShortcutUrlChange: (value: string) => void;
  shortcutName: string;
  onShortcutNameChange: (value: string) => void;
  shortcutIconMode: CustomShortcutIconMode;
  onShortcutIconModeChange: (mode: CustomShortcutIconMode) => void;
  shortcutCustomIcon: string;
  onShortcutCustomIconChange: (value: string) => void;
  previewFailed: boolean;
  onPreviewFailedChange: (failed: boolean) => void;
  error: string;
  onErrorChange: (value: string) => void;
  busy: boolean;
  onBusyChange: (value: boolean) => void;
  onSubmitShortcut: (input: ShortcutInput) => { ok: boolean; error?: string };
  onClose: () => void;
}

export function ShortcutForm({
  mode,
  shortcutUrl,
  onShortcutUrlChange,
  shortcutName,
  onShortcutNameChange,
  shortcutIconMode,
  onShortcutIconModeChange,
  shortcutCustomIcon,
  onShortcutCustomIconChange,
  previewFailed,
  onPreviewFailedChange,
  error,
  onErrorChange,
  busy,
  onBusyChange,
  onSubmitShortcut,
  onClose,
}: ShortcutFormProps) {
  const iconFileInputRef = useRef<HTMLInputElement>(null);

  const normalizedDraftUrl = normalizeShortcutUrl(shortcutUrl);
  const autoDraftIcons = normalizedDraftUrl ? autoShortcutIconUrls(normalizedDraftUrl) : null;
  const shortcutPreviewUrl =
    shortcutIconMode === "custom"
      ? validateBackgroundImage(shortcutCustomIcon)
      : (autoDraftIcons?.primary ?? null);
  const shortcutPlaceholderName = normalizedDraftUrl
    ? defaultShortcutName(normalizedDraftUrl)
    : "My link";

  async function handleIconFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      onErrorChange("Please select an image file.");
      return;
    }
    onBusyChange(true);
    onErrorChange("");
    try {
      const dataUrl = await prepareShortcutIconFile(file);
      onShortcutIconModeChange("custom");
      onShortcutCustomIconChange(dataUrl);
      onPreviewFailedChange(false);
    } catch {
      onErrorChange("Could not read this image file.");
    } finally {
      onBusyChange(false);
    }
  }

  return (
    <form
      className="space-y-2.5 p-2"
      onSubmit={(event) => {
        event.preventDefault();
        const result = onSubmitShortcut({
          url: shortcutUrl,
          name: shortcutName,
          iconMode: shortcutIconMode,
          customIconUrl: shortcutIconMode === "custom" ? shortcutCustomIcon : null,
        });
        if (result.ok) {
          onClose();
        } else {
          onErrorChange(result.error ?? "Could not save custom icon.");
        }
      }}
    >
      <div className="flex items-center gap-2.5">
        <span className="icon-glass icon-glass-sm bg-muted border-border/60 flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-xl border">
          {shortcutPreviewUrl && !previewFailed ? (
            <img
              src={shortcutPreviewUrl}
              alt=""
              className="size-full object-contain"
              referrerPolicy="no-referrer"
              onError={() => onPreviewFailedChange(true)}
            />
          ) : (
            <Globe className="text-muted-foreground size-5" aria-hidden="true" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium">
            {mode === "create-shortcut" ? "Add custom icon" : "Edit custom icon"}
          </div>
          <p className="text-muted-foreground truncate text-[11px]">
            {shortcutIconMode === "auto" ? "Auto icon from URL" : "Custom icon image"}
          </p>
        </div>
      </div>

      <div className="space-y-1">
        <label className="block text-[11px] font-medium" htmlFor="freeform-shortcut-url">
          URL
        </label>
        <input
          id="freeform-shortcut-url"
          data-slot="freeform-shortcut-url-input"
          type="text"
          value={shortcutUrl}
          onChange={(event) => {
            onShortcutUrlChange(event.target.value);
            onPreviewFailedChange(false);
            if (error) onErrorChange("");
          }}
          placeholder="https://github.com"
          className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-xs outline-none focus-visible:ring-2"
        />
      </div>

      <div className="space-y-1">
        <label className="block text-[11px] font-medium" htmlFor="freeform-shortcut-name">
          Name <span className="text-muted-foreground font-normal">(optional)</span>
        </label>
        <input
          id="freeform-shortcut-name"
          data-slot="freeform-shortcut-name-input"
          type="text"
          value={shortcutName}
          onChange={(event) => onShortcutNameChange(event.target.value)}
          placeholder={shortcutPlaceholderName}
          className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-xs outline-none focus-visible:ring-2"
        />
      </div>

      <div className="space-y-1.5">
        <span className="block text-[11px] font-medium">Icon</span>
        <div className="bg-muted inline-flex w-full rounded-md p-0.5 text-[11px]">
          <button
            type="button"
            data-slot="freeform-shortcut-icon-auto"
            aria-pressed={shortcutIconMode === "auto"}
            onClick={() => {
              onShortcutIconModeChange("auto");
              onPreviewFailedChange(false);
              if (error) onErrorChange("");
            }}
            className={`flex-1 rounded py-1 font-medium transition-colors ${
              shortcutIconMode === "auto"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Auto
          </button>
          <button
            type="button"
            data-slot="freeform-shortcut-icon-custom"
            aria-pressed={shortcutIconMode === "custom"}
            onClick={() => {
              onShortcutIconModeChange("custom");
              onPreviewFailedChange(false);
              if (error) onErrorChange("");
            }}
            className={`flex-1 rounded py-1 font-medium transition-colors ${
              shortcutIconMode === "custom"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Custom
          </button>
        </div>

        {shortcutIconMode === "custom" && (
          <div className="space-y-1.5 pt-0.5">
            <input
              ref={iconFileInputRef}
              type="file"
              accept="image/*"
              data-slot="freeform-shortcut-icon-file"
              className="hidden"
              onChange={handleIconFileChange}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              disabledReason="Loading image…"
              data-slot="freeform-shortcut-icon-upload"
              className="h-7 w-full gap-1.5 text-xs"
              onClick={() => iconFileInputRef.current?.click()}
            >
              <Upload aria-hidden="true" className="size-3" />
              {busy ? "Loading…" : "Upload icon…"}
            </Button>
            <input
              type="text"
              aria-label="Custom icon URL"
              data-slot="freeform-shortcut-icon-url-input"
              value={shortcutCustomIcon.startsWith("data:") ? "" : shortcutCustomIcon}
              onChange={(event) => {
                onShortcutCustomIconChange(event.target.value);
                onPreviewFailedChange(false);
                if (error) onErrorChange("");
              }}
              placeholder={
                shortcutCustomIcon.startsWith("data:")
                  ? "Uploaded image selected (or paste URL)"
                  : "https://example.com/icon.png"
              }
              className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-xs outline-none focus-visible:ring-2"
            />
          </div>
        )}
      </div>

      {error && (
        <p role="alert" className="text-destructive text-[11px]">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-1">
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={busy}
          disabledReason="Loading image…"
          data-slot="freeform-shortcut-save"
        >
          {mode === "create-shortcut" ? "Add" : "Save"}
        </Button>
      </div>
    </form>
  );
}
