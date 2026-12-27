import { useSyncExternalStore } from "react";

import { DEFAULT_HIDDEN_EVENT_TYPES } from "./app-chat-transcript";

export type TranscriptEventCategoryId = "turns" | "agents" | "tasks" | "knowledge" | "other";
export type EventDisplayMode = "visible" | "compacted" | "hidden";

export interface TranscriptEventOption {
  type: string;
  label: string;
  description: string;
  defaultMode: EventDisplayMode;
}

export interface TranscriptEventCategory {
  id: TranscriptEventCategoryId;
  label: string;
  description: string;
  events: readonly TranscriptEventOption[];
}

export const TRANSCRIPT_EVENT_CATEGORIES: readonly TranscriptEventCategory[] = [
  {
    id: "turns",
    label: "Turns & execution",
    description: "Turn boundaries, tool calls, and model reasoning steps.",
    events: [
      {
        type: "turn.started",
        label: "Turn started",
        description: "Timestamp header at the start of a detached turn.",
        defaultMode: "compacted",
      },
      {
        type: "tool.call",
        label: "Tool calls",
        description: "Shell commands, PyCode/TsCode cells, file reads, and edits.",
        defaultMode: "compacted",
      },
      {
        type: "thinking",
        label: "Thinking",
        description: "Model reasoning blocks recorded during a turn.",
        defaultMode: "compacted",
      },
    ],
  },
  {
    id: "agents",
    label: "Agents",
    description: "Sub-agent launches and agent lifecycle changes.",
    events: [
      {
        type: "agent.started",
        label: "Agent started",
        description: "Clickable row when a child agent run is launched.",
        defaultMode: "compacted",
      },
      {
        type: "agent.created",
        label: "Agent created",
        description: "A new agent definition was created.",
        defaultMode: "compacted",
      },
      {
        type: "agent.updated",
        label: "Agent updated",
        description: "An existing agent definition was modified.",
        defaultMode: "hidden",
      },
      {
        type: "agent.stopped",
        label: "Agent stopped",
        description: "A running agent was stopped.",
        defaultMode: "hidden",
      },
      {
        type: "agent.deleted",
        label: "Agent deleted",
        description: "An agent definition was removed.",
        defaultMode: "compacted",
      },
    ],
  },
  {
    id: "tasks",
    label: "Tasks",
    description: "Task creation, status changes, and deletions.",
    events: [
      {
        type: "task.created",
        label: "Task created",
        description: "A new task was filed.",
        defaultMode: "compacted",
      },
      {
        type: "task.updated",
        label: "Task updated",
        description: "Task details or assignment changed.",
        defaultMode: "compacted",
      },
      {
        type: "task.completed",
        label: "Task completed",
        description: "A task was marked complete.",
        defaultMode: "compacted",
      },
      {
        type: "task.gave_up",
        label: "Task given up",
        description: "An agent gave up on a task.",
        defaultMode: "compacted",
      },
      {
        type: "task.archived",
        label: "Task archived",
        description: "A task was archived.",
        defaultMode: "compacted",
      },
      {
        type: "task.reopened",
        label: "Task reopened",
        description: "A closed task was reopened.",
        defaultMode: "compacted",
      },
      {
        type: "task.deleted",
        label: "Task deleted",
        description: "A task was deleted.",
        defaultMode: "compacted",
      },
    ],
  },
  {
    id: "knowledge",
    label: "Knowledge",
    description: "Knowledge base and note mutations.",
    events: [
      {
        type: "knowledge.created",
        label: "Knowledge added",
        description: "A knowledge note was created.",
        defaultMode: "compacted",
      },
      {
        type: "knowledge.updated",
        label: "Knowledge updated",
        description: "A knowledge note was edited.",
        defaultMode: "compacted",
      },
      {
        type: "knowledge.deleted",
        label: "Knowledge deleted",
        description: "A knowledge note was deleted.",
        defaultMode: "compacted",
      },
      {
        type: "knowledge.base_created",
        label: "Knowledge base created",
        description: "A new knowledge base was created.",
        defaultMode: "compacted",
      },
      {
        type: "knowledge.base_deleted",
        label: "Knowledge base deleted",
        description: "A knowledge base was deleted.",
        defaultMode: "compacted",
      },
    ],
  },
  {
    id: "other",
    label: "Waits & workflows",
    description: "Background awaits and workflow lifecycle events.",
    events: [
      {
        type: "await.registered",
        label: "Waiting (await registered)",
        description: "Registered an await on an event or timer.",
        defaultMode: "compacted",
      },
      {
        type: "workflow.started",
        label: "Workflow started",
        description: "A workflow run was started.",
        defaultMode: "compacted",
      },
      {
        type: "workflow.created",
        label: "Workflow created",
        description: "A new workflow was created.",
        defaultMode: "compacted",
      },
      {
        type: "workflow.enabled",
        label: "Workflow enabled",
        description: "A workflow was enabled.",
        defaultMode: "compacted",
      },
      {
        type: "workflow.disabled",
        label: "Workflow disabled",
        description: "A workflow was disabled.",
        defaultMode: "compacted",
      },
    ],
  },
];

