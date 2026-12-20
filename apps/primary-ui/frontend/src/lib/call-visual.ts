const WORKER_TICKER_CODE = `
const timers = new Map();
self.onmessage = (event) => {
  const { cmd, id, intervalMs } = event.data || {};
  if (cmd === "start") {
    if (timers.has(id)) clearInterval(timers.get(id));
    timers.set(id, setInterval(() => self.postMessage({ id }), intervalMs));
  } else if (cmd === "stop") {
    if (timers.has(id)) {
      clearInterval(timers.get(id));
      timers.delete(id);
    }
  }
};
`;

/**
 * Background-tab-safe interval scheduler backed by an inline Web Worker.
 *
 * Browsers throttle `window.setInterval` to <=1 Hz when a tab moves to the background (which
 * freezes screen shares as soon as the presenter switches to another window and stalls call
 * playout timers when switching tabs). Web Worker timers keep firing at full cadence.
 */
export class WorkerTicker {
  private worker: Worker | null = null;
  private workerUrl: string | null = null;
  private nextId = 1;
  private callbacks = new Map<number, () => void>();
  private fallbackTimers = new Map<number, number>();

  constructor() {
    if (
      typeof Worker !== "undefined" &&
      typeof Blob !== "undefined" &&
      typeof URL !== "undefined"
    ) {
      try {
        const blob = new Blob([WORKER_TICKER_CODE], { type: "application/javascript" });
        const url = URL.createObjectURL(blob);
        const worker = new Worker(url);
        worker.onmessage = (event: MessageEvent<{ id?: number }>) => {
          const id = event.data?.id;
          if (typeof id === "number") {
            this.callbacks.get(id)?.();
          }
        };
        this.worker = worker;
        this.workerUrl = url;
      } catch {
        this.worker = null;
      }
    }
  }

  start(intervalMs: number, callback: () => void): number {
    const id = this.nextId;
    this.nextId += 1;
    const safeInterval = Math.max(10, Math.round(intervalMs));
    this.callbacks.set(id, callback);
    if (this.worker) {
      this.worker.postMessage({ cmd: "start", id, intervalMs: safeInterval });
    } else {
      const handle = window.setInterval(callback, safeInterval);
      this.fallbackTimers.set(id, handle);
    }
    return id;
  }

  stop(id: number | null) {
    if (id === null) return;
    this.callbacks.delete(id);
    if (this.worker) {
      this.worker.postMessage({ cmd: "stop", id });
    }
    const fallback = this.fallbackTimers.get(id);
    if (fallback !== undefined) {
      window.clearInterval(fallback);
      this.fallbackTimers.delete(id);
    }
  }

  dispose() {
    for (const handle of this.fallbackTimers.values()) {
      window.clearInterval(handle);
    }
    this.fallbackTimers.clear();
    this.callbacks.clear();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    if (this.workerUrl) {
      URL.revokeObjectURL(this.workerUrl);
      this.workerUrl = null;
    }
  }
}

export interface ScreenEncodeDecision {
  send: boolean;
  reason: "changed" | "refine" | "forced" | "keepalive" | "skip";
  maxWidth: number;
  quality: number;
}

/** Compute mean normalized luma difference [0..1] between two RGBA thumbnail buffers. */
export function computeRgbaLumaDiff(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  const len = Math.min(a.length, b.length);
  if (len < 4) return 1;
  let totalDiff = 0;
  let pixels = 0;
  for (let i = 0; i + 3 < len; i += 4) {
    // Fast integer luma approximation: (2*R + 5*G + B) >> 3
    const lumA = (a[i] * 2 + a[i + 1] * 5 + a[i + 2]) >> 3;
    const lumB = (b[i] * 2 + b[i + 1] * 5 + b[i + 2]) >> 3;
    const delta = Math.abs(lumA - lumB);
    // Ignore tiny +/-3 sensor/dithering jitter.
    if (delta > 3) {
      totalDiff += delta;
    }
    pixels += 1;
  }
  return pixels > 0 ? totalDiff / (pixels * 255) : 0;
}

/**
 * Screen-share static frame skipper + progressive crisp-on-idle encoder controller.
 *
 * - While the screen is actively changing, emits responsive motion frames (`1280px`, quality `0.62`).
 * - ~280ms after motion stops, emits a single high-detail static refinement frame (`1600px`, quality `0.88`)
 *   so code and small text sharpen immediately.
 * - While the screen stays static afterward, skips re-encoding completely (saving ~85-95% bandwidth),
 *   sending only a periodic keepalive or an immediate forced refresh when a new peer joins.
 */
export class ScreenChangeDetector {
  private readonly changeThreshold: number;
  private readonly refineDelayMs: number;
  private readonly keepaliveMs: number;

