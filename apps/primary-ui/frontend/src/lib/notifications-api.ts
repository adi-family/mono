import { formatAdiRefsAsText } from "./adi-refs";
import { appApiBase } from "./app-api";
import type { AgentAsk, Conversation } from "./app-chat/types";

export interface NotificationRule {
  enabled: boolean;
  desktop: boolean;
  sound: boolean;
}

export interface TaggedInChatsSettings {
  enabled: boolean;
  direct_mention: NotificationRule;
  everyone_mention: NotificationRule;
  direct_message: NotificationRule;
}

export interface StartedByMeSettings {
  enabled: boolean;
  need_answer: NotificationRule;
  finished: NotificationRule;
  failed: NotificationRule;
  waiting_on_unlock: NotificationRule;
  goal_closed: NotificationRule;
  reported: NotificationRule;
}

export interface NotificationSettings {
  desktop_enabled: boolean;
  sound_enabled: boolean;
  suppress_active_thread: boolean;
  muted_until?: number | null;
  tagged_in_chats: TaggedInChatsSettings;
  started_by_me: StartedByMeSettings;
}

export type NotificationCategory = "tagged_in_chats" | "started_by_me";

export type NotificationKind =
  | "direct_mention"
  | "everyone_mention"
  | "direct_message"
  | "need_answer"
  | "finished"
  | "failed"
  | "waiting_on_unlock"
  | "goal_closed"
  | "reported";

export type NotificationTier = "blocking" | "error" | "outcome";

export interface NotificationItem {
  id: string;
  category: NotificationCategory;
  kind: NotificationKind;
  tier: NotificationTier;
  title: string;
  body: string;
  href: string;
  agent?: string;
  run_id?: string;
  room_id?: string;
  room_title?: string;
  sender_label?: string;
  conversation_title?: string;
  created_at: number;
  read: boolean;
  resolved: boolean;
  snoozed_until?: number | null;
  desktop: boolean;
  sound: boolean;
  ask?: AgentAsk;
  /** Paired fleet machine petname, omitted for this machine. */
  source?: string;
}

export interface NotificationsState {
  items: NotificationItem[];
  unread_count: number;
  attention_count: number;
  settings: NotificationSettings;
  watched_threads: string[];
  muted_threads: string[];
  server_now: number;
}

export type NotificationAckAction =
  "read" | "unread" | "dismiss" | "snooze" | "watch" | "unwatch" | "mute" | "unmute";

export interface NotificationAckPayload {
  action: NotificationAckAction;
  id?: string;
  ids?: string[];
  snooze_ms?: number;
  thread_key?: string;
}

export function loudRule(): NotificationRule {
  return { enabled: true, desktop: true, sound: true };
}

export function quietDesktopRule(): NotificationRule {
  return { enabled: true, desktop: true, sound: false };
}

export function inboxOnlyRule(): NotificationRule {
  return { enabled: true, desktop: false, sound: false };
}

