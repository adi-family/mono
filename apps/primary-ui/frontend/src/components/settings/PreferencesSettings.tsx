import { useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  Bell,
  BookOpen,
  Bot,
  Brain,
  ChevronRight,
  CircleCheck,
  CircleX,
  ListTree,
  Monitor,
  Moon,
  Play,
  RotateCcw,
  Square,
  Sun,
  Timer,
  Trash2,
  Workflow,
  Wrench,
  type LucideIcon,
} from "lucide-react";

import { Link } from "react-router-dom";

import { Button, SettingsSection, Switch } from "@design-system/ui";

import { chatQueryKeys } from "../../lib/app-chat-queries";
import {
  isDefaultGifPreferences,
  resetGifPreferences,
  useGifPreferences,
} from "../../lib/gif-preferences";
import { useTheme, type ThemePreference } from "../../lib/theme";
import { GifSettingsSection } from "./GifSettingsSection";
import {
  categoryDisplayMode,
  eventDisplayMode,
  isDefaultChatPreferences,
  resetChatPreferences,
  setCategoryMode,
  setEventMode,
  TRANSCRIPT_EVENT_CATEGORIES,
  useChatPreferences,
  type EventDisplayMode,
  type TranscriptEventCategoryId,
} from "../../lib/chat-preferences";

const EVENT_ICONS: Record<string, LucideIcon> = {
  "turn.started": Play,
  "tool.call": Wrench,
  thinking: Brain,
  "agent.started": Bot,
  "agent.created": Bot,
  "agent.updated": Bot,
  "agent.stopped": Square,
  "agent.deleted": Trash2,
  "task.created": ListTree,
  "task.updated": ListTree,
  "task.completed": CircleCheck,
  "task.gave_up": CircleX,
  "task.archived": Archive,
  "task.reopened": RotateCcw,
  "task.deleted": Trash2,
  "knowledge.created": BookOpen,
  "knowledge.updated": BookOpen,
  "knowledge.deleted": Trash2,
  "knowledge.base_created": BookOpen,
  "knowledge.base_deleted": Trash2,
  "await.registered": Timer,
  "workflow.started": Workflow,
  "workflow.created": Workflow,
  "workflow.enabled": Workflow,
  "workflow.disabled": Workflow,
};

const THEME_OPTIONS: readonly { value: ThemePreference; label: string; icon: LucideIcon }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

const MODE_OPTIONS: readonly { value: EventDisplayMode; label: string }[] = [
  { value: "visible", label: "Visible" },
  { value: "compacted", label: "Compacted" },
  { value: "hidden", label: "Hidden" },
];

