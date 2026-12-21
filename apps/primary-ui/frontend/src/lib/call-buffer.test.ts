import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PeerAudioJitterBuffer,
  PendingDecodeSlot,
  VisualPlayoutQueue,
  aggregateBufferStats,
} from "./call-buffer";

function makeChunk(samples = 512, value = 0.5): Float32Array {
  const out = new Float32Array(samples);
  out.fill(value);
  return out;
}

describe("PeerAudioJitterBuffer", () => {
  it("primes chunks up to target buffer before starting playback with fade-in", () => {
    const buf = new PeerAudioJitterBuffer("auto"); // initial target = 140ms, 512 @ 16kHz = 32ms/chunk
    let t = 1.0;

    // First 4 chunks = 128ms (< 140ms): stays in buffering state.
    for (let i = 0; i < 4; i += 1) {
      const actions = buf.push(makeChunk(), 16_000, t);
      assert.equal(actions.length, 0);
      assert.equal(buf.telemetry(t).state, "buffering");
      t += 0.032;
    }

    // 5th chunk reaches 160ms >= 140ms: flushes a single merged buffer with fade-in.
    const actions = buf.push(makeChunk(), 16_000, t);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, "schedule");
    if (actions[0].type === "schedule") {
      assert.equal(actions[0].samples.length, 512 * 5);
      // First sample is faded to 0 (click-free start), later samples are untouched.
      assert.equal(actions[0].samples[0], 0);
      assert.ok(Math.abs(actions[0].samples[200] - 0.5) < 1e-5);
      assert.equal(actions[0].playbackRate, 1.0);
    }
    assert.equal(buf.telemetry(t).state, "playing");
  });

  it("flushes short utterances via tick so audio never stalls when a peer stops talking", () => {
    const buf = new PeerAudioJitterBuffer("balanced"); // 180ms target
    const actions = buf.push(makeChunk(), 16_000, 10.0);
    assert.equal(actions.length, 0);
    assert.equal(buf.telemetry(10.05).state, "buffering");

    // Before target wait elapses: still buffering.
    assert.equal(buf.tick(10.1).length, 0);

    // Once targetMs wait elapses: flushes the buffered chunk.
    const flushed = buf.tick(10.19);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].type, "schedule");
    assert.equal(buf.telemetry(10.19).state, "playing");

    // After playout finishes and idle window elapses: returns cleanly to idle without underruns.
    buf.tick(10.7);
    const stats = buf.telemetry(10.7);
    assert.equal(stats.state, "idle");
    assert.equal(stats.underruns, 0);
  });

  it("adapts target buffer upward on jitter/underrun and avoids counting silence gaps as underruns", () => {
    const buf = new PeerAudioJitterBuffer("auto");
    const initialTarget = buf.getTargetMs();

    // Prime at steady 32ms cadence.
    let t = 0;
    for (let i = 0; i < 5; i += 1) {
      buf.push(makeChunk(), 16_000, t);
      t += 0.032;
    }
    assert.equal(buf.telemetry(t).state, "playing");

    // Simulate a sudden 280ms network stall (< 500ms silence threshold) -> genuine underrun.
    t += 0.28;
    const afterStall = buf.push(makeChunk(), 16_000, t);
    assert.equal(afterStall.length, 0); // Re-enters buffering instead of stuttering immediately!
    const stats = buf.telemetry(t);
    assert.equal(stats.state, "buffering");
    assert.equal(stats.underruns, 1);
    assert.ok(stats.targetMs > initialTarget);

    // Re-prime until playing again.
    for (let i = 0; i < 10 && buf.telemetry(t).state !== "playing"; i += 1) {
      t += 0.032;
      buf.push(makeChunk(), 16_000, t);
    }
    assert.equal(buf.telemetry(t).state, "playing");

    // Now simulate a 2-second mute/silence pause -> should NOT increment underruns.
    const underrunsBefore = buf.telemetry(t).underruns;
    t += 2.0;
    buf.push(makeChunk(), 16_000, t);
    assert.equal(buf.telemetry(t).underruns, underrunsBefore);
  });

  it("treats 0.8s-1.15s conversational DTX pauses cleanly without false underruns or target inflation", () => {
    const buf = new PeerAudioJitterBuffer("auto");
    const initialTarget = buf.getTargetMs();
    let t = 1.0;

    // Simulate repeated phrases separated by 0.8s, 0.95s, and 1.15s pauses (650ms quiet DTX
    // hangover + faded tail + 150ms..500ms silent DTX gap).
    for (const totalPauseSec of [0.8, 0.95, 1.15]) {
      // Active speech (8 chunks = 256ms)
      for (let i = 0; i < 8; i += 1) {
        buf.push(makeChunk(512, 0.4), 16_000, t);
        t += 0.032;
      }
      assert.equal(buf.telemetry(t).state, "playing");

      // 650ms low-level DTX hangover (~20 chunks)
      for (let i = 0; i < 20; i += 1) {
        buf.push(makeChunk(512, 0.001), 16_000, t);
        t += 0.032;
      }
      // Final faded-out DTX tail chunk (linear fade to 0)
      const tail = makeChunk(512, 0.002);
      for (let i = 0; i < tail.length; i += 1) {
        tail[i] *= 1 - i / (tail.length - 1);
      }
      buf.push(tail, 16_000, t);

      // Silent DTX gap (150ms..500ms — inside the 500ms SILENCE_GAP_SEC window!).
      const dtxGapSec = totalPauseSec - 0.65;
      t += dtxGapSec;
      // Intentionally do NOT call tick() for the first pause, and DO call tick() for later ones.
      if (totalPauseSec > 0.9) {
        buf.tick(t - 0.01);
      }

      // Next phrase starts: must NOT count as an underrun or inflate targetMs/jitterMs!
      const targetBeforeResume = buf.getTargetMs();
      buf.push(makeChunk(512, 0.45), 16_000, t);
      t += 0.032;
      const stats = buf.telemetry(t);
      assert.equal(
        stats.underruns,
        0,
        `pause of ${totalPauseSec}s (DTX gap ${dtxGapSec.toFixed(2)}s) must not trigger false underrun`,
      );
      assert.ok(
        stats.targetMs <= targetBeforeResume && stats.targetMs <= initialTarget,
        `pause of ${totalPauseSec}s must not inflate targetMs (got ${stats.targetMs}, before ${targetBeforeResume})`,
      );
      assert.ok(stats.jitterMs < 10, `jitterMs should stay low, got ${stats.jitterMs}`);
    }
  });

  it("supports 24kHz audio chunks accurately", () => {
    const buf = new PeerAudioJitterBuffer("low"); // 80ms target
    let t = 5.0;
    // 768 samples @ 24kHz = 32ms per chunk -> 3 chunks = 96ms >= 80ms
    assert.equal(buf.push(makeChunk(768, 0.3), 24_000, t).length, 0);
    t += 0.032;
    assert.equal(buf.push(makeChunk(768, 0.3), 24_000, t).length, 0);
    t += 0.032;
    const actions = buf.push(makeChunk(768, 0.3), 24_000, t);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, "schedule");
    if (actions[0].type === "schedule") {
      assert.equal(actions[0].sampleRate, 24_000);
      assert.equal(actions[0].samples.length, 768 * 3);
    }
  });

  it("uses gentle playbackRate catch-up on bursts and emits reset on extreme backlog", () => {
    const buf = new PeerAudioJitterBuffer("low"); // target = 80ms
    // Prime with 3 chunks (96ms) arriving instantaneously (burst at t=0).
    buf.push(makeChunk(), 16_000, 0);
    buf.push(makeChunk(), 16_000, 0.001);
    const primed = buf.push(makeChunk(), 16_000, 0.002);
    assert.equal(primed.length, 1);

    // Push a small burst of 4 more chunks (adds +128ms -> lead ~240ms, above target+55ms)
    let sawSpeedup = false;
    for (let i = 0; i < 4; i += 1) {
      const actions = buf.push(makeChunk(), 16_000, 0.005 + i * 0.001);
      for (const a of actions) {
        if (a.type === "schedule" && a.playbackRate > 1.0) {
          sawSpeedup = true;
          assert.ok(a.playbackRate <= 1.08);
        }
      }
    }
    assert.ok(sawSpeedup, "expected gentle playbackRate speedup when buffered lead exceeds target");

    // Now push many more chunks at once to exceed hardMaxLeadMs -> emits reset before re-priming.
    let sawReset = false;
    for (let i = 0; i < 20; i += 1) {
      const actions = buf.push(makeChunk(), 16_000, 0.01 + i * 0.001);
      if (actions.some((a) => a.type === "reset")) {
        sawReset = true;
        break;
      }
    }
    assert.ok(sawReset, "expected explicit reset action on extreme backlog");
    assert.ok(buf.telemetry(0.05).droppedFrames >= 1);
  });
});