  private lastSignature: Uint8ClampedArray | null = null;
  private lastChangedAtMs = 0;
  private lastSentAtMs = 0;
  private refined = false;
  private forceNext = true;

  constructor(opts?: { changeThreshold?: number; refineDelayMs?: number; keepaliveMs?: number }) {
    this.changeThreshold = opts?.changeThreshold ?? 0.0018;
    this.refineDelayMs = opts?.refineDelayMs ?? 280;
    this.keepaliveMs = opts?.keepaliveMs ?? 4_000;
  }

  forceRefresh() {
    this.forceNext = true;
  }

  reset() {
    this.lastSignature = null;
    this.lastChangedAtMs = 0;
    this.lastSentAtMs = 0;
    this.refined = false;
    this.forceNext = true;
  }

  evaluate(signature: Uint8ClampedArray, nowMs: number): ScreenEncodeDecision {
    const changed =
      this.lastSignature === null ||
      this.lastSignature.length !== signature.length ||
      computeRgbaLumaDiff(this.lastSignature, signature) >= this.changeThreshold;

    if (changed) {
      this.lastSignature = new Uint8ClampedArray(signature);
      this.lastChangedAtMs = nowMs;
      this.lastSentAtMs = nowMs;
      this.refined = false;
      this.forceNext = false;
      return { send: true, reason: "changed", maxWidth: 1280, quality: 0.62 };
    }

    if (this.forceNext) {
      this.forceNext = false;
      this.lastSentAtMs = nowMs;
      this.refined = true;
      return { send: true, reason: "forced", maxWidth: 1600, quality: 0.88 };
    }

    if (!this.refined && nowMs - this.lastChangedAtMs >= this.refineDelayMs) {
      this.refined = true;
      this.lastSentAtMs = nowMs;
      return { send: true, reason: "refine", maxWidth: 1600, quality: 0.88 };
    }

    if (nowMs - this.lastSentAtMs >= this.keepaliveMs) {
      this.lastSentAtMs = nowMs;
      return { send: true, reason: "keepalive", maxWidth: 1600, quality: 0.88 };
    }

    return { send: false, reason: "skip", maxWidth: 1280, quality: 0.62 };
  }
}

export interface VideoQualityTier {
  maxWidth: number;
  quality: number;
  minIntervalMs: number;
}

const VIDEO_TIERS: readonly VideoQualityTier[] = [
  { maxWidth: 280, quality: 0.42, minIntervalMs: 200 }, // 5 fps constrained
  { maxWidth: 360, quality: 0.5, minIntervalMs: 125 }, // 8 fps degraded
  { maxWidth: 480, quality: 0.6, minIntervalMs: 85 }, // ~12 fps normal
  { maxWidth: 640, quality: 0.68, minIntervalMs: 75 }, // ~13 fps clear link
];

/**
 * Adaptive bitrate/quality controller for camera video frames.
 * Steps down immediately when WebSocket backpressure builds, and recovers smoothly once clear.
 */
export class AdaptiveVideoController {
  private tierIndex = 2; // Start at normal (480px, ~12 fps)
  private clearStreak = 0;
  private lastSentAtMs = 0;

  reset() {
    this.tierIndex = 2;
    this.clearStreak = 0;
    this.lastSentAtMs = 0;
  }

  currentTier(): VideoQualityTier {
    return VIDEO_TIERS[this.tierIndex];
  }

  /**
   * Decide whether to capture a camera frame now and at which quality tier.
   */
  decide(
    bufferedBytes: number,
    maxBufferedBytes: number,
    nowMs: number,
    tabHidden = false,
  ): { send: boolean; tier: VideoQualityTier } {
    if (bufferedBytes > maxBufferedBytes) {
      this.clearStreak = 0;
      if (this.tierIndex > 0) this.tierIndex -= 1;
      return { send: false, tier: VIDEO_TIERS[this.tierIndex] };
    }

    if (bufferedBytes > maxBufferedBytes * 0.55) {
      this.clearStreak = 0;
      if (this.tierIndex > 0) this.tierIndex -= 1;
    } else if (bufferedBytes < maxBufferedBytes * 0.15) {
      this.clearStreak += 1;
      // Require ~20 consecutive clear ticks (~2s) before stepping up to avoid oscillation.
      if (this.clearStreak >= 20 && this.tierIndex < VIDEO_TIERS.length - 1) {
        this.tierIndex += 1;
        this.clearStreak = 0;
      }
    }

    const tier = VIDEO_TIERS[this.tierIndex];
    const effectiveInterval = tabHidden ? Math.max(tier.minIntervalMs, 500) : tier.minIntervalMs;
    if (nowMs - this.lastSentAtMs < effectiveInterval) {
      return { send: false, tier };
    }

    this.lastSentAtMs = nowMs;
    return { send: true, tier };
  }
}
