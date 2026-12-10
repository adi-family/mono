/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createHistory, pushHistory, redoHistory, undoHistory } from "./undo-history";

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
});
