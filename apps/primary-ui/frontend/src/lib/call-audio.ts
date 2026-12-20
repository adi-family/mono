import { AUDIO_SAMPLE_RATE } from "./call-protocol";

export interface ResampleBlockResult {
  pcm: Int16Array;
  rms: number;
}

function floatToInt16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

function computeRms(input: Float32Array): number {
  if (input.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < input.length; i += 1) {
    const s = input[i];
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / input.length);
}

/**
 * Stateful, anti-aliased streaming audio resampler (`inputRate` -> `targetRate` Int16 PCM).
 *
 * Unlike stateless per-block `Math.floor(len / ratio)` resampling (which drops ~1.56% of samples
 * on 128-sample AudioWorklet blocks at 48kHz -> 16kHz and introduces aliasing + pitch drift),
 * this preserves fractional phase and tail context across blocks and applies a symmetric
 * triangular low-pass window when downsampling.
 */
export class StreamingPcmResampler {
  private readonly targetRate: number;
  private lastInputRate = 0;
  private tail = new Float32Array(0);
  private phase = 0;

  constructor(targetRate: number = AUDIO_SAMPLE_RATE) {
    this.targetRate = targetRate;
  }

  reset() {
    this.lastInputRate = 0;
    this.tail = new Float32Array(0);
    this.phase = 0;
  }

  process(input: Float32Array, inputRate: number): ResampleBlockResult {
    const rms = computeRms(input);
    if (input.length === 0) {
      return { pcm: new Int16Array(0), rms: 0 };
    }

    if (inputRate <= 0 || this.targetRate <= 0 || inputRate === this.targetRate) {
      this.tail = new Float32Array(0);
      this.phase = 0;
      this.lastInputRate = inputRate;
      const pcm = new Int16Array(input.length);
      for (let i = 0; i < input.length; i += 1) {
        pcm[i] = floatToInt16(input[i]);
      }
      return { pcm, rms };
    }

    if (this.lastInputRate !== inputRate) {
      this.tail = new Float32Array(0);
      this.phase = 0;
      this.lastInputRate = inputRate;
    }

    const ratio = inputRate / this.targetRate;
    const combined = new Float32Array(this.tail.length + input.length);
    if (this.tail.length > 0) combined.set(this.tail, 0);
    combined.set(input, this.tail.length);

    if (ratio > 1) {
      // Downsampling: triangular anti-aliasing filter with radius `ratio`.
      const halfWin = ratio;
      const limit = combined.length - Math.ceil(halfWin) - 1;
      if (this.phase > limit) {
        this.tail = combined;
        return { pcm: new Int16Array(0), rms };
      }

      const estimated = Math.max(1, Math.floor((limit - this.phase) / ratio) + 1);
      const out = new Int16Array(estimated);
      let outCount = 0;
      let pos = this.phase;

      while (pos <= limit && outCount < out.length) {
        const startIdx = Math.max(0, Math.ceil(pos - halfWin));
        const endIdx = Math.min(combined.length - 1, Math.floor(pos + halfWin));
        let acc = 0;
        let weightSum = 0;
        for (let idx = startIdx; idx <= endIdx; idx += 1) {
          const w = 1 - Math.abs(idx - pos) / halfWin;
          if (w > 0) {
            acc += combined[idx] * w;
            weightSum += w;
          }
        }
        const sample = weightSum > 0 ? acc / weightSum : (combined[Math.round(pos)] ?? 0);
        out[outCount] = floatToInt16(sample);
        outCount += 1;
        pos += ratio;
      }

      // Retain only the history window needed by the next block's filter support.
      const keepFrom = Math.max(0, Math.floor(pos - halfWin) - 1);
      this.tail = combined.slice(keepFrom);
      this.phase = pos - keepFrom;

      return {
        pcm: outCount === out.length ? out : out.subarray(0, outCount),
        rms,
      };
    }

    // Upsampling (inputRate < targetRate): linear interpolation with fractional phase continuity.
    const limit = combined.length - 1;
    if (this.phase >= limit) {
      this.tail = combined;
      return { pcm: new Int16Array(0), rms };
    }
    const estimated = Math.max(1, Math.floor((limit - this.phase) / ratio) + 1);
    const out = new Int16Array(estimated);
    let outCount = 0;
    let pos = this.phase;

    while (pos < limit && outCount < out.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = combined[idx];
      const s1 = combined[idx + 1];
      out[outCount] = floatToInt16(s0 + (s1 - s0) * frac);
      outCount += 1;
      pos += ratio;
    }

    const keepFrom = Math.max(0, Math.floor(pos));
    this.tail = combined.slice(keepFrom);
    this.phase = pos - keepFrom;

    return {
      pcm: outCount === out.length ? out : out.subarray(0, outCount),
      rms,
    };
  }
}

export interface VoiceGateDecision {
  speaking: boolean;
  transmit: boolean;
  fadeOut: boolean;
}

/**
 * Voice Activity Detection (VAD) + Discontinuous Transmission (DTX) gate.
 *
 * - Keeps `speaking` UI state responsive with a 380ms hangover.
 * - Uses a conservative low threshold (`0.004` RMS) + 650ms hangover for DTX transmission so soft
 *   speech and word tails are preserved while dead silence stops burning 32 KB/s per peer.
 * - Emits a single `fadeOut` frame when closing the gate so remote playback decays cleanly to zero.
 */
export class VoiceActivityGate {
  private readonly speakingThreshold: number;
  private readonly speakingHangoverMs: number;
  private readonly dtxThreshold: number;
  private readonly dtxHangoverMs: number;

  private lastSpeakingAtMs = -Infinity;
  private lastVoiceAtMs = -Infinity;
  private wasTransmitting = false;

  constructor(opts?: {
    speakingThreshold?: number;
    speakingHangoverMs?: number;
    dtxThreshold?: number;
    dtxHangoverMs?: number;
  }) {
    this.speakingThreshold = opts?.speakingThreshold ?? 0.015;
    this.speakingHangoverMs = opts?.speakingHangoverMs ?? 380;
    this.dtxThreshold = opts?.dtxThreshold ?? 0.004;
    this.dtxHangoverMs = opts?.dtxHangoverMs ?? 650;
  }

  reset() {
    this.lastSpeakingAtMs = -Infinity;
    this.lastVoiceAtMs = -Infinity;
    this.wasTransmitting = false;
  }

  evaluate(rms: number, nowMs: number, forceTransmit = false): VoiceGateDecision {
    if (rms >= this.speakingThreshold) {
      this.lastSpeakingAtMs = nowMs;
    }
    if (rms >= this.dtxThreshold) {
      this.lastVoiceAtMs = nowMs;
    }

    const speaking = nowMs - this.lastSpeakingAtMs < this.speakingHangoverMs;
    const activeVoice = forceTransmit || nowMs - this.lastVoiceAtMs < this.dtxHangoverMs;

    if (activeVoice) {
      this.wasTransmitting = true;
      return { speaking, transmit: true, fadeOut: false };
    }

    if (this.wasTransmitting) {
      this.wasTransmitting = false;
      return { speaking, transmit: true, fadeOut: true };
    }

    return { speaking, transmit: false, fadeOut: false };
  }
}

/** Linearly fade an Int16 PCM chunk down to 0 so DTX gate closure never clicks. */
export function applyInt16FadeOut(pcm: Int16Array): Int16Array {
  const len = pcm.length;
  if (len <= 1) return pcm;
  for (let i = 0; i < len; i += 1) {
    const gain = 1 - i / (len - 1);
    pcm[i] = Math.round(pcm[i] * gain);
  }
  return pcm;
}