export function defaultNotificationSettings(): NotificationSettings {
  return {
    desktop_enabled: true,
    sound_enabled: true,
    suppress_active_thread: true,
    muted_until: null,
    tagged_in_chats: {
      enabled: true,
      direct_mention: loudRule(),
      everyone_mention: quietDesktopRule(),
      direct_message: loudRule(),
    },
    started_by_me: {
      enabled: true,
      need_answer: loudRule(),
      finished: loudRule(),
      failed: loudRule(),
      waiting_on_unlock: loudRule(),
      goal_closed: inboxOnlyRule(),
      reported: inboxOnlyRule(),
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeRule(value: unknown, fallback: NotificationRule): NotificationRule {
  const obj = asRecord(value);
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : fallback.enabled,
    desktop: typeof obj.desktop === "boolean" ? obj.desktop : fallback.desktop,
    sound: typeof obj.sound === "boolean" ? obj.sound : fallback.sound,
  };
}

export function normalizeNotificationSettings(value: unknown): NotificationSettings {
  const def = defaultNotificationSettings();
  const obj = asRecord(value);
  const tagged = asRecord(obj.tagged_in_chats);
  const started = asRecord(obj.started_by_me);
  return {
    desktop_enabled:
      typeof obj.desktop_enabled === "boolean" ? obj.desktop_enabled : def.desktop_enabled,
    sound_enabled: typeof obj.sound_enabled === "boolean" ? obj.sound_enabled : def.sound_enabled,
    suppress_active_thread:
      typeof obj.suppress_active_thread === "boolean"
        ? obj.suppress_active_thread
        : def.suppress_active_thread,
    muted_until:
      typeof obj.muted_until === "number" && Number.isFinite(obj.muted_until)
        ? obj.muted_until
        : null,
    tagged_in_chats: {
      enabled: typeof tagged.enabled === "boolean" ? tagged.enabled : def.tagged_in_chats.enabled,
      direct_mention: normalizeRule(tagged.direct_mention, def.tagged_in_chats.direct_mention),
      everyone_mention: normalizeRule(
        tagged.everyone_mention,
        def.tagged_in_chats.everyone_mention,
      ),
      direct_message: normalizeRule(tagged.direct_message, def.tagged_in_chats.direct_message),
    },
    started_by_me: {
      enabled: typeof started.enabled === "boolean" ? started.enabled : def.started_by_me.enabled,
      need_answer: normalizeRule(started.need_answer, def.started_by_me.need_answer),
      finished: normalizeRule(started.finished, def.started_by_me.finished),
      failed: normalizeRule(started.failed, def.started_by_me.failed),
      waiting_on_unlock: normalizeRule(
        started.waiting_on_unlock,
        def.started_by_me.waiting_on_unlock,
      ),
      goal_closed: normalizeRule(started.goal_closed, def.started_by_me.goal_closed),
      reported: normalizeRule(started.reported, def.started_by_me.reported),
    },
  };
}

function withNodeQuery(href: string, source?: string): string {
  if (!source) return href;
  const separator = href.includes("?") ? "&" : "?";
  return `${href}${separator}node=${encodeURIComponent(source)}`;
}

function normalizeAsk(raw: unknown): AgentAsk | undefined {
  const obj = asRecord(raw);
  if (typeof obj.id !== "string" || !obj.id) return undefined;
  const questions = Array.isArray(obj.questions)
    ? obj.questions.map((entry) => {
        const q = asRecord(entry);
        return {
          header: typeof q.header === "string" ? q.header : "",
          question: typeof q.question === "string" ? q.question : "",
          options: Array.isArray(q.options)
            ? q.options.map((opt) => {
                const o = asRecord(opt);
                return {
                  label: typeof o.label === "string" ? o.label : "",
                  description: typeof o.description === "string" ? o.description : "",
                };
              })
            : [],
          multi_select: q.multi_select === true || q.multiSelect === true,
        };
      })
    : [];
  return {
    id: obj.id,
    asked_at: typeof obj.asked_at === "number" ? obj.asked_at : 0,
    note: typeof obj.note === "string" ? obj.note : "",
    questions,
    deadline: typeof obj.deadline === "number" ? obj.deadline : null,
    headline: typeof obj.headline === "string" ? obj.headline : "",
  };
}

export function normalizeNotificationsState(raw: unknown, source?: string): NotificationsState {
  const obj = asRecord(raw);
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const items: NotificationItem[] = [];
  for (const entry of rawItems) {
    const item = asRecord(entry);
    if (typeof item.id !== "string" || !item.id) continue;
    const baseHref = typeof item.href === "string" && item.href ? item.href : "/chats";
    items.push({
      id: item.id,
      category: item.category === "tagged_in_chats" ? "tagged_in_chats" : "started_by_me",
      kind: (typeof item.kind === "string" ? item.kind : "finished") as NotificationKind,
      tier: item.tier === "blocking" || item.tier === "error" ? item.tier : "outcome",
      title: typeof item.title === "string" ? item.title : "",
      body: typeof item.body === "string" ? item.body : "",
      href: withNodeQuery(baseHref, source),
      agent: typeof item.agent === "string" ? item.agent : undefined,
      run_id: typeof item.run_id === "string" ? item.run_id : undefined,
      room_id: typeof item.room_id === "string" ? item.room_id : undefined,
      room_title: typeof item.room_title === "string" ? item.room_title : undefined,
      sender_label: typeof item.sender_label === "string" ? item.sender_label : undefined,
      conversation_title:
        typeof item.conversation_title === "string"
          ? formatAdiRefsAsText(item.conversation_title).trim().replace(/\s+/g, " ") || undefined
          : undefined,
      created_at: typeof item.created_at === "number" ? item.created_at : 0,
      read: item.read === true,
      resolved: item.resolved === true,
      snoozed_until: typeof item.snoozed_until === "number" ? item.snoozed_until : null,
      desktop: item.desktop === true,
      sound: item.sound === true,
      ask: normalizeAsk(item.ask),
      ...(source ? { source } : {}),
    });
  }
  const watched = Array.isArray(obj.watched_threads)
    ? obj.watched_threads.filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];
  const muted = Array.isArray(obj.muted_threads)
    ? obj.muted_threads.filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];
  return {
    items,
    unread_count:
      typeof obj.unread_count === "number"
        ? obj.unread_count
        : items.filter((i) => !i.read && !i.snoozed_until).length,
    attention_count:
      typeof obj.attention_count === "number"
        ? obj.attention_count
        : items.filter(
            (i) => !i.read && !i.snoozed_until && (i.tier === "blocking" || i.tier === "error"),
          ).length,
    settings: normalizeNotificationSettings(obj.settings),
    watched_threads: watched,
    muted_threads: muted,
    server_now: typeof obj.server_now === "number" ? obj.server_now : Date.now(),
  };
}

