import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  CircleAlert,
  Lock,
  MessageSquare,
  Play,
  Plus,
  Send,
  Terminal,
  Trash2,
} from "lucide-react";

import { Button, SettingsSection, Switch, cn } from "@design-system/ui";

import {
  fetchMessagingConfig,
  fetchMessagingDevices,
  fetchMessagingPresets,
  saveMessagingConfig,
  testMessagingDelivery,
  type DeliveryAttempt,
  type DeliveryChannel,
  type DeviceMessagingConfig,
  type MessagingPreset,
} from "../../lib/escalations";
import { useSettingsSource } from "../../lib/settings-source";

type DraftKind = "preset" | "script";

function slugId(raw: string, fallback: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || fallback;
}

export function MessagingDeliverySettings() {
  const [source] = useSettingsSource();
  const [devices, setDevices] = useState<DeviceMessagingConfig[]>([]);
  const [presets, setPresets] = useState<MessagingPreset[]>([]);
  const [selectedDevice, setSelectedDevice] = useState<string>("local");
  const [channels, setChannels] = useState<DeliveryChannel[]>([
    { id: "adi", name: "ADI Chat", enabled: true, kind: "adi" },
  ]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, DeliveryAttempt>>({});

  // Add-channel draft state
  const [adding, setAdding] = useState(false);
  const [draftKind, setDraftKind] = useState<DraftKind>("preset");
  const [draftName, setDraftName] = useState("");
  const [draftPresetId, setDraftPresetId] = useState("adi-channel");
  const [draftPresetSettings, setDraftPresetSettings] = useState<Record<string, string>>({});
  const [draftRuntime, setDraftRuntime] = useState<"typescript" | "sh">("typescript");
  const [draftCode, setDraftCode] = useState("");
  const [draftPath, setDraftPath] = useState("");
  const [draftTimeoutMs, setDraftTimeoutMs] = useState("15000");

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [devList, presetList] = await Promise.all([
        fetchMessagingDevices(source),
        fetchMessagingPresets(source),
      ]);
      setDevices(devList);
      setPresets(presetList);
      const active = devList.find((d) => d.device === selectedDevice) ?? devList[0];
      if (active) {
        setSelectedDevice(active.device);
        setChannels(active.channels);
      }
      if (presetList.length > 0 && !presetList.some((p) => p.id === draftPresetId)) {
        const first = presetList[0]!;
        setDraftPresetId(first.id);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load messaging settings");
    } finally {
      setLoading(false);
    }
  }, [source, selectedDevice, draftPresetId]);

  useEffect(() => {
    void loadAll();
  }, [source]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSelectDevice = async (device: string) => {
    setSelectedDevice(device);
    setSavedNotice(null);
    setTestResults({});
    setError(null);
    try {
      const cfg = await fetchMessagingConfig(device, source);
      setChannels(cfg.channels);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load device config");
    }
  };

  const persistChannels = async (next: DeliveryChannel[], notice = "Saved") => {
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const saved = await saveMessagingConfig(selectedDevice, next, source);
      setChannels(saved.channels);
      setDevices((prev) => {
        const idx = prev.findIndex((d) => d.device === saved.device);
        if (idx === -1) return [...prev, saved];
        const copy = [...prev];
        copy[idx] = saved;
        return copy;
      });
      setSavedNotice(notice);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save messaging settings");
    } finally {
      setSaving(false);
    }
  };

  const handleToggleChannel = (id: string, enabled: boolean) => {
    const next = channels.map((ch) => (ch.id === id && ch.kind !== "adi" ? { ...ch, enabled } : ch));
    void persistChannels(next, enabled ? "Channel enabled" : "Channel disabled");
  };

  const handleRemoveChannel = (id: string) => {
    const next = channels.filter((ch) => ch.kind === "adi" || ch.id !== id);
    void persistChannels(next, "Channel removed");
  };

  const handleAddChannel = () => {
    const id = slugId(draftName || draftPresetId, `ch-${Date.now()}`);
    if (channels.some((c) => c.id === id)) {
      setError(`A channel with id "${id}" already exists on ${selectedDevice}.`);
      return;
    }
    let nextChannel: DeliveryChannel;
    if (draftKind === "preset") {
      const preset = presets.find((p) => p.id === draftPresetId);
      const settings: Record<string, string> = {};
      for (const field of preset?.fields ?? []) {
        const val = (draftPresetSettings[field.key] ?? field.default).trim();
        if (val) settings[field.key] = val;
      }
      nextChannel = {
        id,
        name: draftName.trim() || preset?.label || draftPresetId,
        enabled: true,
        kind: "preset",
        preset_id: draftPresetId,
        settings,
      };
    } else {
      const trimmedCode = draftCode.trim();
      const trimmedPath = draftPath.trim();
      if (!trimmedCode && !trimmedPath) {
        setError("Provide either inline script code or a script path.");
        return;
      }
      const timeoutNum = Number.parseInt(draftTimeoutMs, 10);
      nextChannel = {
        id,
        name: draftName.trim() || `Custom ${draftRuntime} script`,
        enabled: true,
        kind: "script",
        runtime: draftRuntime,
        ...(trimmedCode ? { code: trimmedCode } : {}),
        ...(trimmedPath ? { path: trimmedPath } : {}),
        settings: {},
        ...(Number.isFinite(timeoutNum) && timeoutNum > 0 ? { timeout_ms: timeoutNum } : {}),
      };
    }
    setAdding(false);
    setDraftName("");
    setDraftPresetSettings({});
    setDraftCode("");
    setDraftPath("");
    void persistChannels([...channels, nextChannel], "Channel added");
  };

  const handleTest = async (channelId?: string) => {
    setTestingId(channelId ?? "__all__");
    setError(null);
    try {
      const attempts = await testMessagingDelivery(selectedDevice, channelId, source);
      setTestResults((prev) => {
        const next = { ...prev };
        for (const attempt of attempts) {
          next[attempt.channel_id] = attempt;
        }
        return next;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Test delivery failed");
    } finally {
      setTestingId(null);
    }
  };

  const activePreset = presets.find((p) => p.id === draftPresetId);

  return (
    <div className="space-y-6">
      <SettingsSection
        title="Escalation delivery"
        description="Configure where EscalateRequest and SendMessage deliver messages per device. ADI Chat is always enabled; add presets or custom scripts to mirror messages to Telegram, Slack, webhooks, or custom integrations."
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <label
                htmlFor="messaging-device-select"
                className="text-muted-foreground text-xs font-medium"
              >
                Device
              </label>
              <select
                id="messaging-device-select"
                value={selectedDevice}
                onChange={(e) => void handleSelectDevice(e.target.value)}
                className="border-border bg-background text-foreground rounded-md border px-2.5 py-1.5 font-mono text-xs"
              >
                {devices.length === 0 ? (
                  <option value="local">local</option>
                ) : (
                  devices.map((d) => (
                    <option key={d.device} value={d.device}>
                      {d.device}
                    </option>
                  ))
                )}
              </select>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading || testingId !== null}
                disabledReason="Wait for loading or test delivery to finish"
                onClick={() => void handleTest()}
              >
                <Play aria-hidden="true" className="mr-1.5 size-3.5" strokeWidth={1.5} />
                {testingId === "__all__" ? "Testing…" : "Test all"}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={loading || saving}
                disabledReason="Wait for messaging settings to finish loading or saving"
                onClick={() => {
                  setAdding((v) => !v);
                  setError(null);
                }}
              >
                <Plus aria-hidden="true" className="mr-1.5 size-3.5" strokeWidth={1.5} />
                Add channel
              </Button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="border-destructive/30 bg-destructive/8 text-destructive flex items-center gap-2 rounded-md border px-3 py-2 text-xs"
            >
              <CircleAlert aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.5} />
              <span>{error}</span>
            </div>
          )}

          {savedNotice && !error && (
            <div
              role="status"
              className="text-muted-foreground flex items-center gap-1.5 text-xs"
            >
              <CheckCircle2 aria-hidden="true" className="size-3.5 text-emerald-500" strokeWidth={1.5} />
              <span>{savedNotice}</span>
            </div>
          )}

          <div className="divide-border border-border divide-y border-t border-b">
            {channels.map((ch) => {
              const isAdi = ch.kind === "adi";
              const result = testResults[ch.id];
              return (
                <div
                  key={ch.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <div className="flex min-w-0 items-start gap-2.5">
                    {isAdi ? (
                      <MessageSquare
                        aria-hidden="true"
                        className="text-muted-foreground mt-0.5 size-4 shrink-0"
                        strokeWidth={1.5}
                      />
                    ) : ch.kind === "preset" ? (
                      <Send
                        aria-hidden="true"
                        className="text-muted-foreground mt-0.5 size-4 shrink-0"
                        strokeWidth={1.5}
                      />
                    ) : (
                      <Terminal
                        aria-hidden="true"
                        className="text-muted-foreground mt-0.5 size-4 shrink-0"
                        strokeWidth={1.5}
                      />
                    )}
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-foreground text-sm font-medium">{ch.name}</span>
                        <span className="text-muted-foreground font-mono text-xs">{ch.id}</span>
                        {isAdi && (
                          <span className="bg-muted text-muted-foreground inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]">
                            <Lock aria-hidden="true" className="size-3" strokeWidth={1.5} />
                            Always enabled
                          </span>
                        )}
                        {ch.kind === "preset" && (
                          <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 font-mono text-[11px]">
                            preset:{ch.preset_id}
                          </span>
                        )}
                        {ch.kind === "script" && (
                          <span className="bg-muted text-muted-foreground rounded-full px-2 py-0.5 font-mono text-[11px]">
                            script:{ch.runtime}
                          </span>
                        )}
                      </div>
                      <p className="text-muted-foreground mt-0.5 text-xs">
                        {isAdi
                          ? "Canonical ADI escalation chat room and notifications. Cannot be disabled."
                          : ch.kind === "preset"
                            ? Object.entries(ch.settings)
                                .map(([k, v]) => `${k}=${v}`)
                                .join(" · ") || "Default preset settings"
                            : ch.path
                              ? `Runs ${ch.path}`
                              : "Inline custom delivery script"}
                      </p>
                      {result && (
                        <p
                          className={cn(
                            "mt-1 flex items-center gap-1.5 text-xs",
                            result.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive",
                          )}
                        >
                          <span
                            className={cn(
                              "inline-block size-1.5 rounded-full",
                              result.ok ? "bg-emerald-500" : "bg-destructive",
                            )}
                          />
                          {result.ok ? "Test delivered" : `Test failed: ${result.error ?? "error"}`}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={testingId !== null}
                      disabledReason="Test delivery already in progress"
                      onClick={() => void handleTest(ch.id)}
                    >
                      {testingId === ch.id ? "Testing…" : "Test"}
                    </Button>
                    <Switch
                      checked={isAdi ? true : ch.enabled}
                      disabled={isAdi || saving}
                      aria-label={`Toggle ${ch.name}`}
                      onCheckedChange={(checked) => handleToggleChannel(ch.id, checked)}
                    />
                    {!isAdi && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={`Remove ${ch.name}`}
                        disabled={saving}
                        disabledReason="Saving messaging settings"
                        onClick={() => handleRemoveChannel(ch.id)}
                      >
                        <Trash2 aria-hidden="true" className="size-3.5" strokeWidth={1.5} />
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {adding && (
            <div className="border-border space-y-3 rounded-lg border p-4">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-foreground text-sm font-medium">
                  Add channel for <span className="font-mono">{selectedDevice}</span>
                </h4>
                <div className="bg-muted flex rounded-md p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setDraftKind("preset")}
                    className={cn(
                      "rounded px-2.5 py-1 transition-colors",
                      draftKind === "preset"
                        ? "bg-background text-foreground font-medium"
                        : "text-muted-foreground",
                    )}
                  >
                    Preset
                  </button>
                  <button
                    type="button"
                    onClick={() => setDraftKind("script")}
                    className={cn(
                      "rounded px-2.5 py-1 transition-colors",
                      draftKind === "script"
                        ? "bg-background text-foreground font-medium"
                        : "text-muted-foreground",
                    )}
                  >
                    Custom script
                  </button>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-muted-foreground block text-xs">Channel name</label>
                  <input
                    type="text"
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    placeholder={draftKind === "preset" ? "Telegram DM" : "Custom notifier"}
                    className="border-border bg-background text-foreground w-full rounded-md border px-2.5 py-1.5 text-sm"
                  />
                </div>

                {draftKind === "preset" ? (
                  <div className="space-y-1">
                    <label className="text-muted-foreground block text-xs">Preset</label>
                    <select
                      value={draftPresetId}
                      onChange={(e) => {
                        setDraftPresetId(e.target.value);
                        setDraftPresetSettings({});
                      }}
                      className="border-border bg-background text-foreground w-full rounded-md border px-2.5 py-1.5 text-sm"
                    >
                      {presets.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div className="space-y-1">
                    <label className="text-muted-foreground block text-xs">Runtime</label>
                    <select
                      value={draftRuntime}
                      onChange={(e) =>
                        setDraftRuntime(e.target.value === "sh" ? "sh" : "typescript")
                      }
                      className="border-border bg-background text-foreground w-full rounded-md border px-2.5 py-1.5 font-mono text-xs"
                    >
                      <option value="typescript">typescript (bun)</option>
                      <option value="sh">sh (/bin/sh)</option>
                    </select>
                  </div>
                )}
              </div>

              {draftKind === "preset" && activePreset && (
                <div className="space-y-2.5">
                  <p className="text-muted-foreground text-xs">{activePreset.description}</p>
                  {activePreset.fields.map((field) => (
                    <div key={field.key} className="space-y-1">
                      <label className="text-muted-foreground block text-xs">
                        {field.label}
                        {field.required ? " *" : ""}
                      </label>
                      <input
                        type="text"
                        value={draftPresetSettings[field.key] ?? field.default}
                        onChange={(e) =>
                          setDraftPresetSettings((prev) => ({
                            ...prev,
                            [field.key]: e.target.value,
                          }))
                        }
                        placeholder={field.hint}
                        className="border-border bg-background text-foreground w-full rounded-md border px-2.5 py-1.5 font-mono text-xs"
                      />
                      <p className="text-muted-foreground text-[11px]">{field.hint}</p>
                    </div>
                  ))}
                </div>
              )}

              {draftKind === "script" && (
                <div className="space-y-2.5">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="text-muted-foreground block text-xs">
                        Script path (optional if inline code provided)
                      </label>
                      <input
                        type="text"
                        value={draftPath}
                        onChange={(e) => setDraftPath(e.target.value)}
                        placeholder="scripts/notify-me.ts"
                        className="border-border bg-background text-foreground w-full rounded-md border px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-muted-foreground block text-xs">Timeout (ms)</label>
                      <input
                        type="number"
                        value={draftTimeoutMs}
                        onChange={(e) => setDraftTimeoutMs(e.target.value)}
                        className="border-border bg-background text-foreground w-full rounded-md border px-2.5 py-1.5 font-mono text-xs"
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label className="text-muted-foreground block text-xs">
                      Inline script (receives JSON payload on stdin + ADI_ESCALATION_ID / ADI_MESSAGE env vars)
                    </label>
                    <textarea
                      rows={5}
                      value={draftCode}
                      onChange={(e) => setDraftCode(e.target.value)}
                      placeholder={
                        draftRuntime === "sh"
                          ? 'payload=$(cat)\necho "Delivering to $ADI_RECIPIENT: $ADI_MESSAGE"'
                          : 'const payload = JSON.parse(await new Response(Bun.stdin.stream()).text());\nconsole.error("Delivering", payload.title);'
                      }
                      className="border-border bg-background text-foreground w-full rounded-md border px-2.5 py-2 font-mono text-xs"
                    />
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <Button type="button" variant="ghost" size="sm" onClick={() => setAdding(false)}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={saving}
                  disabledReason="Saving messaging settings"
                  onClick={handleAddChannel}
                >
                  Save channel
                </Button>
              </div>
            </div>
          )}
        </div>
      </SettingsSection>
    </div>
  );
}
