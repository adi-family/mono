export type CallBufferMode = "auto" | "low" | "balanced" | "high";

export type PeerBufferState = "idle" | "buffering" | "playing";

export interface CallBufferPreset {
  mode: CallBufferMode;
  label: string;
  initialTargetMs: number;
  minTargetMs: number;
  maxTargetMs: number;
  adaptive: boolean;
}

export const CALL_BUFFER_PRESETS: Record<CallBufferMode, CallBufferPreset> = {
  auto: {
    mode: "auto",
    label: "Auto",
    initialTargetMs: 140,
    minTargetMs: 100,
    maxTargetMs: 450,
    adaptive: true,
  },
  low: {
    mode: "low",
    label: "Low",
    initialTargetMs: 80,
    minTargetMs: 60,
    maxTargetMs: 160,
    adaptive: false,
  },
  balanced: {
    mode: "balanced",
    label: "Balanced",
    initialTargetMs: 180,
    minTargetMs: 140,
    maxTargetMs: 320,
    adaptive: false,
  },
  high: {
    mode: "high",
    label: "High",
    initialTargetMs: 320,
    minTargetMs: 260,
    maxTargetMs: 600,
    adaptive: false,
  },
};

export const CALL_BUFFER_MODES: readonly CallBufferMode[] = ["auto", "low", "balanced", "high"];

export function isCallBufferMode(value: unknown): value is CallBufferMode {
  return value === "auto" || value === "low" || value === "balanced" || value === "high";
}

export interface PeerBufferTelemetry {
  state: PeerBufferState;
  bufferedMs: number;
  targetMs: number;
  jitterMs: number;
  underruns: number;
  droppedFrames: number;
}

export interface CallBufferStats {
  mode: CallBufferMode;
  state: PeerBufferState;
  bufferedMs: number;
  targetMs: number;
  jitterMs: number;
  underruns: number;
  droppedFrames: number;
  bufferingPeers: number;
}

export type AudioPlayoutAction =
  | { type: "reset" }
  | {
      type: "schedule";
      samples: Float32Array;
      sampleRate: number;
      startAtSec: number;
      playbackRate: number;
      durationSec: number;
    };

const PLAYOUT_SAFETY_LEAD_SEC = 0.02;
const UNDERRUN_FLOOR_MS = 5;
const SILENCE_GAP_SEC = 0.5;
const IDLE_AFTER_PLAYOUT_SEC = 0.2;
const FADE_IN_MS = 4;
const SPEEDUP_HYSTERESIS_MS = 55;
const SLOWDOWN_HYSTERESIS_MS = 45;
const MAX_PLAYBACK_SPEEDUP = 1.08;
const MIN_PLAYBACK_SLOWDOWN = 0.96;

/** Apply a short linear fade-in at the beginning of a PCM buffer to prevent clicks on start/resume. */
export function applyFadeIn(
  samples: Float32Array,
  sampleRate: number,
  fadeMs: number = FADE_IN_MS,
): Float32Array {
  const fadeSamples = Math.min(
    samples.length,
    Math.max(1, Math.round((sampleRate * fadeMs) / 1000)),
  );
  if (fadeSamples <= 1) return samples;
  for (let i = 0; i < fadeSamples; i += 1) {
    samples[i] *= i / fadeSamples;
  }
  return samples;
}