describe("VisualPlayoutQueue & PendingDecodeSlot", () => {
  it("smooths bursty visual frames, caps buffer size, and disposes evicted frames", () => {
    const disposed: number[] = [];
    const queue = new VisualPlayoutQueue<number>({
      maxFrames: 3,
      minSpacingMs: 50,
      dispose: (id) => disposed.push(id),
    });

    // 4 frames arrive in a burst at t=1000ms with 100ms target delay -> frame 1 evicted & disposed.
    queue.enqueue(1, 1000, 100);
    queue.enqueue(2, 1002, 100);
    queue.enqueue(3, 1004, 100);
    queue.enqueue(4, 1006, 100);
    assert.deepEqual(disposed, [1]);
    assert.equal(queue.size(), 3);

    // Before target delay elapses: nothing ready yet.
    assert.equal(queue.popReady(1090), null);

    // At t=1160ms: frame 2 is ready (scheduled at 1150ms), frames 3 & 4 remain buffered.
    assert.equal(queue.popReady(1160), 2);
    assert.equal(queue.size(), 2);

    // Jumping far ahead returns the newest due frame and disposes the skipped intermediate frame.
    assert.equal(queue.popReady(2000), 4);
    assert.deepEqual(disposed, [1, 3]);
    assert.equal(queue.size(), 0);
  });

  it("retains the latest raw frame while async decoding is in flight", () => {
    const slot = new PendingDecodeSlot<string>();
    assert.equal(slot.submit("frame-1"), "frame-1");
    assert.equal(slot.submit("frame-2"), null);
    assert.equal(slot.submit("frame-3"), null);
    assert.equal(slot.droppedCount, 1); // frame-2 superseded by frame-3

    // When frame-1 finishes, frame-3 (latest!) is immediately returned.
    assert.equal(slot.finish(), "frame-3");
    assert.equal(slot.finish(), null);
  });

  it("aggregates peer buffer telemetry cleanly", () => {
    const stats = aggregateBufferStats("auto", [
      {
        state: "playing",
        bufferedMs: 140,
        targetMs: 150,
        jitterMs: 12,
        underruns: 0,
        droppedFrames: 0,
      },
      {
        state: "buffering",
        bufferedMs: 80,
        targetMs: 190,
        jitterMs: 35,
        underruns: 2,
        droppedFrames: 1,
      },
    ]);
    assert.equal(stats.state, "buffering");
    assert.equal(stats.bufferedMs, 110);
    assert.equal(stats.targetMs, 190);
    assert.equal(stats.jitterMs, 35);
    assert.equal(stats.underruns, 2);
    assert.equal(stats.droppedFrames, 1);
    assert.equal(stats.bufferingPeers, 1);
  });
});
