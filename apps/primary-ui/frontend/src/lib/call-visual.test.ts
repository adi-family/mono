import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AdaptiveVideoController, ScreenChangeDetector, computeRgbaLumaDiff } from "./call-visual";

function solidRgba(pixels: number, level: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(pixels * 4);
  for (let i = 0; i < pixels; i += 1) {
    out[i * 4] = level;
    out[i * 4 + 1] = level;
    out[i * 4 + 2] = level;
    out[i * 4 + 3] = 255;
  }
  return out;
}

describe("ScreenChangeDetector", () => {
  it("skips static frames, sends crisp refinement after idle, and responds to forceRefresh", () => {
    const detector = new ScreenChangeDetector({
      changeThreshold: 0.002,
      refineDelayMs: 250,
      keepaliveMs: 4000,
    });

    const frameA = solidRgba(64, 40);
    const frameB = solidRgba(64, 200);

    // First frame always sends in responsive motion mode.
    const d1 = detector.evaluate(frameA, 1000);
    assert.equal(d1.send, true);
    assert.equal(d1.reason, "changed");
    assert.equal(d1.maxWidth, 1280);

    // Identical frame 100ms later -> skipped (before refine delay).
    const d2 = detector.evaluate(frameA, 1100);
    assert.equal(d2.send, false);
    assert.equal(d2.reason, "skip");

    // Identical frame 300ms after change -> sends high-detail crisp refinement!
    const d3 = detector.evaluate(frameA, 1300);
    assert.equal(d3.send, true);
    assert.equal(d3.reason, "refine");
    assert.equal(d3.maxWidth, 1600);
    assert.ok(d3.quality > d1.quality);

    // Still identical 500ms later -> skipped completely.
    const d4 = detector.evaluate(frameA, 1800);
    assert.equal(d4.send, false);
    assert.equal(d4.reason, "skip");

    // Force refresh (e.g. peer joined) -> sends crisp frame immediately.
    detector.forceRefresh();
    const d5 = detector.evaluate(frameA, 1900);
    assert.equal(d5.send, true);
    assert.equal(d5.reason, "forced");
    assert.equal(d5.maxWidth, 1600);

    // Keepalive after 4000ms of inactivity.
    const d6 = detector.evaluate(frameA, 6000);
    assert.equal(d6.send, true);
    assert.equal(d6.reason, "keepalive");

    // Content changes -> back to responsive motion mode.
    const d7 = detector.evaluate(frameB, 6100);
    assert.equal(d7.send, true);
    assert.equal(d7.reason, "changed");
    assert.equal(d7.maxWidth, 1280);
  });

  it("ignores tiny sub-threshold dither noise", () => {
    const a = solidRgba(64, 100);
    const b = solidRgba(64, 102); // delta = 2 <= noise floor of 3
    assert.equal(computeRgbaLumaDiff(a, b), 0);
  });
});

describe("AdaptiveVideoController", () => {
  it("steps down on backpressure, slows when tab hidden, and recovers on clear links", () => {
    const ctrl = new AdaptiveVideoController();
    const maxBuf = 96 * 1024;
    const initialWidth = ctrl.currentTier().maxWidth;

    // Backpressure above ceiling -> skips send and steps down quality.
    const congested = ctrl.decide(maxBuf + 1024, maxBuf, 1000, false);
    assert.equal(congested.send, false);
    assert.ok(congested.tier.maxWidth < initialWidth);

    // When tab is hidden, camera throttles down to >= 500ms spacing.
    const firstHidden = ctrl.decide(0, maxBuf, 2000, true);
    assert.equal(firstHidden.send, true);
    const tooSoonHidden = ctrl.decide(0, maxBuf, 2200, true);
    assert.equal(tooSoonHidden.send, false);
    const okHidden = ctrl.decide(0, maxBuf, 2600, true);
    assert.equal(okHidden.send, true);

    // Sustained clear link steps back up to max tier.
    let t = 3000;
    for (let i = 0; i < 60; i += 1) {
      ctrl.decide(0, maxBuf, t, false);
      t += 100;
    }
    assert.equal(ctrl.currentTier().maxWidth, 640);
  });
});