export function notificationKey(item: Pick<NotificationItem, "id" | "source">): string {
  return item.source ? `${item.source}::${item.id}` : item.id;
}

export function threadWatchKey(agent: string, runId: string): string {
  return `${agent}:${runId}`;
}

/** Parse a human `launchedBy` string (`human`, `human@machine`, `human:user`, `human:user@machine`). */
export function parseHumanLauncher(launchedBy: string | null | undefined): {
  isHuman: boolean;
  user: string | null;
  machine: string | null;
} {
  const raw = launchedBy?.trim() ?? "";
  if (raw === "human") return { isHuman: true, user: null, machine: null };
  if (raw.startsWith("human@")) {
    const machine = raw.slice("human@".length) || null;
    return { isHuman: true, user: null, machine };
  }
  if (raw.startsWith("human:")) {
    const rest = raw.slice("human:".length);
    const atIdx = rest.indexOf("@");
    const user = (atIdx >= 0 ? rest.slice(0, atIdx) : rest) || null;
    const machine = atIdx >= 0 ? rest.slice(atIdx + 1) || null : null;
    return { isHuman: true, user, machine };
  }
  return { isHuman: false, user: null, machine: null };
}

/** Normalize a viewer profile id (`"local"` means this machine, not a remote fleet petname). */
function normalizeViewerMachine(viewerMachine: string | null | undefined): string | null {
  const trimmed = viewerMachine?.trim();
  if (!trimmed || trimmed === "local") return null;
  return trimmed;
}

function matchesSiblingLauncher(
  parsed: ReturnType<typeof parseHumanLauncher>,
  viewerSiblings?: readonly string[] | null,
): boolean {
  if (!parsed.isHuman || !viewerSiblings || viewerSiblings.length === 0) return false;
  const normalized = viewerSiblings.map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (normalized.length === 0) return false;
  if (parsed.machine !== null && normalized.includes(parsed.machine.toLowerCase())) {
    return true;
  }
  if (parsed.user === null && normalized.includes("local")) {
    return true;
  }
  return false;
}

/**
 * Canonical "Started by me" check matching the backend's `?filter=me` and notifications feed.
 * When `viewerMachine` (the caller's fleet petname on a remote node, e.g. from `/api/user/profile`)
 * is provided and `launchedBy` carries `@<machine>`, both username and machine must match so peers
 * sharing a credential username (e.g. `adi@igors-macbook-pro` vs `adi@teremec`) stay separate.
 * When `viewerSiblings` carries confirmed sibling member ids (`me + sibling deviceIds`), launches
 * from any confirmed sibling also count as started by me.
 */
export function isConversationStartedByMe(
  conversation: Pick<Conversation, "launchedBy" | "askingUser" | "source"> | null | undefined,
  viewerMachine?: string | null,
  viewerSiblings?: readonly string[] | null,
): boolean {
  if (!conversation) return false;
  const parsed = parseHumanLauncher(conversation.launchedBy);
  if (!parsed.isHuman) return false;
  if (matchesSiblingLauncher(parsed, viewerSiblings)) return true;
  const expectedUser = conversation.askingUser ?? null;
  if (parsed.user !== expectedUser) return false;
  const machine = normalizeViewerMachine(viewerMachine);
  if (conversation.source) {
    if (expectedUser === null) {
      return machine !== null && parsed.machine === machine;
    }
    if (parsed.machine !== null && machine !== null) {
      return parsed.machine === machine;
    }
  }
  return true;
}

/**
 * Whether `conversation` was explicitly launched by a different human/peer than the current viewer
 * (for example `human:adi@teremec` when viewing a remote node as `igors-macbook-pro`, or
 * `human:slava@teremec` on the local machine).
 *
 * Returns `false` for the viewer's own launches (including confirmed siblings), legacy unattributed
 * runs (`""`), `automation`, and `agent:*` runs.
 */