export const ALL_TRANSCRIPT_EVENT_TYPES: readonly string[] = TRANSCRIPT_EVENT_CATEGORIES.flatMap(
  (category) => category.events.map((event) => event.type),
);

const DEFAULT_MODES_BY_TYPE = new Map<string, EventDisplayMode>(
  TRANSCRIPT_EVENT_CATEGORIES.flatMap((category) =>
    category.events.map((event) => [event.type, event.defaultMode] as const),
  ),
);

const DEFAULT_VISIBLE_PREFIXES: readonly string[] = [];

export function defaultEventMode(eventType: string): EventDisplayMode {
  const known = DEFAULT_MODES_BY_TYPE.get(eventType);
  if (known) return known;
  if ((DEFAULT_HIDDEN_EVENT_TYPES as readonly string[]).includes(eventType)) return "hidden";
  return DEFAULT_VISIBLE_PREFIXES.some((prefix) => eventType.startsWith(prefix))
    ? "visible"
    : "compacted";
}

export interface ChatPreferences {
  /** Non-default per-event display mode overrides (`visible`, `compacted`, or `hidden`). */
  eventModes: Record<string, EventDisplayMode>;
  /** Collapse platform notes (await-woken, ask-answered, goal-check) to a summary row by default. */
  compactPlatformNotes: boolean;
}

export const DEFAULT_CHAT_PREFERENCES: ChatPreferences = {
  eventModes: {},
  compactPlatformNotes: true,
};

export const LEGACY_CHAT_PREFERENCES_STORAGE_KEY = "adi.chat.preferences.v1";
export const CHAT_PREFERENCES_STORAGE_KEY = "adi.chat.preferences.v2";

function isEventDisplayMode(value: unknown): value is EventDisplayMode {
  return value === "visible" || value === "compacted" || value === "hidden";
}

function normalizeEventModes(raw: Record<string, unknown>): Record<string, EventDisplayMode> {
  const out: Record<string, EventDisplayMode> = {};
  if (raw.eventModes && typeof raw.eventModes === "object" && !Array.isArray(raw.eventModes)) {
    for (const [key, value] of Object.entries(raw.eventModes as Record<string, unknown>)) {
      const eventType = key.trim();
      if (!eventType || !isEventDisplayMode(value)) continue;
      if (value !== defaultEventMode(eventType)) out[eventType] = value;
    }
    return out;
  }
  // Migrate legacy v1 shape that only stored a `visibleEvents` array.
  if (Array.isArray(raw.visibleEvents)) {
    const visible = new Set(
      raw.visibleEvents
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    );
    for (const eventType of ALL_TRANSCRIPT_EVENT_TYPES) {
      const mode: EventDisplayMode = visible.has(eventType) ? "visible" : "compacted";
      if (mode !== defaultEventMode(eventType)) out[eventType] = mode;
    }
  }
  return out;
}

