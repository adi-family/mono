import { useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  ImagePlay,
  LoaderCircle,
  Plus,
  RotateCcw,
  Trash2,
  Upload,
} from "lucide-react";

import { Button, Switch, cn } from "@design-system/ui";

import { attachmentUrl, uploadImage } from "../../lib/app-chat";
import { copyText } from "../../lib/copy-text";
import {
  GIF_MAX_CUSTOM_HEIGHT,
  GIF_MAX_RESULT_LIMIT,
  GIF_MIN_CUSTOM_HEIGHT,
  GIF_MIN_RESULT_LIMIT,
  addCustomGifToPrefs,
  exportCustomGifsJson,
  gifMaxHeightPx,
  isDefaultGifPreferences,
  isSafeGifUrl,
  parseCustomGifsImport,
  removeCustomGifFromPrefs,
  resetGifPreferences,
  useGifPreferences,
  type GifAutoplayMode,
  type GifCaptionMode,
  type GifChatScope,
  type GifContentRating,
  type GifCornerRadius,
  type GifPickerColumns,
  type GifProviderKind,
  type GifSendBehavior,
  type GifSizePreset,
} from "../../lib/gif-preferences";
import { ChatGifPlayer } from "../ChatGifPlayer";

function SegmentedPicker<T extends string | number>({
  value,
  label,
  slot,
  options,
  onChange,
}: {
  value: T;
  label: string;
  slot: string;
  options: readonly { value: T; label: string }[];
  onChange: (next: T) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      data-slot={slot}
      data-value={String(value)}
      className="bg-muted inline-flex shrink-0 flex-wrap items-center rounded-lg p-0.5 text-xs"
    >
      {options.map((option) => {
        const active = value === option.value;
        return (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            aria-checked={active}
            data-option={String(option.value)}
            onClick={() => onChange(option.value)}
            className={cn(
              "focus-visible:ring-ring/50 cursor-pointer rounded-md px-2.5 py-1 transition-colors outline-none focus-visible:ring-2",
              active
                ? "bg-background text-foreground font-medium shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

const SCOPE_OPTIONS: readonly { value: GifChatScope; label: string }[] = [
  { value: "all", label: "All chats" },
  { value: "messenger", label: "Messenger only" },
  { value: "agents", label: "Agent chats only" },
];

const AUTOPLAY_OPTIONS: readonly { value: GifAutoplayMode; label: string }[] = [
  { value: "always", label: "Autoplay" },
  { value: "system", label: "System" },
  { value: "hover", label: "On hover" },
  { value: "click", label: "Click" },
];

const SIZE_OPTIONS: readonly { value: GifSizePreset; label: string }[] = [
  { value: "compact", label: "Compact" },
  { value: "medium", label: "Medium" },
  { value: "large", label: "Large" },
  { value: "xl", label: "XL" },
  { value: "custom", label: "Custom" },
];

const RADIUS_OPTIONS: readonly { value: GifCornerRadius; label: string }[] = [
  { value: "none", label: "Sharp" },
  { value: "subtle", label: "Subtle" },
  { value: "rounded", label: "Rounded" },
  { value: "pill", label: "Pill" },
];

const CAPTION_OPTIONS: readonly { value: GifCaptionMode; label: string }[] = [
  { value: "hover", label: "On hover" },
  { value: "always", label: "Always" },
  { value: "never", label: "Hidden" },
];

const SEND_OPTIONS: readonly { value: GifSendBehavior; label: string }[] = [
  { value: "send", label: "Send immediately" },
  { value: "insert", label: "Insert into draft" },
];

const COLUMNS_OPTIONS: readonly { value: GifPickerColumns; label: string }[] = [
  { value: 2, label: "2" },
  { value: 3, label: "3" },
  { value: 4, label: "4" },
];

const PROVIDER_OPTIONS: readonly { value: GifProviderKind; label: string }[] = [
  { value: "builtin", label: "Local only" },
  { value: "klipy", label: "Klipy" },
  { value: "giphy", label: "GIPHY" },
  { value: "custom", label: "Custom API" },
];

const RATING_OPTIONS: readonly { value: GifContentRating; label: string }[] = [
  { value: "g", label: "G" },
  { value: "pg", label: "PG" },
  { value: "pg-13", label: "PG-13" },
  { value: "r", label: "Off / R" },
];

export function GifSettingsSection() {
  const [prefs, setPrefs] = useGifPreferences();
  const [showKey, setShowKey] = useState(false);
  const [newUrl, setNewUrl] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newTags, setNewTags] = useState("");
  const [libraryError, setLibraryError] = useState("");
  const [libraryMessage, setLibraryMessage] = useState("");
  const [uploading, setUploading] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState("");
  const [copiedExport, setCopiedExport] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sectionRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash === "#gifs") {
      sectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, []);

  const handleAddCustomUrl = () => {
    const trimmed = newUrl.trim();
    if (!isSafeGifUrl(trimmed)) {
      setLibraryError("Enter a valid http(s) or local /assets/ GIF URL.");
      return;
    }
    setPrefs((current) =>
      addCustomGifToPrefs(current, {
        title: newTitle.trim() || "Custom GIF",
        url: trimmed,
        pack: "custom",
        tags: newTags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
      }),
    );
    setNewUrl("");
    setNewTitle("");
    setNewTags("");
    setLibraryError("");
    setLibraryMessage("Added to My GIFs.");
  };

  const handleUploadFile = async (file: File) => {
    setUploading(true);
    setLibraryError("");
    setLibraryMessage("");
    try {
      const uploaded = await uploadImage(file);
      const url = attachmentUrl(uploaded.id);
      const title =
        newTitle.trim() ||
        file.name
          .replace(/\.[^.]+$/, "")
          .replace(/[-_]+/g, " ")
          .trim() ||
        "Uploaded GIF";
      setPrefs((current) =>
        addCustomGifToPrefs(current, {
          title,
          url,
          pack: "custom",
          tags: newTags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
        }),
      );
      setNewTitle("");
      setNewTags("");
      setLibraryMessage(`Uploaded “${title}”.`);
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : "Could not upload GIF.");
    } finally {
      setUploading(false);
    }
  };

  const handleExportCopy = async () => {
    const ok = await copyText(exportCustomGifsJson(prefs));
    if (ok) {
      setCopiedExport(true);
      window.setTimeout(() => setCopiedExport(false), 2000);
    }
  };

  const handleImportSubmit = () => {
    const { entries, error } = parseCustomGifsImport(importText);
    if (error) {
      setLibraryError(error);
      return;
    }
    setPrefs((current) => {
      let next = current;
      for (const entry of entries) {
        next = addCustomGifToPrefs(next, entry);
      }
      return next;
    });
    setImportText("");
    setShowImport(false);
    setLibraryError("");
    setLibraryMessage(`Imported ${entries.length} GIF${entries.length === 1 ? "" : "s"}.`);
  };

  return (
    <div
      id="gifs"
      ref={sectionRef}
      data-slot="preferences-gifs"
      className="overflow-hidden rounded-xl border"
    >
      {/* Header + Master disable switch */}
      <div className="bg-muted/30 flex flex-wrap items-start justify-between gap-4 border-b px-4 py-3.5">
        <div className="flex min-w-0 items-start gap-2.5">
          <ImagePlay
            strokeWidth={1.5}
            aria-hidden="true"
            className="text-muted-foreground mt-0.5 size-4 shrink-0"
          />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h4 className="text-sm font-medium">GIFs in chats</h4>
              {!isDefaultGifPreferences(prefs) && (
                <button
                  type="button"
                  data-slot="preferences-gifs-reset"
                  onClick={() => resetGifPreferences()}
                  className="text-muted-foreground hover:text-foreground inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition-colors"
                >
                  <RotateCcw aria-hidden="true" strokeWidth={1.5} className="size-3" />
                  <span>Reset</span>
                </button>
              )}
            </div>
            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
              Send, search, and customize animated GIFs in chats — or disable them completely.
            </p>
          </div>
        </div>
        <Switch
          data-slot="preferences-gifs-enabled-switch"
          aria-label="Enable GIFs in chats"
          checked={prefs.enabled}
          onCheckedChange={(enabled) => setPrefs((current) => ({ ...current, enabled }))}
        />
      </div>

      {!prefs.enabled ? (
        <div
          data-slot="preferences-gifs-disabled-notice"
          className="text-muted-foreground px-4 py-3 text-xs leading-relaxed"
        >
          GIFs are disabled everywhere. GIF pickers are hidden, no external GIF searches run, and
          any GIFs in chat history collapse to non-loading text links.
        </div>
      ) : (
        <div className="divide-y">
          {/* Live preview */}
          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0">
              <div className="text-sm font-medium">Live preview</div>
              <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
                Max height {gifMaxHeightPx(prefs)}px · {prefs.autoplay} playback · {prefs.radius}{" "}
                corners
              </p>
            </div>
            <ChatGifPlayer
              url="/assets/gifs/ship-it.webp"
              title="Ship it!"
              surface={prefs.scope === "agents" ? "agent" : "messenger"}
              standalone
            />
          </div>

          {/* Scope */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="text-sm">Where GIFs are enabled</div>
              <p className="text-muted-foreground text-xs">
                Restrict GIF pickers and playback to Messenger rooms, Agent threads, or both.
              </p>
            </div>
            <SegmentedPicker
              value={prefs.scope}
              label="Where GIFs are enabled"
              slot="preferences-gifs-scope"
              options={SCOPE_OPTIONS}
              onChange={(scope) => setPrefs((c) => ({ ...c, scope }))}
            />
          </div>

          {/* Playback / autoplay */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="text-sm">Playback & motion</div>
              <p className="text-muted-foreground text-xs">
                Autoplay immediately, follow OS Reduce Motion (System), animate on hover, or wait
                until clicked.
              </p>
            </div>
            <SegmentedPicker
              value={prefs.autoplay}
              label="GIF playback mode"
              slot="preferences-gifs-autoplay"
              options={AUTOPLAY_OPTIONS}
              onChange={(autoplay) => setPrefs((c) => ({ ...c, autoplay }))}
            />
          </div>

          {/* Display size */}
          <div className="space-y-2.5 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm">Display size</div>
                <p className="text-muted-foreground text-xs">
                  Maximum height for GIFs rendered inside chat messages.
                </p>
              </div>
              <SegmentedPicker
                value={prefs.size}
                label="GIF display size"
                slot="preferences-gifs-size"
                options={SIZE_OPTIONS}
                onChange={(size) => setPrefs((c) => ({ ...c, size }))}
              />
            </div>
            {prefs.size === "custom" && (
              <div className="flex items-center gap-3 pt-1">
                <input
                  type="range"
                  min={GIF_MIN_CUSTOM_HEIGHT}
                  max={GIF_MAX_CUSTOM_HEIGHT}
                  step={10}
                  value={prefs.customMaxHeight}
                  aria-label="Custom GIF max height in pixels"
                  data-slot="preferences-gifs-custom-height"
                  onChange={(event) =>
                    setPrefs((c) => ({ ...c, customMaxHeight: Number(event.target.value) }))
                  }
                  className="accent-foreground flex-1 cursor-pointer"
                />
                <span className="text-muted-foreground w-14 text-right font-mono text-xs tabular-nums">
                  {prefs.customMaxHeight}px
                </span>
              </div>
            )}
          </div>

          {/* Corner radius & captions */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="text-sm">Corner style</div>
              <p className="text-muted-foreground text-xs">
                Rounding applied to GIF frames in chat transcripts.
              </p>
            </div>
            <SegmentedPicker
              value={prefs.radius}
              label="GIF corner style"
              slot="preferences-gifs-radius"
              options={RADIUS_OPTIONS}
              onChange={(radius) => setPrefs((c) => ({ ...c, radius }))}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="text-sm">Captions</div>
              <p className="text-muted-foreground text-xs">
                Show the GIF title underneath messages on hover, always, or never.
              </p>
            </div>
            <SegmentedPicker
              value={prefs.showCaption}
              label="GIF caption visibility"
              slot="preferences-gifs-caption"
              options={CAPTION_OPTIONS}
              onChange={(showCaption) => setPrefs((c) => ({ ...c, showCaption }))}
            />
          </div>

          {/* Picker behavior */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="text-sm">When clicking a GIF in the picker</div>
              <p className="text-muted-foreground text-xs">
                Send right away or insert into the composer draft so you can add text.
              </p>
            </div>
            <SegmentedPicker
              value={prefs.sendBehavior}
              label="GIF picker click behavior"
              slot="preferences-gifs-send-behavior"
              options={SEND_OPTIONS}
              onChange={(sendBehavior) => setPrefs((c) => ({ ...c, sendBehavior }))}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="text-sm">Picker grid columns</div>
              <p className="text-muted-foreground text-xs">
                Choose between larger previews (2 columns) or denser browsing (3–4 columns).
              </p>
            </div>
            <SegmentedPicker
              value={prefs.pickerColumns}
              label="GIF picker grid columns"
              slot="preferences-gifs-columns"
              options={COLUMNS_OPTIONS}
              onChange={(pickerColumns) => setPrefs((c) => ({ ...c, pickerColumns }))}
            />
          </div>

          {/* Fine-grained switches */}
          <div className="space-y-3 px-4 py-3">
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-sm">Show GIF badge</div>
                <p className="text-muted-foreground text-xs">
                  Display a small GIF tag in the corner of animated images.
                </p>
              </div>
              <Switch
                aria-label="Show GIF badge"
                checked={prefs.showBadge}
                onCheckedChange={(showBadge) => setPrefs((c) => ({ ...c, showBadge }))}
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-sm">Auto-embed bare GIF URLs</div>
                <p className="text-muted-foreground text-xs">
                  Render plain pasted links ending in <code className="font-mono">.gif</code> as
                  inline GIF players.
                </p>
              </div>
              <Switch
                aria-label="Auto-embed bare GIF URLs"
                checked={prefs.autoEmbedUrls}
                onCheckedChange={(autoEmbedUrls) => setPrefs((c) => ({ ...c, autoEmbedUrls }))}
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-sm">Style uploaded .gif attachments</div>
                <p className="text-muted-foreground text-xs">
                  Apply your GIF size, playback, and favorite controls to uploaded{" "}
                  <code className="font-mono">image/gif</code> files.
                </p>
              </div>
              <Switch
                aria-label="Style uploaded .gif attachments"
                checked={prefs.styleAttachments}
                onCheckedChange={(styleAttachments) =>
                  setPrefs((c) => ({ ...c, styleAttachments }))
                }
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-sm">Include built-in ADI GIF pack</div>
                <p className="text-muted-foreground text-xs">
                  Offline reaction GIFs bundled with ADI. Turn off to use only your provider or
                  custom GIFs.
                </p>
              </div>
              <Switch
                aria-label="Include built-in ADI GIF pack"
                checked={prefs.includeBuiltIn}
                onCheckedChange={(includeBuiltIn) => setPrefs((c) => ({ ...c, includeBuiltIn }))}
              />
            </div>
          </div>

          {/* Search provider */}
          <div className="space-y-3 px-4 py-3.5" data-slot="preferences-gifs-provider-section">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-medium">Search provider</div>
                <p className="text-muted-foreground text-xs">
                  Keep search 100% local, or connect Klipy, GIPHY, or your own JSON endpoint.
                </p>
              </div>
              <SegmentedPicker
                value={prefs.provider}
                label="GIF search provider"
                slot="preferences-gifs-provider"
                options={PROVIDER_OPTIONS}
                onChange={(provider) => setPrefs((c) => ({ ...c, provider }))}
              />
            </div>

            {prefs.provider === "klipy" && (
              <div className="space-y-2.5 pt-1">
                <label className="block space-y-1">
                  <span className="text-muted-foreground text-xs">
                    Klipy API key (stored in this browser)
                  </span>
                  <div className="flex items-center gap-1.5">
                    <input
                      type={showKey ? "text" : "password"}
                      value={prefs.klipyApiKey}
                      onChange={(event) =>
                        setPrefs((c) => ({ ...c, klipyApiKey: event.target.value }))
                      }
                      placeholder="Paste your Klipy app key…"
                      className="bg-background border-border text-foreground placeholder:text-muted-foreground focus:ring-ring h-8 flex-1 rounded-md border px-2.5 font-mono text-xs outline-none focus:ring-1"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      className="size-8 shrink-0"
                      aria-label={showKey ? "Hide key" : "Show key"}
                      onClick={() => setShowKey((v) => !v)}
                    >
                      {showKey ? (
                        <EyeOff aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                      ) : (
                        <Eye aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                      )}
                    </Button>
                  </div>
                </label>
              </div>
            )}

            {prefs.provider === "giphy" && (
              <div className="space-y-2.5 pt-1">
                <label className="block space-y-1">
                  <span className="text-muted-foreground text-xs">
                    GIPHY API key (stored in this browser)
                  </span>
                  <div className="flex items-center gap-1.5">
                    <input
                      type={showKey ? "text" : "password"}
                      value={prefs.giphyApiKey}
                      onChange={(event) =>
                        setPrefs((c) => ({ ...c, giphyApiKey: event.target.value }))
                      }
                      placeholder="Paste your GIPHY API key…"
                      className="bg-background border-border text-foreground placeholder:text-muted-foreground focus:ring-ring h-8 flex-1 rounded-md border px-2.5 font-mono text-xs outline-none focus:ring-1"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      className="size-8 shrink-0"
                      aria-label={showKey ? "Hide key" : "Show key"}
                      onClick={() => setShowKey((v) => !v)}
                    >
                      {showKey ? (
                        <EyeOff aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                      ) : (
                        <Eye aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                      )}
                    </Button>
                  </div>
                </label>
              </div>
            )}

            {prefs.provider === "custom" && (
              <div className="space-y-2.5 pt-1">
                <label className="block space-y-1">
                  <span className="text-muted-foreground text-xs">
                    Search URL template (supports <code className="font-mono">{"{query}"}</code> and{" "}
                    <code className="font-mono">{"{limit}"}</code>)
                  </span>
                  <input
                    type="url"
                    value={prefs.customSearchUrl}
                    onChange={(event) =>
                      setPrefs((c) => ({ ...c, customSearchUrl: event.target.value }))
                    }
                    placeholder="https://gifs.example.adi/api/search?q={query}&limit={limit}"
                    className="bg-background border-border text-foreground placeholder:text-muted-foreground focus:ring-ring h-8 w-full rounded-md border px-2.5 font-mono text-xs outline-none focus:ring-1"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-muted-foreground text-xs">
                    Trending URL (optional, used when search is empty)
                  </span>
                  <input
                    type="url"
                    value={prefs.customTrendingUrl}
                    onChange={(event) =>
                      setPrefs((c) => ({ ...c, customTrendingUrl: event.target.value }))
                    }
                    placeholder="https://gifs.example.adi/api/trending?limit={limit}"
                    className="bg-background border-border text-foreground placeholder:text-muted-foreground focus:ring-ring h-8 w-full rounded-md border px-2.5 font-mono text-xs outline-none focus:ring-1"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-muted-foreground text-xs">
                    Authorization header (optional)
                  </span>
                  <input
                    type={showKey ? "text" : "password"}
                    value={prefs.customAuthHeader}
                    onChange={(event) =>
                      setPrefs((c) => ({ ...c, customAuthHeader: event.target.value }))
                    }
                    placeholder="Bearer …"
                    className="bg-background border-border text-foreground placeholder:text-muted-foreground focus:ring-ring h-8 w-full rounded-md border px-2.5 font-mono text-xs outline-none focus:ring-1"
                  />
                </label>
              </div>
            )}

            {prefs.provider !== "builtin" && (
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                {(prefs.provider === "klipy" || prefs.provider === "giphy") && (
                  <div className="flex items-center gap-2">
                    <span className="text-muted-foreground text-xs">Content rating</span>
                    <SegmentedPicker
                      value={prefs.rating}
                      label="GIF content safety rating"
                      slot="preferences-gifs-rating"
                      options={RATING_OPTIONS}
                      onChange={(rating) => setPrefs((c) => ({ ...c, rating }))}
                    />
                  </div>
                )}
                <label className="flex items-center gap-2 text-xs">
                  <span className="text-muted-foreground">Results per search</span>
                  <input
                    type="number"
                    min={GIF_MIN_RESULT_LIMIT}
                    max={GIF_MAX_RESULT_LIMIT}
                    value={prefs.resultLimit}
                    onChange={(event) =>
                      setPrefs((c) => ({ ...c, resultLimit: Number(event.target.value) || 24 }))
                    }
                    className="bg-background border-border text-foreground h-7 w-16 rounded-md border px-2 text-center font-mono text-xs tabular-nums outline-none"
                  />
                </label>
              </div>
            )}
          </div>

          {/* Custom GIF library & import/export */}
          <div className="space-y-3 px-4 py-3.5" data-slot="preferences-gifs-library">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-medium">
                  My GIF library{" "}
                  <span className="text-muted-foreground font-normal tabular-nums">
                    ({prefs.customGifs.length} custom · {prefs.favorites.length} saved ·{" "}
                    {prefs.recentGifs.length} recent)
                  </span>
                </div>
                <p className="text-muted-foreground text-xs">
                  Add your own GIF URLs, upload local .gif files, or import/export packs as JSON.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {prefs.customGifs.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void handleExportCopy()}
                  >
                    {copiedExport ? (
                      <Check aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                    ) : (
                      <Copy aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                    )}
                    {copiedExport ? "Copied JSON" : "Export JSON"}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setShowImport((v) => !v);
                    setLibraryError("");
                  }}
                >
                  Import JSON
                </Button>
              </div>
            </div>

            {showImport && (
              <div className="bg-muted/25 space-y-2 rounded-lg border p-3">
                <textarea
                  rows={3}
                  value={importText}
                  onChange={(event) => setImportText(event.target.value)}
                  placeholder='{"gifs": [{"title": "Party", "url": "https://example.com/party.gif", "tags": ["yay"]}]}'
                  aria-label="Custom GIFs JSON"
                  className="bg-background border-border text-foreground placeholder:text-muted-foreground w-full rounded-md border p-2 font-mono text-xs outline-none"
                />
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowImport(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!importText.trim()}
                    disabledReason="Paste JSON containing GIF entries to import."
                    onClick={handleImportSubmit}
                  >
                    Import
                  </Button>
                </div>
              </div>
            )}

            <div className="grid gap-2 sm:grid-cols-[1fr_10rem_8rem_auto]">
              <input
                type="url"
                value={newUrl}
                onChange={(event) => {
                  setNewUrl(event.target.value);
                  setLibraryError("");
                }}
                placeholder="https://example.com/reaction.gif"
                aria-label="Custom GIF URL"
                className="bg-background border-border text-foreground placeholder:text-muted-foreground focus:ring-ring h-8 rounded-md border px-2.5 text-xs outline-none focus:ring-1"
              />
              <input
                type="text"
                value={newTitle}
                onChange={(event) => setNewTitle(event.target.value)}
                placeholder="Title"
                aria-label="Custom GIF title"
                className="bg-background border-border text-foreground placeholder:text-muted-foreground focus:ring-ring h-8 rounded-md border px-2.5 text-xs outline-none focus:ring-1"
              />
              <input
                type="text"
                value={newTags}
                onChange={(event) => setNewTags(event.target.value)}
                placeholder="Tags (a, b)"
                aria-label="Custom GIF tags"
                className="bg-background border-border text-foreground placeholder:text-muted-foreground focus:ring-ring h-8 rounded-md border px-2.5 text-xs outline-none focus:ring-1"
              />
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!newUrl.trim()}
                  disabledReason="Enter a GIF URL before adding."
                  onClick={handleAddCustomUrl}
                >
                  <Plus aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                  Add
                </Button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/gif,image/webp"
                  className="hidden"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void handleUploadFile(file);
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={uploading}
                  disabledReason="Uploading GIF…"
                  onClick={() => fileInputRef.current?.click()}
                >
                  {uploading ? (
                    <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                  ) : (
                    <Upload aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                  )}
                  Upload
                </Button>
              </div>
            </div>

            {libraryError && (
              <p role="alert" className="text-destructive text-xs">
                {libraryError}
              </p>
            )}
            {libraryMessage && (
              <p role="status" className="text-muted-foreground text-xs">
                {libraryMessage}
              </p>
            )}

            {prefs.customGifs.length > 0 && (
              <ul className="divide-y rounded-lg border">
                {prefs.customGifs.map((gif) => (
                  <li key={gif.id} className="flex items-center gap-3 px-3 py-2">
                    <img
                      src={gif.previewUrl ?? gif.url}
                      alt={gif.title}
                      loading="lazy"
                      className="bg-muted size-10 shrink-0 rounded object-cover"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium">{gif.title}</div>
                      <div className="text-muted-foreground truncate font-mono text-[11px]">
                        {gif.url}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="text-muted-foreground hover:text-destructive size-7 shrink-0"
                      aria-label={`Remove ${gif.title}`}
                      onClick={() => setPrefs((c) => removeCustomGifFromPrefs(c, gif.id))}
                    >
                      <Trash2 aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}

            {(prefs.favorites.length > 0 || prefs.recentGifs.length > 0) && (
              <div className="flex flex-wrap items-center gap-3 pt-1 text-xs">
                {prefs.recentGifs.length > 0 && (
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-foreground cursor-pointer underline underline-offset-2"
                    onClick={() => setPrefs((c) => ({ ...c, recentGifs: [] }))}
                  >
                    Clear recent ({prefs.recentGifs.length})
                  </button>
                )}
                {prefs.favorites.length > 0 && (
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-foreground cursor-pointer underline underline-offset-2"
                    onClick={() => setPrefs((c) => ({ ...c, favorites: [] }))}
                  >
                    Clear saved favorites ({prefs.favorites.length})
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