export function isLaunchedByOtherHuman(
  conversation: Pick<Conversation, "launchedBy" | "askingUser" | "source"> | null | undefined,
  viewerMachine?: string | null,
  viewerSiblings?: readonly string[] | null,
): boolean {
  if (!conversation) return false;
  const parsed = parseHumanLauncher(conversation.launchedBy);
  if (!parsed.isHuman) return false;
  if (matchesSiblingLauncher(parsed, viewerSiblings)) return false;

  if (!conversation.source) {
    if (parsed.user !== null) return true;
    const localMachine = normalizeViewerMachine(viewerMachine);
    if (parsed.machine !== null && localMachine !== null && parsed.machine !== localMachine) {
      return true;
    }
    return false;
  }

  if (conversation.askingUser !== undefined && conversation.askingUser !== null) {
    if (parsed.user !== conversation.askingUser) return true;
  }
  const machine = normalizeViewerMachine(viewerMachine);
  if (parsed.machine !== null && machine !== null && parsed.machine !== machine) {
    return true;
  }
  if (parsed.user === null && parsed.machine === null && machine !== null) {
    return true;
  }
  return false;
}

/**
 * Whether a run is genuinely finished (not merely paused at the end of a turn with pending awaits,
 * queued messages, an unanswered question, or `state === "waiting"`).
 */
export function isRunTrulyFinished(run: {
  running: boolean;
  awaiting?: boolean;
  hasQueued?: boolean;
  pendingQuestion?: boolean;
  state?: string;
}): boolean {
  if (run.running) return false;
  if (run.awaiting) return false;
  if (run.hasQueued) return false;
  if (run.pendingQuestion) return false;
  if (run.state && run.state !== "finished") return false;
  return true;
}

/** Key persisted on the local server when watching or muting a thread on a remote node that lacks `/api/notifications`. */
export function remoteThreadWatchKey(source: string, agent: string, runId: string): string {
  return `${source}::${agent}:${runId}`;
}

export class NotificationApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "NotificationApiError";
    this.status = status;
  }
}

export function sortNotifications(items: NotificationItem[]): NotificationItem[] {
  const rank = (item: NotificationItem): number => {
    if (item.snoozed_until) return 4;
    if (!item.read && item.tier === "blocking") return 0;
    if (!item.read && item.tier === "error") return 1;
    if (!item.read) return 2;
    return 3;
  };
  return [...items].sort(
    (a, b) => rank(a) - rank(b) || b.created_at - a.created_at || a.id.localeCompare(b.id),
  );
}

/**
 * Whether an incoming notification refers to the exact thread or custom room currently open in a
 * visible browser window — used to suppress redundant desktop banners and chimes.
 */
export function isViewingNotificationTarget(
  item: Pick<NotificationItem, "run_id" | "room_id" | "source">,
  pathname: string,
  search: string,
  documentVisible: boolean,
): boolean {
  if (!documentVisible) return false;
  const params = new URLSearchParams(search);
  const activeNode = params.get("node")?.trim() || undefined;
  if ((item.source || undefined) !== activeNode) return false;

  if (item.room_id) {
    const roomMatch = pathname.match(/^\/chats\/custom\/([^/]+)/);
    if (roomMatch && decodeURIComponent(roomMatch[1]) === item.room_id) {
      return true;
    }
  }
  if (item.run_id) {
    const runMatch = pathname.match(/^\/chats\/([^/]+)$/);
    if (runMatch && decodeURIComponent(runMatch[1]) === item.run_id) {
      return true;
    }
    const queryRun = params.get("run")?.trim();
    if (pathname === "/chats" && queryRun === item.run_id) {
      return true;
    }
  }
  return false;
}

async function jsonRequest(
  path: string,
  source: string | undefined,
  init?: RequestInit,
): Promise<unknown> {
  const response = await fetch(`${appApiBase(source)}${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new NotificationApiError(
      response.status,
      text || `Notification request failed (${response.status})`,
    );
  }
  return response.json();
}

export async function fetchNotifications(
  source?: string,
  signal?: AbortSignal,
): Promise<NotificationsState> {
  const data = await jsonRequest("/notifications", source, { method: "GET", signal });
  return normalizeNotificationsState(data, source);
}

export async function saveNotificationSettings(
  settings: NotificationSettings,
  source?: string,
): Promise<NotificationsState> {
  const data = await jsonRequest("/notifications/settings", source, {
    method: "POST",
    body: JSON.stringify(settings),
  });
  return normalizeNotificationsState(data, source);
}

export async function ackNotification(
  payload: NotificationAckPayload,
  source?: string,
): Promise<NotificationsState> {
  const data = await jsonRequest("/notifications/ack", source, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  return normalizeNotificationsState(data, source);
}

export async function markAllNotificationsRead(source?: string): Promise<NotificationsState> {
  const data = await jsonRequest("/notifications/read-all", source, {
    method: "POST",
    body: "{}",
  });
  return normalizeNotificationsState(data, source);
}