export function normalizeChatPreferences(raw: unknown): ChatPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      eventModes: {},
      compactPlatformNotes: DEFAULT_CHAT_PREFERENCES.compactPlatformNotes,
    };
  }
  const record = raw as Record<string, unknown>;
  return {
    eventModes: normalizeEventModes(record),
    compactPlatformNotes:
      typeof record.compactPlatformNotes === "boolean"
        ? record.compactPlatformNotes
        : DEFAULT_CHAT_PREFERENCES.compactPlatformNotes,
  };
}

export function eventDisplayMode(prefs: ChatPreferences, eventType: string): EventDisplayMode {
  return prefs.eventModes[eventType] ?? defaultEventMode(eventType);
}

export function categoryDisplayMode(
  prefs: ChatPreferences,
  categoryId: TranscriptEventCategoryId,
): EventDisplayMode | "mixed" {
  const category = TRANSCRIPT_EVENT_CATEGORIES.find((item) => item.id === categoryId);
  if (!category || !category.events.length) return "compacted";
  const first = eventDisplayMode(prefs, category.events[0].type);
  for (let index = 1; index < category.events.length; index += 1) {
    if (eventDisplayMode(prefs, category.events[index].type) !== first) return "mixed";
  }
  return first;
}

export function isDefaultEventModes(prefs: ChatPreferences): boolean {
  return Object.keys(prefs.eventModes).length === 0;
}

export function isDefaultChatPreferences(prefs: ChatPreferences): boolean {
  return (
    prefs.compactPlatformNotes === DEFAULT_CHAT_PREFERENCES.compactPlatformNotes &&
    isDefaultEventModes(prefs)
  );
}

/**
 * Returns optional `visible_events` / `hidden_events` rules to send to the backend when the user
 * has customized event modes, or an empty object when using defaults (so the server applies its
 * built-in defaults).
 */
export function foldEventRulesForRequest(prefs: ChatPreferences): {
  visible_events?: string[];
  hidden_events?: string[];
} {
  if (isDefaultEventModes(prefs)) return {};
  const knownSet = new Set(ALL_TRANSCRIPT_EVENT_TYPES);
  const allTypes = [
    ...ALL_TRANSCRIPT_EVENT_TYPES,
    ...DEFAULT_HIDDEN_EVENT_TYPES.filter((type) => !knownSet.has(type)),
    ...Object.keys(prefs.eventModes).filter(
      (type) =>
        !knownSet.has(type) && !(DEFAULT_HIDDEN_EVENT_TYPES as readonly string[]).includes(type),
    ),
  ];
  const visible: string[] = [];
  const hidden: string[] = [];
  for (const type of allTypes) {
    const mode = eventDisplayMode(prefs, type);
    if (mode === "visible") visible.push(type);
    else if (mode === "hidden") hidden.push(type);
  }
  return {
    visible_events: visible,
    ...(hidden.length ? { hidden_events: hidden } : {}),
  };
}

export function setEventMode(
  prefs: ChatPreferences,
  eventType: string,
  mode: EventDisplayMode,
): ChatPreferences {
  const next = { ...prefs.eventModes };
  if (mode === defaultEventMode(eventType)) delete next[eventType];
  else next[eventType] = mode;
  return { ...prefs, eventModes: next };
}

export function setCategoryMode(
  prefs: ChatPreferences,
  categoryId: TranscriptEventCategoryId,
  mode: EventDisplayMode,
): ChatPreferences {
  const category = TRANSCRIPT_EVENT_CATEGORIES.find((item) => item.id === categoryId);
  if (!category) return prefs;
  const next = { ...prefs.eventModes };
  for (const event of category.events) {
    if (mode === defaultEventMode(event.type)) delete next[event.type];
    else next[event.type] = mode;
  }
  return { ...prefs, eventModes: next };
}

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cachedSnapshot: ChatPreferences = DEFAULT_CHAT_PREFERENCES;
let storageBound = false;

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function ensureStorageListener() {
  if (
    storageBound ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  )
    return;
  storageBound = true;
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === CHAT_PREFERENCES_STORAGE_KEY) {
      cachedRaw = undefined;
      notify();
    }
  });
}

