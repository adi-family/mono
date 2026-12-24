/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createHistory, pushHistory, redoHistory, undoHistory } from "./undo-history";

/** The history of a document that was opened as the first version and edited into each other one. */
function edited<T>([opened, ...edits]: T[]) {
  return edits.reduce((h, next) => pushHistory(h, next), createHistory(opened));
}

describe("undo-history", () => {
  test("pushes snapshots and supports undo/redo", () => {
    let h = createHistory("a");
    h = pushHistory(h, "ab");
    h = pushHistory(h, "abc");
    assert.equal(h.present, "abc");
    assert.deepEqual(h.past, ["a", "ab"]);

    h = undoHistory(h);
    assert.equal(h.present, "ab");
    assert.deepEqual(h.future, ["abc"]);

    h = undoHistory(h);
    assert.equal(h.present, "a");
    assert.deepEqual(h.future, ["ab", "abc"]);

    // Further undo is a no-op.
    assert.equal(undoHistory(h).present, "a");

    h = redoHistory(h);
    assert.equal(h.present, "ab");

    // A new edit clears redo future.
    h = pushHistory(h, "ab!");
    assert.equal(h.present, "ab!");
    assert.deepEqual(h.future, []);
  });

  test("coalesces rapid edits into one undo step", () => {
    let h = createHistory("hello");
    h = pushHistory(h, "hello w");
    h = pushHistory(h, "hello wo", { coalesce: true });
    h = pushHistory(h, "hello wor", { coalesce: true });
    h = pushHistory(h, "hello world", { coalesce: true });
    assert.equal(h.present, "hello world");
    assert.deepEqual(h.past, ["hello"]);

    h = undoHistory(h);
    assert.equal(h.present, "hello");
  });

  test("keeps the newest steps of a large document, up to 60 million characters", () => {
    // Every version has a length of its own, which tells them apart. The newest 30 steps fit.
    const lengths = Array.from({ length: 101 }, (_, n) => 2_000_000 - 2 * n);
    const newest = lengths.slice(70, 100);
    let h = edited(lengths.map((length) => "xy".repeat(length / 2)));
    const kept = () => h.past.map((step) => step.length);
    assert.deepEqual(kept(), newest);

    for (const length of [...newest].reverse()) {
      h = undoHistory(h);
      assert.equal(h.present.length, length);
    }
    assert.deepEqual(kept(), []);

    for (const length of lengths.slice(71)) {
      h = redoHistory(h);
      assert.equal(h.present.length, length);
    }
    assert.deepEqual(kept(), newest);
  });

  test("keeps the last step when it is over the limit by itself", () => {
    let h = edited(["opened", "xy".repeat(30_000_001), "cleared"]);
    assert.deepEqual(
      h.past.map((step) => step.length),
      [60_000_002],
    );
    h = pushHistory(h, "typed");
    assert.deepEqual(h.past, ["cleared"]);
  });

  test("keeps 200 steps of short text, and of a deck with a large picture that they share", () => {
    const versions = Array.from({ length: 301 }, (_, n) => n);
    const text = edited(versions.map((n) => `line ${n}`));
    assert.deepEqual([text.past.length, text.past[0]], [200, "line 100"]);

    const picture = "xy".repeat(1_000_000);
    const deck = edited(versions.map((n) => ({ picture, notes: `line ${n}` })));
    assert.deepEqual([deck.past.length, deck.past[0].notes], [200, "line 100"]);
  });
});
