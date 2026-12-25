import { useState } from "react";
import {
  AtSign,
  Bell,
  BellOff,
  CheckCircle2,
  CircleAlert,
  Flag,
  HelpCircle,
  Lock,
  MessageSquare,
  RotateCcw,
  Sparkles,
  Users,
  Volume2,
  type LucideIcon,
} from "lucide-react";

import { Button, SettingsSection, Switch, cn } from "@design-system/ui";

import { playChime } from "../../lib/notifications";
import {
  defaultNotificationSettings,
  type NotificationRule,
  type NotificationSettings,
  type StartedByMeSettings,
  type TaggedInChatsSettings,
} from "../../lib/notifications-api";
import { useNotifications } from "../../lib/notifications-context";
import { NotificationPopover } from "../NotificationPopover";

type TaggedRuleKey = Exclude<keyof TaggedInChatsSettings, "enabled">;
type StartedRuleKey = Exclude<keyof StartedByMeSettings, "enabled">;

interface RuleDescriptor<K extends string> {
  key: K;
  label: string;
  description: string;
  icon: LucideIcon;
}

const TAGGED_RULES: readonly RuleDescriptor<TaggedRuleKey>[] = [
  {
    key: "direct_mention",
    label: "Mentioned me (@handle)",
    description: "Someone or an agent explicitly tags your handle or display name in a chat.",
    icon: AtSign,
  },
  {
    key: "everyone_mention",
    label: "Mentioned @all",
    description: "Someone tags @all in a chat room you participate in.",
    icon: Users,
  },
  {
    key: "direct_message",
    label: "Direct messages",
    description: "New messages sent in 1:1 chats with other users.",
    icon: MessageSquare,
  },
];

const STARTED_BY_ME_RULES: readonly RuleDescriptor<StartedRuleKey>[] = [
  {
    key: "need_answer",
    label: "Need answer",
    description: "An agent paused and asked a question that needs your response.",
    icon: HelpCircle,
  },
  {
    key: "finished",
    label: "Finished",
    description: "An agent run you started completed normally.",
    icon: CheckCircle2,
  },
  {
    key: "failed",
    label: "Failed",
    description: "An agent run ended with an error or aborted unexpectedly.",
    icon: CircleAlert,
  },
  {
    key: "waiting_on_unlock",
    label: "Waiting on secret unlock",
    description: "A run is paused until you unlock a required secret lease.",
    icon: Lock,
  },
  {
    key: "goal_closed",
    label: "Goal met or given up",
    description: "A conversation goal was closed as met or knowingly given up.",
    icon: Flag,
  },
  {
    key: "reported",
    label: "Interim progress report",
    description: "An agent sent a progress update mid-run via the Report tool.",
    icon: Sparkles,
  },
];

function ChannelToggle({
  active,
  disabled,
  icon: Icon,
  label,
  onClick,
}: {
  active: boolean;
  disabled: boolean;
  icon: LucideIcon;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={active}
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        "focus-visible:ring-ring/50 inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs transition-colors outline-none focus-visible:ring-2",
        disabled
          ? "border-border/50 text-muted-foreground/40 cursor-not-allowed opacity-50"
          : active
            ? "border-foreground/20 bg-accent text-foreground cursor-pointer font-medium"
            : "border-border text-muted-foreground hover:text-foreground hover:bg-muted/40 cursor-pointer",
      )}
    >
      <Icon strokeWidth={1.5} className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="hidden sm:inline">{label.split(" ")[0]}</span>
    </button>
  );
}

