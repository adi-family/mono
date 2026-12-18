import { useRef, type ChangeEvent } from "react";
import { Upload } from "lucide-react";

import { Button } from "@design-system/ui";

import { prepareBackgroundImageFile, validateBackgroundImage } from "../../lib/home-layout";

export interface BackgroundImageFormProps {
  backgroundImage: string | null;
  draftBgUrl: string;
  onDraftBgUrlChange: (value: string) => void;
  error: string;
  onErrorChange: (value: string) => void;
  busy: boolean;
  onBusyChange: (value: boolean) => void;
  onSetBackgroundImage: (imageUrl: string | null) => { ok: boolean; error?: string };
  onClose: () => void;
}

export function BackgroundImageForm({
  backgroundImage,
  draftBgUrl,
  onDraftBgUrlChange,
  error,
  onErrorChange,
  busy,
  onBusyChange,
  onSetBackgroundImage,
  onClose,
}: BackgroundImageFormProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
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
      const dataUrl = await prepareBackgroundImageFile(file);
      const result = onSetBackgroundImage(dataUrl);
      if (result.ok) {
        onClose();
      } else {
        onErrorChange(result.error ?? "Could not save background image.");
      }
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
        const valid = validateBackgroundImage(draftBgUrl);
        if (!valid) {
          onErrorChange("Enter a valid http(s) image URL or upload an image.");
          return;
        }
        const result = onSetBackgroundImage(valid);
        if (result.ok) {
          onClose();
        } else {
          onErrorChange(result.error ?? "Could not save background image.");
        }
      }}
    >
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium">Background image</span>
        {backgroundImage && (
          <button
            type="button"
            data-slot="freeform-bg-clear-inline"
            className="text-muted-foreground hover:text-destructive text-[11px] underline underline-offset-2"
            onClick={() => {
              onSetBackgroundImage(null);
              onClose();
            }}
          >
            Remove
          </button>
        )}
      </div>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        data-slot="freeform-bg-file-input"
        className="hidden"
        onChange={handleFileChange}
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        disabledReason="Loading image…"
        data-slot="freeform-bg-upload"
        className="w-full gap-1.5 text-xs"
        onClick={() => fileInputRef.current?.click()}
      >
        <Upload aria-hidden="true" className="size-3.5" />
        {busy ? "Loading image…" : "Upload image…"}
      </Button>
      <div className="space-y-1">
        <label className="text-muted-foreground block text-[11px]" htmlFor="freeform-bg-url">
          Or paste image URL
        </label>
        <input
          id="freeform-bg-url"
          data-slot="freeform-bg-url-input"
          type="text"
          value={draftBgUrl}
          onChange={(event) => {
            onDraftBgUrlChange(event.target.value);
            if (error) onErrorChange("");
          }}
          placeholder="https://example.com/wallpaper.jpg"
          className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-xs outline-none focus-visible:ring-2"
        />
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
          data-slot="freeform-bg-save"
        >
          Apply
        </Button>
      </div>
    </form>
  );
}