function ModePicker({
  value,
  label,
  slot,
  dataAttr,
  onChange,
}: {
  value: EventDisplayMode | "mixed";
  label: string;
  slot: string;
  dataAttr: Record<string, string>;
  onChange: (mode: EventDisplayMode) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      data-slot={slot}
      data-value={value}
      {...dataAttr}
      className="bg-muted inline-flex shrink-0 items-center rounded-lg p-0.5 text-xs"
    >
      {MODE_OPTIONS.map((option) => {
        const active = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            data-mode={option.value}
            onClick={() => onChange(option.value)}
            className={`focus-visible:ring-ring/50 cursor-pointer rounded-md px-2 py-1 transition-colors outline-none focus-visible:ring-2 ${
              active
                ? "bg-background text-foreground font-medium shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function categorySummary(counts: Record<EventDisplayMode, number>): string {
  const parts: string[] = [];
  if (counts.visible) parts.push(`${counts.visible} visible`);
  if (counts.compacted) parts.push(`${counts.compacted} compacted`);
  if (counts.hidden) parts.push(`${counts.hidden} hidden`);
  return parts.join(" · ");
}

export function PreferencesSettings() {
  const [prefs, setPrefs] = useChatPreferences();
  const [gifPrefs] = useGifPreferences();
  const { preference: themePreference, setPreference: setThemePreference } = useTheme();
  const queryClient = useQueryClient();
  const atDefaults =
    isDefaultChatPreferences(prefs) &&
    isDefaultGifPreferences(gifPrefs) &&
    themePreference === "system";

  function invalidateChat() {
    void queryClient.invalidateQueries({ queryKey: chatQueryKeys.all });
  }

  function handleCompactNotesChange(checked: boolean) {
    setPrefs((current) => ({ ...current, compactPlatformNotes: checked }));
  }

  function handleEventModeChange(eventType: string, mode: EventDisplayMode) {
    setPrefs((current) => setEventMode(current, eventType, mode));
    invalidateChat();
  }

  function handleCategoryModeChange(categoryId: TranscriptEventCategoryId, mode: EventDisplayMode) {
    setPrefs((current) => setCategoryMode(current, categoryId, mode));
    invalidateChat();
  }

  function handleReset() {
    resetChatPreferences();
    resetGifPreferences();
    setThemePreference("system");
    invalidateChat();
  }

  return (
    <SettingsSection
      title="Preferences"
      description="Control appearance and how events and system messages are displayed in the chat transcript. Saved in this browser."
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-slot="preferences-reset"
          disabled={atDefaults}
          disabledReason="All preferences are already set to their defaults."
          onClick={handleReset}
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          Reset defaults
        </Button>
      }
    >
      <div className="space-y-6">
        <div data-slot="preferences-theme" className="rounded-xl border px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-sm font-medium">Appearance</div>
              <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                Choose a light or dark theme, or follow your system appearance.
              </p>
            </div>
            <div
              role="radiogroup"
              aria-label="Theme"
              data-slot="preferences-theme-picker"
              data-value={themePreference}
              className="bg-muted inline-flex shrink-0 items-center rounded-lg p-0.5 text-xs"
            >
              {THEME_OPTIONS.map((option) => {
                const Icon = option.icon;
                const active = themePreference === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-theme-option={option.value}
                    onClick={() => setThemePreference(option.value)}
                    className={`focus-visible:ring-ring/50 flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 transition-colors outline-none focus-visible:ring-2 ${
                      active
                        ? "bg-background text-foreground font-medium shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div data-slot="preferences-notifications" className="rounded-xl border px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 items-start gap-2.5">
              <Bell
                strokeWidth={1.5}
                className="text-muted-foreground mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <div className="text-sm font-medium">Notifications</div>
                <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                  Configure alerts for chat mentions, finished runs, and unanswered agent questions.
                </p>
              </div>
            </div>
            <Button asChild variant="outline" size="sm">
              <Link to="/settings/notifications">
                Manage
                <ChevronRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </div>

        <div data-slot="preferences-platform-notes" className="rounded-xl border px-4 py-3.5">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="text-sm font-medium">Compact platform notes</div>
              <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                Collapse await wake-ups, answered questions, and goal checks into a single summary
                row by default. Click any row in chat to expand its details.
              </p>
            </div>
            <Switch
              data-slot="preferences-compact-notes-switch"
              aria-label="Compact platform notes"
              checked={prefs.compactPlatformNotes}
              onCheckedChange={handleCompactNotesChange}
            />
          </div>
        </div>

        <GifSettingsSection />

        <div data-slot="preferences-compaction" className="space-y-4">
          <div>
            <h4 className="text-sm font-medium">Timeline events</h4>
            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
              Choose whether each event stays visible as its own timeline row, compacts into the
              surrounding actions group, or is hidden completely.
            </p>
          </div>

          <div className="space-y-3">
            {TRANSCRIPT_EVENT_CATEGORIES.map((category) => {
              const counts: Record<EventDisplayMode, number> = {
                visible: 0,
                compacted: 0,
                hidden: 0,
              };
              for (const item of category.events) {
                counts[eventDisplayMode(prefs, item.type)] += 1;
              }
              const groupMode = categoryDisplayMode(prefs, category.id);
              return (
                <div
                  key={category.id}
                  data-slot="preferences-event-category"
                  data-category={category.id}
                  className="overflow-hidden rounded-xl border"
                >
                  <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="text-sm font-medium">{category.label}</span>
                        <span className="text-muted-foreground text-xs tabular-nums">
                          {categorySummary(counts)}
                        </span>
                      </div>
                      <p className="text-muted-foreground mt-0.5 text-xs">{category.description}</p>
                    </div>
                    <ModePicker
                      value={groupMode}
                      label={`Display mode for all ${category.label.toLowerCase()} events`}
                      slot="preferences-category-mode"
                      dataAttr={{ "data-category": category.id }}
                      onChange={(mode) => handleCategoryModeChange(category.id, mode)}
                    />
                  </div>
                  <ul className="divide-y">
                    {category.events.map((item) => {
                      const Icon = EVENT_ICONS[item.type] ?? ListTree;
                      const mode = eventDisplayMode(prefs, item.type);
                      return (
                        <li
                          key={item.type}
                          data-slot="preferences-event-row"
                          data-event-type={item.type}
                          className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
                        >
                          <div className="flex min-w-0 flex-1 items-start gap-2.5">
                            <Icon
                              aria-hidden="true"
                              className="text-muted-foreground mt-0.5 size-4 shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                <span className="text-sm">{item.label}</span>
                                <code className="text-muted-foreground font-mono text-[11px]">
                                  {item.type}
                                </code>
                              </div>
                              <p className="text-muted-foreground text-xs">{item.description}</p>
                            </div>
                          </div>
                          <ModePicker
                            value={mode}
                            label={`${item.label} (${item.type})`}
                            slot="preferences-event-mode"
                            dataAttr={{ "data-event-type": item.type }}
                            onChange={(nextMode) => handleEventModeChange(item.type, nextMode)}
                          />
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </SettingsSection>
  );
}