function RuleRow({
  icon: Icon,
  label,
  description,
  rule,
  groupEnabled,
  desktopMaster,
  soundMaster,
  dataRule,
  onChange,
}: {
  icon: LucideIcon;
  label: string;
  description: string;
  rule: NotificationRule;
  groupEnabled: boolean;
  desktopMaster: boolean;
  soundMaster: boolean;
  dataRule: string;
  onChange: (next: NotificationRule) => void;
}) {
  const effectiveEnabled = groupEnabled && rule.enabled;
  return (
    <li
      data-slot="notification-rule-row"
      data-rule={dataRule}
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-opacity",
        !groupEnabled && "opacity-55",
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <Icon
          strokeWidth={1.5}
          aria-hidden="true"
          className="text-muted-foreground mt-0.5 size-4 shrink-0"
        />
        <div className="min-w-0">
          <div className="text-sm font-medium">{label}</div>
          <p className="text-muted-foreground text-xs leading-relaxed">{description}</p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <ChannelToggle
          active={rule.desktop}
          disabled={!effectiveEnabled || !desktopMaster}
          icon={Bell}
          label={`Desktop notification for ${label}`}
          onClick={() => onChange({ ...rule, desktop: !rule.desktop })}
        />
        <ChannelToggle
          active={rule.sound}
          disabled={!effectiveEnabled || !soundMaster}
          icon={Volume2}
          label={`Sound chime for ${label}`}
          onClick={() => onChange({ ...rule, sound: !rule.sound })}
        />
        <Switch
          disabled={!groupEnabled}
          aria-label={`Enable ${label} notifications`}
          checked={rule.enabled}
          onCheckedChange={(checked) => onChange({ ...rule, enabled: checked })}
        />
      </div>
    </li>
  );
}

function settingsEqual(a: NotificationSettings, b: NotificationSettings): boolean {
  return (
    JSON.stringify({ ...a, muted_until: null }) === JSON.stringify({ ...b, muted_until: null })
  );
}

