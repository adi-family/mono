import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { StreamingPcmResampler, VoiceActivityGate, applyInt16FadeOut } from "./call-audio";

describe("StreamingPcmResampler", () => {
  it("preserves exact sample count across 128-sample 48kHz AudioWorklet blocks without drift", () => {
    const resampler = new StreamingPcmResampler(16_000);
    const totalBlocks = 300; // 38,400 samples @ 48kHz = 0.8s -> 12,800 samples @ 16kHz
    let totalOut = 0;

    for (let b = 0; b < totalBlocks; b += 1) {
      const block = new Float32Array(128);
      for (let i = 0; i < 128; i += 1) {
        const sampleIndex = b * 128 + i;
        block[i] = Math.sin((sampleIndex / 48_000) * Math.PI * 2 * 440) * 0.6;
      }
      const { pcm, rms } = resampler.process(block, 48_000);
      totalOut += pcm.length;
      assert.ok(rms > 0.3 && rms < 0.6);
    }

    // Old stateless Math.floor(128/3) yielded 12,600 (losing 200 samples!).
    // Streaming resampler must stay within 2 samples of exact 12,800.
    assert.ok(Math.abs(totalOut - 12_800) <= 2, `expected ~12800 samples, got ${totalOut}`);
  });

  it("attenuates above-Nyquist frequencies instead of aliasing full amplitude into voice band", () => {
    const resampler = new StreamingPcmResampler(16_000);
    // 14kHz tone at 48kHz is above 8kHz Nyquist for 16kHz target.
    const input = new Float32Array(4800);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((i / 48_000) * Math.PI * 2 * 14_000) * 0.8;
    }
    const { pcm } = resampler.process(input, 48_000);
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 1) {
      peak = Math.max(peak, Math.abs(pcm[i]) / 0x8000);
    }
    // Anti-aliasing window should strongly attenuate 14kHz (well below 0.8 input amplitude).
    assert.ok(peak < 0.2, `expected 14kHz tone to be attenuated, got peak ${peak}`);
  });

  it("handles 44.1kHz -> 16kHz fractional ratio cleanly", () => {
    const resampler = new StreamingPcmResampler(16_000);
    let totalOut = 0;
    for (let b = 0; b < 441; b += 1) {
      const block = new Float32Array(100); // 44,100 samples = 1.0s
      block.fill(0.25);
      totalOut += resampler.process(block, 44_100).pcm.length;
    }
    assert.ok(Math.abs(totalOut - 16_000) <= 3, `expected ~16000 samples, got ${totalOut}`);
  });
});

describe("VoiceActivityGate", () => {
  it("gates dead silence after hangover with a single fade-out tail frame", () => {
    const gate = new VoiceActivityGate({
      speakingThreshold: 0.015,
      speakingHangoverMs: 300,
      dtxThreshold: 0.004,
      dtxHangoverMs: 600,
    });

    // Initial silence -> do not transmit.
    assert.deepEqual(gate.evaluate(0.001, 1000), {
      speaking: false,
      transmit: false,
      fadeOut: false,
    });

    // Speech starts -> speaking + transmit.
    assert.deepEqual(gate.evaluate(0.05, 1100), {
      speaking: true,
      transmit: true,
      fadeOut: false,
    });

    // 400ms later: speaking hangover (300ms) expired, DTX hangover (600ms) still open.
    assert.deepEqual(gate.evaluate(0.001, 1500), {
      speaking: false,
      transmit: true,
      fadeOut: false,
    });

    // 700ms after last voice: gate closes with a single fadeOut frame.
    assert.deepEqual(gate.evaluate(0.001, 1800), {
      speaking: false,
      transmit: true,
      fadeOut: true,
    });

    // Subsequent silence: suppressed completely.
    assert.deepEqual(gate.evaluate(0.001, 1832), {
      speaking: false,
      transmit: false,
      fadeOut: false,
    });

    // Force-transmit (e.g. shared system audio active) keeps transmit open.
    assert.deepEqual(gate.evaluate(0.001, 1864, true), {
      speaking: false,
      transmit: true,
      fadeOut: false,
    });
  });

  it("fades an Int16 chunk linearly to zero", () => {
    const pcm = new Int16Array([1000, 1000, 1000, 1000, 1000]);
    applyInt16FadeOut(pcm);
    assert.equal(pcm[0], 1000);
    assert.equal(pcm[2], 500);
    assert.equal(pcm[4], 0);
  });
});