function concatFloat32(chunks: Float32Array[]): Float32Array {
  if (chunks.length === 1) {
    return new Float32Array(chunks[0]);
  }
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Detect whether a PCM chunk ended in near-silence (e.g. after DTX hangover + linear fade-out).
 * Used to distinguish intentional DTX pauses from genuine mid-speech network underruns.
 */
function isSilentDtxTail(samples: Float32Array): boolean {
  if (samples.length === 0) return true;
  const tailLen = Math.min(samples.length, 64);
  const start = samples.length - tailLen;
  const endCheckStart = Math.max(start, samples.length - 16);
  let sumSq = 0;
  let endPeak = 0;
  for (let i = start; i < samples.length; i += 1) {
    const s = samples[i];
    sumSq += s * s;
    if (i >= endCheckStart) {
      const abs = Math.abs(s);
      if (abs > endPeak) endPeak = abs;
    }
  }
  const tailRms = Math.sqrt(sumSq / tailLen);
  return endPeak < 0.0025 && tailRms < 0.006;
}

/**
 * Per-peer adaptive audio jitter & playout buffer.
 *
 * - Primes incoming PCM chunks to `targetMs` before starting playback (or recovering from underrun).
 * - Estimates inter-arrival jitter (RFC 3550 style) and dynamically adapts target buffer depth in `auto` mode.
 * - Uses gentle `playbackRate` micro-adjustments (0.96x–1.08x) to absorb clock drift and burstiness without
 *   audible clicks or dropped words.
 * - Emits explicit `reset` actions before re-priming on extreme backlog so scheduled audio sources never overlap.
 */
export class PeerAudioJitterBuffer {
  private preset: CallBufferPreset;
  private state: PeerBufferState = "idle";
  private targetMs: number;
  private jitterMs = 0;
  private underruns = 0;
  private droppedFrames = 0;

  private lastArrivalSec: number | null = null;
  private lastChunkDurationSec = 0.032;
  private lastUnderrunAtSec = -Infinity;
  private lastChunkEndedSilent = false;

  private primeQueue: Float32Array[] = [];
  private primeSampleRate = 16_000;
  private primeQueuedMs = 0;
  private primeStartedAtSec = 0;

  private nextPlayAtSec = 0;

  constructor(mode: CallBufferMode = "auto") {
    this.preset = CALL_BUFFER_PRESETS[mode];
    this.targetMs = this.preset.initialTargetMs;
  }

  getMode(): CallBufferMode {
    return this.preset.mode;
  }

  setMode(mode: CallBufferMode) {
    this.preset = CALL_BUFFER_PRESETS[mode];
    this.targetMs = this.preset.initialTargetMs;
  }

  getTargetMs(): number {
    return Math.round(this.targetMs);
  }

  private hardMaxLeadMs(): number {
    return Math.max(this.targetMs * 2.2, this.targetMs + 280);
  }

  private updateJitter(nowSec: number, chunkDurationSec: number, prevEndedSilent: boolean): number {
    if (this.lastArrivalSec === null) {
      this.lastArrivalSec = nowSec;
      this.lastChunkDurationSec = chunkDurationSec;
      return 0;
    }

    const gapSec = Math.max(0, nowSec - this.lastArrivalSec);
    const expectedSec = this.lastChunkDurationSec;
    this.lastArrivalSec = nowSec;
    this.lastChunkDurationSec = chunkDurationSec;

    // Ignore long silence pauses (e.g. peer muted then unmuted) and clean DTX pauses after a
    // faded-out silent tail so jitter and target buffer depth aren't artificially inflated.
    if (gapSec > SILENCE_GAP_SEC || (prevEndedSilent && gapSec > expectedSec * 2.5)) {
      return gapSec;
    }

    const deltaMs = Math.abs((gapSec - expectedSec) * 1000);
    // Fast attack, slow decay (NetEQ-style smoothing).
    const alpha = deltaMs > this.jitterMs ? 1 / 8 : 1 / 24;
    this.jitterMs += (deltaMs - this.jitterMs) * alpha;

    if (this.preset.adaptive) {
      const desired = clamp(
        this.preset.minTargetMs + this.jitterMs * 2.6,
        this.preset.minTargetMs,
        this.preset.maxTargetMs,
      );
      if (desired > this.targetMs) {
        this.targetMs += (desired - this.targetMs) * 0.28;
      } else if (nowSec - this.lastUnderrunAtSec > 4.0) {
        // Decay slowly back toward lower latency once network has been stable for 4+ seconds.
        this.targetMs = Math.max(desired, this.targetMs - 0.6);
      }
      this.targetMs = clamp(this.targetMs, this.preset.minTargetMs, this.preset.maxTargetMs);
    }

    return gapSec;
  }

  private flushPrimed(nowSec: number): AudioPlayoutAction | null {
    if (this.primeQueue.length === 0) return null;
    const merged = applyFadeIn(concatFloat32(this.primeQueue), this.primeSampleRate);
    const sampleRate = this.primeSampleRate;
    const durationSec = merged.length / sampleRate;
    const startAtSec = nowSec + PLAYOUT_SAFETY_LEAD_SEC;

    this.primeQueue = [];
    this.primeQueuedMs = 0;
    this.nextPlayAtSec = startAtSec + durationSec;
    this.state = "playing";

    return {
      type: "schedule",
      samples: merged,
      sampleRate,
      startAtSec,
      playbackRate: 1.0,
      durationSec,
    };
  }

  push(samples: Float32Array, sampleRate: number, nowSec: number): AudioPlayoutAction[] {
    if (samples.length === 0 || sampleRate <= 0) return [];

    const chunkDurationSec = samples.length / sampleRate;
    const chunkDurationMs = chunkDurationSec * 1000;
    const prevEndedSilent = this.lastChunkEndedSilent;
    this.lastChunkEndedSilent = isSilentDtxTail(samples);
    const gapSec = this.updateJitter(nowSec, chunkDurationSec, prevEndedSilent);
    const actions: AudioPlayoutAction[] = [];

    if (this.state === "playing") {
      const leadMs = (this.nextPlayAtSec - nowSec) * 1000;

      if (leadMs <= UNDERRUN_FLOOR_MS) {
        // Genuine underrun only when speech was active (not a >500ms silence gap and not a clean
        // DTX fade-out tail whose playout naturally completed during a brief conversational pause).
        if (gapSec <= SILENCE_GAP_SEC && !prevEndedSilent) {
          this.underruns += 1;
          this.lastUnderrunAtSec = nowSec;
          if (this.preset.adaptive) {
            this.targetMs = clamp(
              this.targetMs + 40,
              this.preset.minTargetMs,
              this.preset.maxTargetMs,
            );
          }
        }
        this.state = "buffering";
        this.primeStartedAtSec = nowSec;
        this.primeQueue = [];
        this.primeQueuedMs = 0;
        this.nextPlayAtSec = 0;
      } else if (leadMs > this.hardMaxLeadMs()) {
        // Extreme backlog (e.g. tab sleep or big TCP stall): cancel old scheduled sources so voices
        // never overlap, then re-prime cleanly from the latest audio.
        this.droppedFrames += 1;
        actions.push({ type: "reset" });
        this.state = "buffering";
        this.primeStartedAtSec = nowSec;
        this.primeQueue = [];
        this.primeQueuedMs = 0;
        this.nextPlayAtSec = 0;
      } else {
        // Steady-state playback: gently adjust playbackRate to converge buffered lead toward targetMs.
        const excessMs = leadMs - this.targetMs;
        let playbackRate = 1.0;
        if (excessMs > SPEEDUP_HYSTERESIS_MS) {
          playbackRate = clamp(1 + (excessMs - 40) / 1500, 1.01, MAX_PLAYBACK_SPEEDUP);
        } else if (excessMs < -SLOWDOWN_HYSTERESIS_MS) {
          playbackRate = clamp(1 + (excessMs + 35) / 1500, MIN_PLAYBACK_SLOWDOWN, 0.99);
        }
        const effectiveDurationSec = chunkDurationSec / playbackRate;
        const startAtSec = this.nextPlayAtSec;
        this.nextPlayAtSec = startAtSec + effectiveDurationSec;
        actions.push({
          type: "schedule",
          samples,
          sampleRate,
          startAtSec,
          playbackRate,
          durationSec: effectiveDurationSec,
        });
        return actions;
      }
    }

    // Idle or buffering: accumulate chunks until primed.
    if (this.state === "idle") {
      this.state = "buffering";
      this.primeStartedAtSec = nowSec;
      this.primeQueue = [];
      this.primeQueuedMs = 0;
    } else if (this.primeQueue.length > 0 && this.primeSampleRate !== sampleRate) {
      // Sample rate switched mid-prime (e.g. 16kHz -> 24kHz): flush existing chunks cleanly first.
      const flushed = this.flushPrimed(nowSec);
      if (flushed) actions.push(flushed);
      this.state = "buffering";
      this.primeStartedAtSec = nowSec;
      this.primeQueue = [];
      this.primeQueuedMs = 0;
    }

    this.primeSampleRate = sampleRate;
    this.primeQueue.push(samples);
    this.primeQueuedMs += chunkDurationMs;

    const maxWaitMs = Math.min(this.targetMs * 1.4, 500);
    const waitedMs = (nowSec - this.primeStartedAtSec) * 1000;
    if (this.primeQueuedMs >= this.targetMs || waitedMs >= maxWaitMs) {
      const flushed = this.flushPrimed(nowSec);
      if (flushed) actions.push(flushed);
    }

    return actions;
  }

  /**
   * Periodic maintenance tick:
   * - Flushes short utterances stuck in the priming queue once the prime wait window elapses.
   * - Transitions a quiet peer back to `idle` after playout finishes naturally.
   */
  tick(nowSec: number): AudioPlayoutAction[] {
    if (this.state === "buffering" && this.primeQueue.length > 0) {
      const waitedMs = (nowSec - this.primeStartedAtSec) * 1000;
      if (waitedMs >= this.targetMs) {
        const flushed = this.flushPrimed(nowSec);
        return flushed ? [flushed] : [];
      }
      return [];
    }

    if (
      this.state === "playing" &&
      (nowSec - this.nextPlayAtSec > IDLE_AFTER_PLAYOUT_SEC ||
        (this.lastChunkEndedSilent && nowSec >= this.nextPlayAtSec))
    ) {
      this.state = "idle";
      this.nextPlayAtSec = 0;
    }
    return [];
  }

  telemetry(nowSec: number): PeerBufferTelemetry {
    let bufferedMs = 0;
    if (this.state === "buffering") {
      bufferedMs = this.primeQueuedMs;
    } else if (this.state === "playing") {
      bufferedMs = Math.max(0, (this.nextPlayAtSec - nowSec) * 1000);
    }
    return {
      state: this.state,
      bufferedMs: Math.round(bufferedMs),
      targetMs: Math.round(this.targetMs),
      jitterMs: Math.round(this.jitterMs),
      underruns: this.underruns,
      droppedFrames: this.droppedFrames,
    };
  }

  reset() {
    this.state = "idle";
    this.primeQueue = [];
    this.primeQueuedMs = 0;
    this.nextPlayAtSec = 0;
    this.lastArrivalSec = null;
    this.lastChunkEndedSilent = false;
  }
}

export interface QueuedVisualFrame<T> {
  frame: T;
  showAtMs: number;
}

/**
 * Bounded visual frame playout queue that smooths bursty arrivals and keeps video aligned with
 * the audio playout buffer while guaranteeing evicted/disposed frames release GPU resources.
 */
export class VisualPlayoutQueue<T> {
  private readonly maxFrames: number;
  private readonly minSpacingMs: number;
  private readonly dispose: (frame: T) => void;
  private queue: QueuedVisualFrame<T>[] = [];
  private lastScheduledMs = 0;
  droppedCount = 0;

  constructor(opts: { maxFrames: number; minSpacingMs: number; dispose: (frame: T) => void }) {
    this.maxFrames = Math.max(1, opts.maxFrames);
    this.minSpacingMs = Math.max(0, opts.minSpacingMs);
    this.dispose = opts.dispose;
  }

  enqueue(frame: T, nowMs: number, targetDelayMs: number) {
    const clampedDelay = clamp(targetDelayMs, 0, 350);
    const desiredShowAt = nowMs + clampedDelay;
    const showAtMs = Math.max(desiredShowAt, this.lastScheduledMs + this.minSpacingMs);
    // Prevent runaway spacing if a burst pushes showAtMs far ahead of targetDelayMs + cap.
    const cappedShowAt = Math.min(
      showAtMs,
      nowMs + clampedDelay + this.minSpacingMs * this.maxFrames,
    );
    this.lastScheduledMs = cappedShowAt;

    while (this.queue.length >= this.maxFrames) {
      const evicted = this.queue.shift();
      if (evicted) {
        this.dispose(evicted.frame);
        this.droppedCount += 1;
      }
    }
    this.queue.push({ frame, showAtMs: cappedShowAt });
  }

  /**
   * Pop the newest frame due at or before `nowMs`, disposing any superseded earlier due frames.
   */
  popReady(nowMs: number): T | null {
    let chosen: T | null = null;
    while (this.queue.length > 0 && this.queue[0].showAtMs <= nowMs) {
      const item = this.queue.shift()!;
      if (chosen !== null) {
        this.dispose(chosen);
        this.droppedCount += 1;
      }
      chosen = item.frame;
    }
    return chosen;
  }

  size(): number {
    return this.queue.length;
  }

  clear() {
    for (const item of this.queue) {
      this.dispose(item.frame);
    }
    this.queue = [];
    this.lastScheduledMs = 0;
  }
}

/**
 * Single-slot pending raw-frame buffer for async decoders (`createImageBitmap`).
 * Ensures that if frames arrive while a previous frame is decoding, the latest frame is retained
 * and decoded immediately afterward instead of being permanently dropped.
 */
export class PendingDecodeSlot<T> {
  private decoding = false;
  private pending: T | null = null;
  droppedCount = 0;

  /**
   * Submit a raw frame. Returns `frame` immediately if the decoder is idle (marking it busy),
   * or stores it as the latest pending frame and returns `null`.
   */
  submit(frame: T): T | null {
    if (!this.decoding) {
      this.decoding = true;
      return frame;
    }
    if (this.pending !== null) {
      this.droppedCount += 1;
    }
    this.pending = frame;
    return null;
  }

  /**
   * Mark the current decode finished. Returns the next pending frame (keeping the slot busy),
   * or `null` if no newer frame arrived (marking the slot idle).
   */
  finish(): T | null {
    const next = this.pending;
    this.pending = null;
    if (next === null) {
      this.decoding = false;
    }
    return next;
  }

  clear() {
    this.decoding = false;
    this.pending = null;
  }
}

/**
 * Aggregate per-peer buffer telemetry into a single snapshot summary for the call UI.
 */
export function aggregateBufferStats(
  mode: CallBufferMode,
  peers: PeerBufferTelemetry[],
): CallBufferStats {
  const defaultTarget = CALL_BUFFER_PRESETS[mode].initialTargetMs;
  if (peers.length === 0) {
    return {
      mode,
      state: "idle",
      bufferedMs: 0,
      targetMs: defaultTarget,
      jitterMs: 0,
      underruns: 0,
      droppedFrames: 0,
      bufferingPeers: 0,
    };
  }

  let bufferingPeers = 0;
  let playingPeers = 0;
  let bufferedSum = 0;
  let activeCount = 0;
  let maxTarget = 0;
  let maxJitter = 0;
  let totalUnderruns = 0;
  let totalDropped = 0;

  for (const p of peers) {
    if (p.state === "buffering") bufferingPeers += 1;
    if (p.state === "playing") playingPeers += 1;
    if (p.state !== "idle") {
      bufferedSum += p.bufferedMs;
      activeCount += 1;
    }
    if (p.targetMs > maxTarget) maxTarget = p.targetMs;
    if (p.jitterMs > maxJitter) maxJitter = p.jitterMs;
    totalUnderruns += p.underruns;
    totalDropped += p.droppedFrames;
  }

  const state: PeerBufferState =
    bufferingPeers > 0 ? "buffering" : playingPeers > 0 ? "playing" : "idle";

  return {
    mode,
    state,
    bufferedMs: activeCount > 0 ? Math.round(bufferedSum / activeCount) : 0,
    targetMs: maxTarget || defaultTarget,
    jitterMs: maxJitter,
    underruns: totalUnderruns,
    droppedFrames: totalDropped,
    bufferingPeers,
  };
}
