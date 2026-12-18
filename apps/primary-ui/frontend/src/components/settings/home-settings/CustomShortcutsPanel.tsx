import { useRef, useState, type ChangeEvent } from "react";
import { Globe, Plus, Upload } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import {
  autoShortcutIconUrls,
  defaultShortcutName,
  normalizeShortcutUrl,
  prepareShortcutIconFile,
  validateBackgroundImage,
  type CustomShortcutIconMode,
} from "../../../lib/home-layout";

export interface CustomShortcutsPanelProps {
  shortcutCount: number;
  editingShortcutId: string | null;
  shortcutUrl: string;
  shortcutName: string;
  shortcutIconMode: CustomShortcutIconMode;
  shortcutCustomIcon: string;
  shortcutPreviewFailed: boolean;
  shortcutError: string;
  onShortcutUrlChange: (next: string) => void;
  onShortcutNameChange: (next: string) => void;
  onShortcutIconModeChange: (next: CustomShortcutIconMode) => void;
  onShortcutCustomIconChange: (next: string) => void;
  onShortcutPreviewFailedChange: (next: boolean) => void;
  onShortcutErrorChange: (next: string) => void;
  onSaveShortcut: () => void;
  onResetShortcutForm: () => void;
}

export function CustomShortcutsPanel({
  shortcutCount,
  editingShortcutId,
  shortcutUrl,
  shortcutName,
  shortcutIconMode,
  shortcutCustomIcon,
  shortcutPreviewFailed,
  shortcutError,
  onShortcutUrlChange,
  onShortcutNameChange,
  onShortcutIconModeChange,
  onShortcutCustomIconChange,
  onShortcutPreviewFailedChange,
  onShortcutErrorChange,
  onSaveShortcut,
  onResetShortcutForm,
}: CustomShortcutsPanelProps) {
  const [shortcutBusy, setShortcutBusy] = useState(false);
  const iconFileInputRef = useRef<HTMLInputElement>(null);

  const normalizedDraftUrl = normalizeShortcutUrl(shortcutUrl);
  const autoDraftIcons = normalizedDraftUrl ? autoShortcutIconUrls(normalizedDraftUrl) : null;
  const shortcutPreviewUrl =
    shortcutIconMode === "custom"
      ? validateBackgroundImage(shortcutCustomIcon)
      : (autoDraftIcons?.primary ?? null);
  const shortcutPlaceholderName = normalizedDraftUrl
    ? defaultShortcutName(normalizedDraftUrl)
    : "GitHub";

  async function handleShortcutIconUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      onShortcutErrorChange("Please choose an image file.");
      return;
    }
    setShortcutBusy(true);
    onShortcutErrorChange("");
    try {
      const dataUrl = await prepareShortcutIconFile(file);
      onShortcutIconModeChange("custom");
      onShortcutCustomIconChange(dataUrl);
      onShortcutPreviewFailedChange(false);
    } catch {
      onShortcutErrorChange("Could not read this image file.");
    } finally {
      setShortcutBusy(false);
    }
  }

  return (
    <div data-slot="home-settings-shortcuts" className="overflow-hidden rounded-xl border">
      <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
        <div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <h4 className="text-sm font-medium">Custom URL icons</h4>
            {shortcutCount > 0 && (
              <span className="text-muted-foreground text-xs tabular-nums">
                {shortcutCount} {shortcutCount === 1 ? "icon" : "icons"}
              </span>
            )}
          </div>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Add any URL to your desktop with automatic favicon loading or a custom icon image.
          </p>
        </div>
        {editingShortcutId && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 text-xs"
            onClick={onResetShortcutForm}
          >
            Cancel edit
          </Button>
        )}
      </div>

      <form
        className="space-y-4 p-4"
        onSubmit={(event) => {
          event.preventDefault();
          onSaveShortcut();
        }}
      >
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
          <div className="icon-glass bg-muted/60 border-border/80 flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-2xl border">
            {shortcutPreviewUrl && !shortcutPreviewFailed ? (
              <img
                src={shortcutPreviewUrl}
                alt=""
                data-slot="home-settings-shortcut-preview"
                className="size-full object-contain"
                referrerPolicy="no-referrer"
                onError={() => onShortcutPreviewFailedChange(true)}
              />
            ) : (
              <Globe className="text-muted-foreground size-7" aria-hidden="true" />
            )}
          </div>

          <div className="min-w-0 flex-1 space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="block text-xs font-medium" htmlFor="home-settings-shortcut-url">
                  URL
                </label>
                <input
                  id="home-settings-shortcut-url"
                  data-slot="home-settings-shortcut-url"
                  type="text"
                  value={shortcutUrl}
                  onChange={(event) => {
                    onShortcutUrlChange(event.target.value);
                    onShortcutPreviewFailedChange(false);
                    if (shortcutError) onShortcutErrorChange("");
                  }}
                  placeholder="https://github.com"
                  className="border-input bg-background focus-visible:ring-ring h-9 w-full rounded-md border px-2.5 text-sm outline-none focus-visible:ring-2"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium" htmlFor="home-settings-shortcut-name">
                  Name <span className="text-muted-foreground font-normal">(optional)</span>
                </label>
                <input
                  id="home-settings-shortcut-name"
                  data-slot="home-settings-shortcut-name"
                  type="text"
                  value={shortcutName}
                  onChange={(event) => onShortcutNameChange(event.target.value)}
                  placeholder={shortcutPlaceholderName}
                  className="border-input bg-background focus-visible:ring-ring h-9 w-full rounded-md border px-2.5 text-sm outline-none focus-visible:ring-2"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <div
                role="group"
                aria-label="Icon source"
                className="bg-muted inline-flex items-center rounded-lg p-0.5 text-xs"
              >
                <button
                  type="button"
                  data-slot="home-settings-shortcut-mode-auto"
                  aria-pressed={shortcutIconMode === "auto"}
                  onClick={() => {
                    onShortcutIconModeChange("auto");
                    onShortcutPreviewFailedChange(false);
                    if (shortcutError) onShortcutErrorChange("");
                  }}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-medium transition-colors",
                    shortcutIconMode === "auto"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Auto icon
                </button>
                <button
                  type="button"
                  data-slot="home-settings-shortcut-mode-custom"
                  aria-pressed={shortcutIconMode === "custom"}
                  onClick={() => {
                    onShortcutIconModeChange("custom");
                    onShortcutPreviewFailedChange(false);
                    if (shortcutError) onShortcutErrorChange("");
                  }}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-medium transition-colors",
                    shortcutIconMode === "custom"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Custom icon
                </button>
              </div>

              {shortcutIconMode === "custom" && (
                <>
                  <input
                    ref={iconFileInputRef}
                    type="file"
                    accept="image/*"
                    data-slot="home-settings-shortcut-file"
                    className="hidden"
                    onChange={handleShortcutIconUpload}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={shortcutBusy}
                    disabledReason="Loading image…"
                    data-slot="home-settings-shortcut-upload"
                    className="h-8 gap-1.5 text-xs"
                    onClick={() => iconFileInputRef.current?.click()}
                  >
                    <Upload className="size-3.5" aria-hidden="true" />
                    {shortcutBusy ? "Loading…" : "Upload icon…"}
                  </Button>
                </>
              )}
            </div>

            {shortcutIconMode === "custom" && (
              <input
                type="text"
                aria-label="Custom icon image URL"
                data-slot="home-settings-shortcut-icon-url"
                value={shortcutCustomIcon.startsWith("data:") ? "" : shortcutCustomIcon}
                onChange={(event) => {
                  onShortcutCustomIconChange(event.target.value);
                  onShortcutPreviewFailedChange(false);
                  if (shortcutError) onShortcutErrorChange("");
                }}
                placeholder={
                  shortcutCustomIcon.startsWith("data:")
                    ? "Uploaded image selected (or paste a different image URL)"
                    : "https://example.com/icon.png"
                }
                className="border-input bg-background focus-visible:ring-ring h-9 w-full rounded-md border px-2.5 text-sm outline-none focus-visible:ring-2"
              />
            )}

            {shortcutError && (
              <p role="alert" className="text-destructive text-xs">
                {shortcutError}
              </p>
            )}

            <div className="flex items-center gap-2">
              <Button
                type="submit"
                size="sm"
                disabled={shortcutBusy}
                disabledReason="Loading image…"
                data-slot="home-settings-shortcut-submit"
                className="gap-1.5"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {editingShortcutId ? "Save icon" : "Add icon"}
              </Button>
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}
