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

export async function requestNotificationPermission(): Promise<
  NotificationPermission | "unsupported"
> {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  if (Notification.permission !== "default") {
    return Notification.permission;
  }
  try {
    const result = await Notification.requestPermission();
    notifyListeners();
    return result;
  } catch {
    return Notification.permission;
  }
}

export function showDesktopNotification(options: {
  title: string;
  body?: string;
  tag?: string;
  onClick?: () => void;
}): boolean {
  if (typeof window === "undefined" || typeof Notification === "undefined") return false;
  if (Notification.permission !== "granted") return false;
  try {
    const note = new Notification(options.title, {
      body: options.body,
      icon: NOTIFY_ICON,
      tag: options.tag,
    });
    note.onclick = () => {
      window.focus();
      options.onClick?.();
      note.close();
    };
    return true;
  } catch {
    return false;
  }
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

function getNoiseBuffer(ctx: AudioContext): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * 0.12));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i += 1) {
    data[i] = Math.random() * 2 - 1;
  }
  return buffer;
}

function playNoiseTransient(
  ctx: AudioContext,
  start: number,
  duration: number,
  centerHz: number,
  q: number,
  peakGain: number,
) {
  try {
    const src = ctx.createBufferSource();
    src.buffer = getNoiseBuffer(ctx);
    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(centerHz, start);
    filter.Q.setValueAtTime(q, start);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.linearRampToValueAtTime(peakGain, start + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start(start);
    src.stop(start + duration + 0.01);
  } catch {
    // Ignore audio scheduling errors in restricted tabs.
  }
}

function playWoodblockTap(
  ctx: AudioContext,
  start: number,
  duration: number,
  opts: {
    freq: number;
    startFreq: number;
    peakGain: number;
    lowpassHz: number;
    overtoneGain: number;
    overtoneDuration: number;
  },
) {
  try {
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(opts.lowpassHz, start);
    filter.connect(ctx.destination);

    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(opts.startFreq, start);
    osc.frequency.exponentialRampToValueAtTime(opts.freq, start + 0.012);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.linearRampToValueAtTime(opts.peakGain, start + 0.003);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);

    osc.connect(gain);
    gain.connect(filter);
    osc.start(start);
    osc.stop(start + duration + 0.01);

    const over = ctx.createOscillator();
    over.type = "sine";
    over.frequency.setValueAtTime(opts.freq * 2.76, start);
    const overGain = ctx.createGain();
    overGain.gain.setValueAtTime(0.0001, start);
    overGain.gain.linearRampToValueAtTime(opts.overtoneGain, start + 0.002);
    overGain.gain.exponentialRampToValueAtTime(0.0001, start + opts.overtoneDuration);
    over.connect(overGain);
    overGain.connect(filter);
    over.start(start);
    over.stop(start + opts.overtoneDuration + 0.01);
  } catch {
    // Ignore audio scheduling errors in restricted tabs.
  }
}

/** Play ADI's Woodblock notification sound (warm, crisp double wooden tap). */
export function playChime(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  void ctx.resume().catch(() => {});
  const t0 = ctx.currentTime + 0.005;

  playNoiseTransient(ctx, t0, 0.016, 1150, 2.4, 0.09);
  playWoodblockTap(ctx, t0, 0.078, {
    freq: 311,
    startFreq: 350,
    peakGain: 0.22,
    lowpassHz: 1600,
    overtoneGain: 0.038,
    overtoneDuration: 0.034,
  });

  const t1 = t0 + 0.088;
  playNoiseTransient(ctx, t1, 0.018, 1500, 2.2, 0.11);
  playWoodblockTap(ctx, t1, 0.11, {
    freq: 466,
    startFreq: 515,
    peakGain: 0.25,
    lowpassHz: 2000,
    overtoneGain: 0.042,
    overtoneDuration: 0.044,
  });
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
