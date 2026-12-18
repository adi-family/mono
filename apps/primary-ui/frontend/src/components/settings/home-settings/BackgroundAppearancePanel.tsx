import { useRef, useState, type ChangeEvent } from "react";
import { Image, ImageOff, LayoutDashboard, LayoutGrid, Upload } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import {
  prepareBackgroundImageFile,
  validateBackgroundImage,
  type HomeMode,
} from "../../../lib/home-layout";

export interface BackgroundAppearancePanelProps {
  homeMode: HomeMode;
  onChangeMode: (next: HomeMode) => void;
  backgroundImage: string | null;
  bgUrlDraft: string;
  bgError: string;
  onBgUrlDraftChange: (next: string) => void;
  onBgErrorChange: (next: string) => void;
  onApplyBackground: (nextUrl: string | null) => void;
}

export function BackgroundAppearancePanel({
  homeMode,
  onChangeMode,
  backgroundImage,
  bgUrlDraft,
  bgError,
  onBgUrlDraftChange,
  onBgErrorChange,
  onApplyBackground,
}: BackgroundAppearancePanelProps) {
  const [bgBusy, setBgBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function handleFileUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      onBgErrorChange("Please choose an image file.");
      return;
    }
    setBgBusy(true);
    onBgErrorChange("");
    try {
      const dataUrl = await prepareBackgroundImageFile(file);
      onApplyBackground(dataUrl);
    } catch {
      onBgErrorChange("Could not read this image file.");
    } finally {
      setBgBusy(false);
    }
  }

  return (
    <>
      <div
        data-slot="home-settings-mode"
        className="flex flex-wrap items-center justify-between gap-4 rounded-xl border px-4 py-3.5"
      >
        <div className="min-w-0">
          <h4 className="text-sm font-medium">Layout mode</h4>
          <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
            Choose Freeform for a draggable desktop with folders and wallpaper, or Strict for a
            searchable grid.
          </p>
        </div>
        <div
          role="group"
          aria-label="Home layout mode"
          data-slot="home-mode-switch"
          className="bg-muted/70 border-border/60 inline-flex shrink-0 items-center rounded-lg border p-0.5"
        >
          <button
            type="button"
            data-slot="home-mode-freeform"
            aria-pressed={homeMode === "freeform"}
            onClick={() => onChangeMode("freeform")}
            className={cn(
              "focus-visible:ring-ring inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2",
              homeMode === "freeform"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <LayoutDashboard className="size-3.5" aria-hidden="true" />
            Freeform
          </button>
          <button
            type="button"
            data-slot="home-mode-strict"
            aria-pressed={homeMode === "strict"}
            onClick={() => onChangeMode("strict")}
            className={cn(
              "focus-visible:ring-ring inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2",
              homeMode === "strict"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <LayoutGrid className="size-3.5" aria-hidden="true" />
            Strict
          </button>
        </div>
      </div>

      <div data-slot="home-settings-background" className="overflow-hidden rounded-xl border">
        <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
          <div>
            <h4 className="text-sm font-medium">Background image</h4>
            <p className="text-muted-foreground mt-0.5 text-xs">
              Shown behind icons in Freeform mode on this browser.
            </p>
          </div>
          {backgroundImage && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-slot="home-settings-bg-remove"
              className="text-muted-foreground hover:text-destructive h-8 gap-1.5 text-xs"
              onClick={() => onApplyBackground(null)}
            >
              <ImageOff className="size-3.5" aria-hidden="true" />
              Remove background
            </Button>
          )}
        </div>

        <div className="space-y-4 p-4">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
            <div
              data-slot="home-settings-bg-preview"
              data-has-image={backgroundImage ? "true" : "false"}
              className="bg-muted/50 border-border/80 relative flex h-24 w-full shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-cover bg-center sm:w-44"
              style={
                backgroundImage
                  ? { backgroundImage: `url(${JSON.stringify(backgroundImage)})` }
                  : undefined
              }
            >
              {!backgroundImage && (
                <div className="text-muted-foreground flex flex-col items-center gap-1 text-xs">
                  <Image className="size-4" aria-hidden="true" />
                  <span>No background</span>
                </div>
              )}
            </div>

            <div className="min-w-0 flex-1 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  data-slot="home-settings-bg-file"
                  className="hidden"
                  onChange={handleFileUpload}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={bgBusy}
                  disabledReason="Loading image…"
                  data-slot="home-settings-bg-upload"
                  className="gap-1.5"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload className="size-3.5" aria-hidden="true" />
                  {bgBusy ? "Loading image…" : "Upload image…"}
                </Button>
              </div>

              <form
                className="flex flex-col gap-2 sm:flex-row"
                onSubmit={(event) => {
                  event.preventDefault();
                  const valid = validateBackgroundImage(bgUrlDraft);
                  if (!valid) {
                    onBgErrorChange("Enter a valid http(s) image URL or upload an image file.");
                    return;
                  }
                  onApplyBackground(valid);
                }}
              >
                <input
                  type="text"
                  aria-label="Background image URL"
                  data-slot="home-settings-bg-url"
                  value={bgUrlDraft}
                  onChange={(event) => {
                    onBgUrlDraftChange(event.target.value);
                    if (bgError) onBgErrorChange("");
                  }}
                  placeholder="https://example.com/wallpaper.jpg"
                  className="border-input bg-background focus-visible:ring-ring h-9 min-w-0 flex-1 rounded-md border px-2.5 text-sm outline-none focus-visible:ring-2"
                />
                <Button
                  type="submit"
                  size="sm"
                  disabled={bgBusy}
                  disabledReason="Loading image…"
                  data-slot="home-settings-bg-apply"
                  className="h-9 shrink-0"
                >
                  Apply URL
                </Button>
              </form>

              {bgError && (
                <p role="alert" className="text-destructive text-xs">
                  {bgError}
                </p>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
