import { useSyncExternalStore } from "react";

/**
 * Browser desktop notifications & chime when an agent finishes or stops to ask a question.
 * Uses the same localStorage key (`adi-notify-on-stop`) as the legacy panel so existing
 * user preferences carry over seamlessly.
 */
export const NOTIFY_STORAGE_KEY = "adi-notify-on-stop";
const NOTIFY_ICON = "/assets/icon-192.png";

const listeners = new Set<() => void>();
let audioCtx: AudioContext | null = null;

function notifyListeners() {
  for (const listener of listeners) listener();
}

export function isNotificationsArmed(storage?: Pick<Storage, "getItem">): boolean {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    return store?.getItem(NOTIFY_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function notificationPermission(): NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  return Notification.permission;
}

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  return audioCtx;
}

function beep(ctx: AudioContext, freq: number, start: number, duration: number) {
  try {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.3, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(start + duration);
  } catch {
    // Ignore audio scheduling errors in restricted tabs.
  }
}

/** Play a subtle two-note rising chime (matching the legacy panel). */
export function playChime(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  void ctx.resume().catch(() => {});
  const t0 = ctx.currentTime;
  beep(ctx, 880, t0, 0.15);
  beep(ctx, 1174, t0 + 0.16, 0.24);
}

/** Arm or disarm stop notifications. Must be called from a user gesture when enabling. */
export function setNotificationsArmed(
  on: boolean,
  storage?: Pick<Storage, "setItem" | "removeItem">,
): void {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    if (on) store?.setItem(NOTIFY_STORAGE_KEY, "1");
    else store?.removeItem(NOTIFY_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
  if (on && typeof window !== "undefined") {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      void Notification.requestPermission()
        .then(notifyListeners)
        .catch(() => {});
    }
    const ctx = getAudioContext();
    if (ctx) void ctx.resume().catch(() => {});
    playChime();
  }
  notifyListeners();
}

export interface AgentStopEvent {
  agent: string;
  questionHeadline?: string | null;
  waiting?: boolean;
}

export function buildStopNotification(event: AgentStopEvent): { title: string; body: string } {
  const who = event.agent.trim() || "The agent";
  if (event.questionHeadline !== undefined && event.questionHeadline !== null) {
    return {
      title: `${who} needs your answer`,
      body: event.questionHeadline.trim() || "It has a question for you.",
    };
  }
  if (event.waiting) {
    return {
      title: `${who} is waiting`,
      body: "Paused until a wake fires.",
    };
  }
  return {
    title: `${who} stopped`,
    body: "The run has finished.",
  };
}

/** Chime and raise a desktop notification if armed. */
export function notifyAgentStopped(event: AgentStopEvent): void {
  if (!isNotificationsArmed()) return;
  const { title, body } = buildStopNotification(event);
  playChime();
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const note = new Notification(title, {
      body,
      icon: NOTIFY_ICON,
      tag: "adi-chat-stopped",
    });
    note.onclick = () => {
      window.focus();
      note.close();
    };
  } catch {
    // Ignore notification errors.
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useChatNotifications(): {
  armed: boolean;
  permission: NotificationPermission | "unsupported";
  setArmed: (on: boolean) => void;
} {
  const armed = useSyncExternalStore(
    subscribe,
    () => isNotificationsArmed(),
    () => false,
  );
  return {
    armed,
    permission: notificationPermission(),
    setArmed: (on: boolean) => setNotificationsArmed(on),
  };
}
