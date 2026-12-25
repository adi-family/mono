import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  AtSign,
  Check,
  Copy,
  ImagePlus,
  Loader2,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  User,
} from "lucide-react";

import { Button, SettingsSection, cn } from "@design-system/ui";

import { PREDEFINED_AGENT_AVATARS } from "../../lib/agent-avatars";
import { getFleetNodes, savedFleetNodes } from "../../lib/app-chat";
import { errorText } from "../../lib/app-chat-errors";
import { chatQueryKeys } from "../../lib/app-chat-queries";
import { sourceName } from "../../lib/app-chat-sources";
import { formatMessageClock, senderAccent, senderAccentKey } from "../../lib/messenger-format";
import { useSettingsSource } from "../../lib/settings-source";
import {
  getUserProfile,
  isUnsupportedUserProfilesError,
  normalizeUsernameInput,
  saveUserProfile,
  savedUserProfile,
  syncUserProfileToNode,
  uploadUserAvatar,
  validateUsernameDraft,
  type ProfileNodeSyncResult,
} from "../../lib/user-profiles";
import { UserAvatar } from "../UserAvatar";

export function ProfileSettings() {
  const [source] = useSettingsSource();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const profileQuery = useQuery({
    queryKey: chatQueryKeys.userProfile(source),
    queryFn: ({ signal }) => getUserProfile(signal, source),
    retry: false,
    initialData: () => savedUserProfile(source)?.data,
    initialDataUpdatedAt: () => savedUserProfile(source)?.savedAt,
  });

  // Load local machine's profile when viewing a remote server to offer 1-click "Copy from This machine".
  const localProfileQuery = useQuery({
    queryKey: chatQueryKeys.userProfile(undefined),
    queryFn: ({ signal }) => getUserProfile(signal, undefined),
    enabled: source !== undefined,
    retry: false,
    staleTime: 30_000,
    initialData: () => savedUserProfile(undefined)?.data,
    initialDataUpdatedAt: () => savedUserProfile(undefined)?.savedAt,
  });

  // Load paired fleet nodes when on This machine so profile/avatar changes can sync across servers.
  const fleetNodesQuery = useQuery({
    queryKey: chatQueryKeys.fleet,
    queryFn: ({ signal }) => getFleetNodes(signal),
    enabled: source === undefined,
    staleTime: 30_000,
    retry: false,
    initialData: () => savedFleetNodes()?.data,
    initialDataUpdatedAt: () => savedFleetNodes()?.savedAt,
  });
  const unlockedPairedNodes = useMemo(
    () => (fleetNodesQuery.data ?? []).filter((n) => !n.locked).map((n) => n.node),
    [fleetNodesQuery.data],
  );

  const serverProfile = profileQuery.data;
  const unsupported = profileQuery.isError && isUnsupportedUserProfilesError(profileQuery.error);

  const [displayName, setDisplayName] = useState("");
  const [username, setUsername] = useState("");
  const [avatar, setAvatar] = useState<string>("");
  const [showPresets, setShowPresets] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copyingLocal, setCopyingLocal] = useState(false);
  const [syncToPaired, setSyncToPaired] = useState(true);
  const [syncingFleet, setSyncingFleet] = useState(false);
  const [syncSummary, setSyncSummary] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);
  const savedTimerRef = useRef<number | null>(null);

  // Sync form draft whenever switching servers or receiving fresh server data.
  useEffect(() => {
    setDisplayName(serverProfile?.display_name ?? "");
    setUsername(serverProfile?.username ?? "");
    setAvatar(serverProfile?.avatar ?? "");
    setActionError(null);
  }, [source, serverProfile?.id, serverProfile?.updated_at]);

  // Only reset transient save/sync banners when switching target servers.
  useEffect(() => {
    setSavedFlash(false);
    setSyncSummary(null);
  }, [source]);

  useEffect(
    () => () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    },
    [],
  );

  const usernameError = useMemo(() => validateUsernameDraft(username), [username]);
  const normalizedUsername = normalizeUsernameInput(username);
  const trimmedDisplayName = displayName.trim();
  const displayNameError =
    trimmedDisplayName.length > 64 ? "Display name must be at most 64 characters." : null;

  const isDirty =
    trimmedDisplayName !== (serverProfile?.display_name ?? "") ||
    normalizedUsername !== (serverProfile?.username ?? "") ||
    avatar !== (serverProfile?.avatar ?? "");

  const canSave = !saving && !uploading && !usernameError && !displayNameError && isDirty;
  const profileId = serverProfile?.id || "local";
  const previewLabel =
    trimmedDisplayName || normalizedUsername || (profileId === "local" ? "You" : profileId);
  const previewAccent = senderAccent(
    senderAccentKey({ sender_kind: "user", sender_id: profileId }),
  );
  const localProfile = localProfileQuery.data;
  const hasLocalProfileData = Boolean(
    source &&
    localProfile &&
    (localProfile.display_name || localProfile.username || localProfile.avatar),
  );

  function markSaved() {
    setSavedFlash(true);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => {
      setSavedFlash(false);
      savedTimerRef.current = null;
    }, 2200);
  }

  async function syncProfileAcrossFleet(profile: {
    display_name?: string;
    username?: string;
    avatar?: string;
  }) {
    if (source !== undefined || unlockedPairedNodes.length === 0) return;
    setSyncingFleet(true);
    setSyncSummary(null);
    try {
      const results: ProfileNodeSyncResult[] = await Promise.all(
        unlockedPairedNodes.map((node) => syncUserProfileToNode(profile, node)),
      );
      const syncedNodes: string[] = [];
      const notes: string[] = [];
      const errors: string[] = [];
      for (const result of results) {
        if (result.status === "synced") {
          syncedNodes.push(result.node);
          queryClient.setQueryData(chatQueryKeys.userProfile(result.node), result.profile);
          void queryClient.invalidateQueries({ queryKey: chatQueryKeys.userProfiles(result.node) });
          if (result.note) notes.push(result.note);
        } else if (result.status === "error") {
          errors.push(`${result.node}: ${result.error}`);
        }
      }
      const parts: string[] = [];
      if (syncedNodes.length > 0) parts.push(`Synced to ${syncedNodes.join(", ")}.`);
      if (notes.length > 0) parts.push(notes.join("; "));
      if (parts.length > 0) setSyncSummary(parts.join(" "));
      if (errors.length > 0) {
        setActionError(`Some servers did not sync: ${errors.join("; ")}`);
      }
    } finally {
      setSyncingFleet(false);
    }
  }

  async function persistProfile(next: { display_name: string; username: string; avatar: string }) {
    setSaving(true);
    setActionError(null);
    try {
      const updated = await saveUserProfile(next, source);
      queryClient.setQueryData(chatQueryKeys.userProfile(source), updated);
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.userProfiles(source) });
      markSaved();
      if (source === undefined && syncToPaired && unlockedPairedNodes.length > 0) {
        await syncProfileAcrossFleet(updated);
      }
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setSaving(false);
    }
  }

  async function handleFile(file: File | null | undefined) {
    if (!file) return;
    setUploading(true);
    setActionError(null);
    try {
      const uploaded = await uploadUserAvatar(file, source);
      setAvatar(uploaded.avatar);
      // Persist uploaded avatar immediately so users don't lose an upload if they forget to click Save.
      await persistProfile({
        display_name: trimmedDisplayName,
        username: normalizedUsername,
        avatar: uploaded.avatar,
      });
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function handleCopyFromLocal() {
    if (!source || !localProfile || copyingLocal) return;
    setCopyingLocal(true);
    setActionError(null);
    setSyncSummary(null);
    try {
      const result = await syncUserProfileToNode(localProfile, source);
      if (result.status === "synced") {
        setDisplayName(result.profile.display_name ?? "");
        setUsername(result.profile.username ?? "");
        setAvatar(result.profile.avatar ?? "");
        queryClient.setQueryData(chatQueryKeys.userProfile(source), result.profile);
        await queryClient.invalidateQueries({ queryKey: chatQueryKeys.userProfiles(source) });
        if (result.note) setSyncSummary(result.note);
        markSaved();
      } else if (result.status === "error") {
        setActionError(result.error);
      } else {
        setActionError(`${sourceName(source)} does not support user profiles yet.`);
      }
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setCopyingLocal(false);
    }
  }

  if (unsupported) {
    return (
      <div className="space-y-6">
        <SettingsSection
          title="Profile"
          description={`Personalise your avatar, display name, and @username on ${sourceName(source)}.`}
        >
          <div className="border-border/70 bg-muted/20 flex items-start gap-3 rounded-xl border border-dashed p-5 text-sm">
            <AlertCircle
              aria-hidden="true"
              className="text-muted-foreground mt-0.5 size-4 shrink-0"
            />
            <div className="space-y-1">
              <p className="font-medium">Update required on {sourceName(source)}</p>
              <p className="text-muted-foreground text-xs leading-relaxed">
                This machine runs an older ADI build without server-side user profiles. Update ADI
                on <span className="font-medium">{sourceName(source)}</span> to set a custom avatar,
                username, and display name there.
              </p>
            </div>
          </div>
        </SettingsSection>
      </div>
    );
  }

  return (
    <div className="space-y-6" data-slot="profile-settings">
      <SettingsSection
        title="Profile"
        description={`Customise how you appear in chats, mentions, and calls on ${source ? sourceName(source) : "this machine"}.`}
        actions={
          hasLocalProfileData ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={copyingLocal || saving || uploading}
              disabledReason="Syncing profile from This machine."
              onClick={() => void handleCopyFromLocal()}
            >
              {copyingLocal ? (
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
              ) : (
                <Copy aria-hidden="true" className="size-3.5" />
              )}
              <span>{copyingLocal ? "Copying…" : "Copy from This machine"}</span>
            </Button>
          ) : source === undefined && unlockedPairedNodes.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={
                syncingFleet || saving || uploading || Boolean(usernameError || displayNameError)
              }
              disabledReason={
                syncingFleet
                  ? "Syncing profile to paired servers."
                  : usernameError || displayNameError || "Updating profile."
              }
              onClick={() =>
                void (isDirty
                  ? persistProfile({
                      display_name: trimmedDisplayName,
                      username: normalizedUsername,
                      avatar,
                    })
                  : syncProfileAcrossFleet({
                      display_name: trimmedDisplayName,
                      username: normalizedUsername,
                      avatar,
                    }))
              }
            >
              {syncingFleet ? (
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw aria-hidden="true" className="size-3.5" />
              )}
              <span>
                {syncingFleet
                  ? "Syncing…"
                  : `Sync to ${unlockedPairedNodes.length} ${unlockedPairedNodes.length === 1 ? "server" : "servers"}`}
              </span>
            </Button>
          ) : undefined
        }
      >
        {profileQuery.isError && !unsupported && (
          <div
            role="alert"
            className="border-destructive/30 bg-destructive/8 text-destructive mb-4 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
          >
            <span>Could not load profile: {errorText(profileQuery.error)}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => void profileQuery.refetch()}
            >
              Retry
            </Button>
          </div>
        )}

        {/* Avatar section */}
        <div
          onDragOver={(event) => {
            event.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragActive(false);
            const file = event.dataTransfer.files?.[0];
            void handleFile(file);
          }}
          className={cn(
            "border-border/70 bg-card/50 flex flex-col gap-4 rounded-xl border p-4 transition-colors sm:flex-row sm:items-center",
            dragActive && "border-primary bg-primary/5",
          )}
        >
          <div className="relative flex shrink-0 items-center justify-center self-start sm:self-center">
            <UserAvatar
              id={profileId}
              label={previewLabel}
              avatar={avatar || undefined}
              source={source}
              size="2xl"
            />
            {uploading && (
              <span className="bg-background/75 absolute inset-0 flex items-center justify-center rounded-full">
                <Loader2 aria-hidden="true" className="size-5 animate-spin" />
              </span>
            )}
          </div>

          <div className="min-w-0 flex-1 space-y-2">
            <div>
              <p className="text-sm font-medium">Server avatar</p>
              <p className="text-muted-foreground text-xs">
                Stored on <span className="font-medium">{sourceName(source)}</span>. Upload a PNG,
                JPEG, WebP, or GIF (max 2 MB), or drop an image here.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="hidden"
                onChange={(event) => void handleFile(event.target.files?.[0])}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={uploading || saving}
                disabledReason="Uploading avatar."
                onClick={() => fileInputRef.current?.click()}
              >
                <ImagePlus aria-hidden="true" className="size-3.5" />
                <span>{uploading ? "Uploading…" : "Upload photo"}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowPresets((v) => !v)}
              >
                <Sparkles aria-hidden="true" className="size-3.5" />
                <span>{showPresets ? "Hide presets" : "Choose preset"}</span>
              </Button>
              {avatar && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground hover:text-destructive"
                  disabled={uploading || saving}
                  disabledReason="Updating avatar."
                  onClick={() => {
                    setAvatar("");
                    void persistProfile({
                      display_name: trimmedDisplayName,
                      username: normalizedUsername,
                      avatar: "",
                    });
                  }}
                >
                  <Trash2 aria-hidden="true" className="size-3.5" />
                  <span>Remove</span>
                </Button>
              )}
            </div>
          </div>
        </div>

        {showPresets && (
          <div className="border-border/70 bg-muted/20 mt-3 rounded-xl border p-3">
            <p className="text-muted-foreground mb-2 text-[11px] font-medium">Built-in avatars</p>
            <div className="grid grid-cols-5 gap-2 sm:grid-cols-7 md:grid-cols-9">
              {PREDEFINED_AGENT_AVATARS.map((preset) => {
                const active = avatar === preset.value;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    title={preset.label}
                    aria-label={`Choose ${preset.label} avatar`}
                    aria-pressed={active}
                    className={cn(
                      "focus-visible:ring-ring flex flex-col items-center gap-1 rounded-lg border p-1.5 transition-colors outline-none focus-visible:ring-2",
                      active
                        ? "border-primary bg-primary/10"
                        : "border-transparent hover:bg-foreground/5",
                    )}
                    onClick={() => setAvatar(preset.value)}
                  >
                    <img
                      src={preset.src}
                      alt={preset.label}
                      className="size-10 rounded-full bg-white object-cover"
                    />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Display name & Username form */}
        <form
          className="mt-5 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSave) return;
            void persistProfile({
              display_name: trimmedDisplayName,
              username: normalizedUsername,
              avatar,
            });
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="profile-display-name" className="text-xs font-medium">
                Display name
              </label>
              <div className="relative">
                <User
                  aria-hidden="true"
                  className="text-muted-foreground pointer-events-none absolute top-2.5 left-2.5 size-3.5"
                />
                <input
                  id="profile-display-name"
                  type="text"
                  maxLength={64}
                  value={displayName}
                  placeholder="e.g. Ihor Herasymovych"
                  onChange={(event) => setDisplayName(event.target.value)}
                  className="border-input bg-background placeholder:text-muted-foreground focus-visible:ring-ring h-9 w-full rounded-md border pr-3 pl-8 text-sm outline-none focus-visible:ring-2"
                />
              </div>
              {displayNameError ? (
                <p role="alert" className="text-destructive text-[11px]">
                  {displayNameError}
                </p>
              ) : (
                <p className="text-muted-foreground text-[11px]">
                  Shown as your name in messages, DMs, and calls.
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="profile-username" className="text-xs font-medium">
                Username
              </label>
              <div className="relative">
                <AtSign
                  aria-hidden="true"
                  className="text-muted-foreground pointer-events-none absolute top-2.5 left-2.5 size-3.5"
                />
                <input
                  id="profile-username"
                  type="text"
                  maxLength={33}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={username}
                  placeholder="e.g. ihor"
                  onChange={(event) => setUsername(event.target.value)}
                  className="border-input bg-background placeholder:text-muted-foreground focus-visible:ring-ring h-9 w-full rounded-md border pr-3 pl-8 font-mono text-sm outline-none focus-visible:ring-2"
                />
              </div>
              {usernameError ? (
                <p role="alert" className="text-destructive text-[11px]">
                  {usernameError}
                </p>
              ) : (
                <p className="text-muted-foreground text-[11px]">
                  Used for <span className="font-mono">@mentions</span> on {sourceName(source)}{" "}
                  (unique per server).
                </p>
              )}
            </div>
          </div>

          <p className="text-muted-foreground text-[11px]">
            Server identity:{" "}
            <code className="bg-muted rounded px-1.5 py-0.5 font-mono text-[11px]">
              {profileId}
            </code>{" "}
            on {sourceName(source)}
          </p>

          {/* Live message preview */}
          <div className="border-border/60 bg-background/60 rounded-xl border p-3.5">
            <p className="text-muted-foreground mb-2 text-[10px] font-semibold tracking-wider uppercase">
              Chat preview
            </p>
            <div className="flex items-start gap-3">
              <UserAvatar
                id={profileId}
                label={previewLabel}
                avatar={avatar || undefined}
                source={source}
                size="md"
              />
              <div className="min-w-0 flex-1">
                <div className="mb-0.5 flex items-baseline gap-2">
                  <span className={cn("text-[13px] leading-5 font-semibold", previewAccent.text)}>
                    {previewLabel}
                  </span>
                  {normalizedUsername &&
                    normalizedUsername.toLowerCase() !== previewLabel.toLowerCase() && (
                      <span className="text-muted-foreground/70 font-mono text-[11px] leading-4">
                        @{normalizedUsername}
                      </span>
                    )}
                  <span className="text-muted-foreground/65 ml-auto font-mono text-[11px]">
                    {formatMessageClock(Date.now())}
                  </span>
                </div>
                <p className="text-foreground text-[14px] leading-[1.45]">
                  Hey team — ping me with{" "}
                  <span className="rounded bg-amber-500/20 px-1 py-px font-semibold text-amber-800 dark:bg-amber-400/20 dark:text-amber-300">
                    @{normalizedUsername || profileId}
                  </span>{" "}
                  whenever you’re ready!
                </p>
              </div>
            </div>
          </div>

          {syncSummary && (
            <p role="status" className="text-muted-foreground text-xs">
              {syncSummary}
            </p>
          )}

          {actionError && (
            <p role="alert" className="text-destructive text-xs">
              {actionError}
            </p>
          )}

          {source === undefined && unlockedPairedNodes.length > 0 && (
            <label className="text-muted-foreground flex items-center gap-2 text-xs select-none">
              <input
                type="checkbox"
                checked={syncToPaired}
                onChange={(event) => setSyncToPaired(event.target.checked)}
                className="accent-primary size-3.5 rounded"
              />
              <span>
                Also sync avatar &amp; profile to paired servers ({unlockedPairedNodes.join(", ")})
              </span>
            </label>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="submit"
              size="sm"
              disabled={!canSave}
              disabledReason={
                saving
                  ? "Saving profile."
                  : usernameError || displayNameError || "No unsaved changes."
              }
            >
              {saving ? (
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
              ) : savedFlash ? (
                <Check aria-hidden="true" className="size-3.5" />
              ) : null}
              <span>{saving ? "Saving…" : savedFlash ? "Saved" : "Save profile"}</span>
            </Button>
            {isDirty && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                disabledReason="Saving profile."
                onClick={() => {
                  setDisplayName(serverProfile?.display_name ?? "");
                  setUsername(serverProfile?.username ?? "");
                  setAvatar(serverProfile?.avatar ?? "");
                  setActionError(null);
                }}
              >
                <RotateCcw aria-hidden="true" className="size-3.5" />
                <span>Reset</span>
              </Button>
            )}
          </div>
        </form>
      </SettingsSection>
    </div>
  );
}