export function readChatPreferences(): ChatPreferences {
  const store = storage();
  if (!store) return DEFAULT_CHAT_PREFERENCES;
  let raw: string | null;
  try {
    raw = store.getItem(CHAT_PREFERENCES_STORAGE_KEY);
    // On upgrade from v1, reset stored event overrides so all timeline events adopt the new
    // all-compacted defaults while preserving unrelated preferences like compactPlatformNotes.
    if (raw === null) {
      const legacyRaw = store.getItem(LEGACY_CHAT_PREFERENCES_STORAGE_KEY);
      if (legacyRaw !== null) {
        store.removeItem(LEGACY_CHAT_PREFERENCES_STORAGE_KEY);
        let compactPlatformNotes = DEFAULT_CHAT_PREFERENCES.compactPlatformNotes;
        try {
          const parsed: unknown = JSON.parse(legacyRaw);
          if (
            parsed &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            typeof (parsed as Record<string, unknown>).compactPlatformNotes === "boolean"
          ) {
            compactPlatformNotes = (parsed as Record<string, unknown>)
              .compactPlatformNotes as boolean;
          }
        } catch {
          // Ignore malformed legacy payload.
        }
        const migrated: ChatPreferences = { eventModes: {}, compactPlatformNotes };
        if (!isDefaultChatPreferences(migrated)) {
          raw = JSON.stringify(migrated);
          store.setItem(CHAT_PREFERENCES_STORAGE_KEY, raw);
        }
        cachedRaw = raw;
        cachedSnapshot = isDefaultChatPreferences(migrated) ? DEFAULT_CHAT_PREFERENCES : migrated;
        return cachedSnapshot;
      }
    }
  } catch {
    return DEFAULT_CHAT_PREFERENCES;
  }
  if (raw === cachedRaw) return cachedSnapshot;
  cachedRaw = raw;
  if (!raw) {
    cachedSnapshot = DEFAULT_CHAT_PREFERENCES;
    return cachedSnapshot;
  }
  try {
    cachedSnapshot = normalizeChatPreferences(JSON.parse(raw));
  } catch {
    cachedSnapshot = DEFAULT_CHAT_PREFERENCES;
  }
  return cachedSnapshot;
}

export function writeChatPreferences(next: ChatPreferences): ChatPreferences {
  const normalized = normalizeChatPreferences(next);
  const store = storage();
  if (store) {
    try {
      store.removeItem(LEGACY_CHAT_PREFERENCES_STORAGE_KEY);
      if (isDefaultChatPreferences(normalized)) {
        store.removeItem(CHAT_PREFERENCES_STORAGE_KEY);
        cachedRaw = null;
        cachedSnapshot = DEFAULT_CHAT_PREFERENCES;
      } else {
        const serialized = JSON.stringify(normalized);
        store.setItem(CHAT_PREFERENCES_STORAGE_KEY, serialized);
        cachedRaw = serialized;
        cachedSnapshot = normalized;
      }
    } catch {
      cachedSnapshot = normalized;
    }
  } else {
    cachedSnapshot = normalized;
  }
  notify();
  return cachedSnapshot;
}

export function resetChatPreferences(): ChatPreferences {
  return writeChatPreferences(DEFAULT_CHAT_PREFERENCES);
}

function subscribe(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useChatPreferences(): [
  ChatPreferences,
  (next: ChatPreferences | ((current: ChatPreferences) => ChatPreferences)) => void,
] {
  const prefs = useSyncExternalStore(
    subscribe,
    readChatPreferences,
    () => DEFAULT_CHAT_PREFERENCES,
  );
  const update = (next: ChatPreferences | ((current: ChatPreferences) => ChatPreferences)) => {
    const resolved = typeof next === "function" ? next(readChatPreferences()) : next;
    writeChatPreferences(resolved);
  };
  return [prefs, update];
}
