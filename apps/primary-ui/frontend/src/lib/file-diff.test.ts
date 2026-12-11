/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  buildSplitRows,
  computeLineDiff,
  formatHtmlForDiff,
  formatWorkbookForDiff,
} from "./file-diff";

describe("computeLineDiff", () => {
  test("reports no changes for identical text", () => {
    const res = computeLineDiff("a\nb\nc", "a\nb\nc");
    assert.equal(res.hasChanges, false);
    assert.equal(res.additions, 0);
    assert.equal(res.deletions, 0);
    assert.equal(res.hunks.length, 0);
    assert.equal(res.lines.length, 3);
    assert.deepEqual(
      res.lines.map((l) => [l.type, l.oldLineNumber, l.newLineNumber, l.content]),
      [
        ["context", 1, 1, "a"],
        ["context", 2, 2, "b"],
        ["context", 3, 3, "c"],
      ],
    );
  });

  test("tracks additions, deletions, line numbers, and inline segments", () => {
    const oldText = ["alpha", "const count = 1;", "omega"].join("\n");
    const newText = ["alpha", "const count = 42;", "extra", "omega"].join("\n");
    const res = computeLineDiff(oldText, newText);

    assert.equal(res.hasChanges, true);
    assert.equal(res.deletions, 1);
    assert.equal(res.additions, 2);

    const del = res.lines.find((l) => l.type === "deletion");
    const add = res.lines.find((l) => l.type === "addition");
    assert.ok(del);
    assert.ok(add);
    assert.equal(del.oldLineNumber, 2);
    assert.equal(add.newLineNumber, 2);
    assert.ok(del.segments?.some((s) => s.changed && s.text === "1"));
    assert.ok(add.segments?.some((s) => s.changed && s.text === "42"));
  });

  test("collapses distant unchanged lines into separate hunks with context", () => {
    const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const next = [...base];
    next[1] = "line 2 edited";
    next[18] = "line 19 edited";

    const res = computeLineDiff(base.join("\n"), next.join("\n"), 2);
    assert.equal(res.hunks.length, 2);
    assert.equal(res.hunks[0].collapsedBefore, 0);
    assert.ok(res.hunks[1].collapsedBefore > 0);
    assert.equal(res.additions, 2);
    assert.equal(res.deletions, 2);
  });

  test("aligns side-by-side split rows for paired and unpaired edits", () => {
    const res = computeLineDiff("a\nb\nc", "a\nB1\nB2\nc");
    const rows = buildSplitRows(res.lines);
    assert.equal(rows.length, 4);
    assert.equal(rows[0].left?.content, "a");
    assert.equal(rows[0].right?.content, "a");
    assert.equal(rows[1].left?.content, "b");
    assert.equal(rows[1].right?.content, "B1");
    assert.equal(rows[2].left, null);
    assert.equal(rows[2].right?.content, "B2");
    assert.equal(rows[3].left?.content, "c");
    assert.equal(rows[3].right?.content, "c");
  });
});

describe("binary/rich diff formatters", () => {
  test("formatWorkbookForDiff renders deterministic sheet and row lines", () => {
    const text = formatWorkbookForDiff({
      sheets: [
        {
          name: "Budget",
          rows: [
            ["Item", "Amount"],
            ["Hosting", "120"],
          ],
        },
      ],
    });
    assert.equal(text, "=== Sheet: Budget ===\n1: Item\t| Amount\n2: Hosting\t| 120");
  });

  test("formatHtmlForDiff splits block-level HTML tags onto separate lines", () => {
    const html = "<h1>Title</h1><p>First paragraph.</p><p>Second paragraph.</p>";
    const formatted = formatHtmlForDiff(html);
    assert.equal(formatted, "<h1>Title</h1>\n<p>First paragraph.</p>\n<p>Second paragraph.</p>");
  });
});