export function NotificationsSettings() {
  const {
    settings,
    isMuted,
    mutedUntil,
    permission,
    updateSettings,
    setMutedFor,
    requestPermission,
  } = useNotifications();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const atDefaults = settingsEqual(settings, defaultNotificationSettings()) && !isMuted;

  async function save(next: NotificationSettings, feedback?: string) {
    setError(null);
    try {
      await updateSettings(next);
      if (feedback) setNotice(feedback);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save notification settings.");
    }
  }

  function updateTaggedRule(key: TaggedRuleKey, nextRule: NotificationRule) {
    void save({
      ...settings,
      tagged_in_chats: {
        ...settings.tagged_in_chats,
        [key]: nextRule,
      },
    });
  }

  function updateStartedRule(key: StartedRuleKey, nextRule: NotificationRule) {
    void save({
      ...settings,
      started_by_me: {
        ...settings.started_by_me,
        [key]: nextRule,
      },
    });
  }

  async function handleDesktopToggle(checked: boolean) {
    if (checked && permission === "default") {
      await requestPermission();
    }
    await save({ ...settings, desktop_enabled: checked });
  }

  async function handleReset() {
    await save(defaultNotificationSettings(), "Notification settings reset to defaults.");
  }

  return (
    <SettingsSection
      title="Notifications"
      description="Choose what lands in your notifications inbox, when desktop banners or chimes fire, and which chats you follow. Saved to your user profile on this server."
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-slot="notifications-reset"
          disabled={atDefaults}
          disabledReason="All notification settings are already at their defaults."
          onClick={() => void handleReset()}
        >
          <RotateCcw className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
          Reset defaults
        </Button>
      }
    >
      <div className="space-y-6">
        {/* Do Not Disturb status banner if active */}
        {isMuted && mutedUntil && (
          <div className="border-border bg-muted/40 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3">
            <div className="flex items-center gap-2.5">
              <BellOff strokeWidth={1.5} className="size-4 text-amber-500" aria-hidden="true" />
              <div className="text-xs">
                <span className="text-foreground font-medium">Do Not Disturb is on.</span>{" "}
                <span className="text-muted-foreground">
                  Desktop alerts and chimes are paused until{" "}
                  {new Date(mutedUntil).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                  .
                </span>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void setMutedFor(null)}
            >
              Resume now
            </Button>
          </div>
        )}

        {/* Global delivery controls */}
        <div
          data-slot="notifications-delivery"
          className="divide-border overflow-hidden rounded-xl border divide-y"
        >
          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">Desktop notifications</div>
              <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                Show browser / OS alerts when a matching notification arrives while you’re away.
                {permission === "denied"
                  ? " Browser desktop notifications are blocked in site settings."
                  : permission === "unsupported"
                    ? " This browser does not support desktop notifications."
                    : ""}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {settings.desktop_enabled && permission === "default" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void requestPermission()}
                >
                  Allow in browser
                </Button>
              )}
              <Switch
                data-slot="notifications-desktop-switch"
                aria-label="Desktop notifications"
                checked={settings.desktop_enabled}
                onCheckedChange={(checked) => void handleDesktopToggle(checked)}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">Notification sound</div>
              <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                Play a subtle wooden double-tap when enabled rules trigger.
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => playChime()}>
                <Volume2 className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
                Preview
              </Button>
              <Switch
                data-slot="notifications-sound-switch"
                aria-label="Notification sound"
                checked={settings.sound_enabled}
                onCheckedChange={(checked) => void save({ ...settings, sound_enabled: checked })}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">Mute active chat while viewing</div>
              <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                Suppress desktop banners and chimes for the exact conversation currently open and
                visible in this window.
              </p>
            </div>
            <Switch
              data-slot="notifications-suppress-active-switch"
              aria-label="Mute active chat while viewing"
              checked={settings.suppress_active_thread}
              onCheckedChange={(checked) =>
                void save({ ...settings, suppress_active_thread: checked })
              }
            />
          </div>
        </div>

        {/* Group 1: Tagged me in chats */}
        <div data-slot="notifications-group-tagged" className="overflow-hidden rounded-xl border">
          <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
            <div className="min-w-0">
              <div className="text-sm font-medium">Tagged me in chats</div>
              <p className="text-muted-foreground mt-0.5 text-xs">
                Mentions and direct messages from people or agents in shared chats.
              </p>
            </div>
            <Switch
              data-slot="notifications-tagged-master"
              aria-label="Enable Tagged me in chats notifications"
              checked={settings.tagged_in_chats.enabled}
              onCheckedChange={(checked) =>
                void save({
                  ...settings,
                  tagged_in_chats: { ...settings.tagged_in_chats, enabled: checked },
                })
              }
            />
          </div>
          <ul className="divide-y">
            {TAGGED_RULES.map((item) => (
              <RuleRow
                key={item.key}
                icon={item.icon}
                label={item.label}
                description={item.description}
                rule={settings.tagged_in_chats[item.key]}
                groupEnabled={settings.tagged_in_chats.enabled}
                desktopMaster={settings.desktop_enabled}
                soundMaster={settings.sound_enabled}
                dataRule={`tagged.${item.key}`}
                onChange={(nextRule) => updateTaggedRule(item.key, nextRule)}
              />
            ))}
          </ul>
        </div>

        {/* Group 2: Started by me chats */}
        <div data-slot="notifications-group-started" className="overflow-hidden rounded-xl border">
          <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
            <div className="min-w-0">
              <div className="text-sm font-medium">Started by me chats</div>
              <p className="text-muted-foreground mt-0.5 text-xs">
                Updates for agent runs you started, plus any chat you explicitly watch using the
                bell icon in the chat header.
              </p>
            </div>
            <Switch
              data-slot="notifications-started-master"
              aria-label="Enable Started by me chats notifications"
              checked={settings.started_by_me.enabled}
              onCheckedChange={(checked) =>
                void save({
                  ...settings,
                  started_by_me: { ...settings.started_by_me, enabled: checked },
                })
              }
            />
          </div>
          <ul className="divide-y">
            {STARTED_BY_ME_RULES.map((item) => (
              <RuleRow
                key={item.key}
                icon={item.icon}
                label={item.label}
                description={item.description}
                rule={settings.started_by_me[item.key]}
                groupEnabled={settings.started_by_me.enabled}
                desktopMaster={settings.desktop_enabled}
                soundMaster={settings.sound_enabled}
                dataRule={`started.${item.key}`}
                onChange={(nextRule) => updateStartedRule(item.key, nextRule)}
              />
            ))}
          </ul>
        </div>
      </div>

      <NotificationPopover
        notice={notice}
        error={error}
        onDismissNotice={() => setNotice(null)}
        onDismissError={() => setError(null)}
      />
    </SettingsSection>
  );
}
