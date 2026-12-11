/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { defaultModeForKind, fileKindForPath, supportedModesForKind } from "./files";
import {
  columnLabel,
  parseDelimited,
  parseXlsxBase64,
  serializeDelimited,
  serializeXlsxBase64,
} from "./tabular";

describe("fileKindForPath & modes", () => {
  test("classifies rich/data formats and selects default modes", () => {
    for (const [path, kind, hasInteractive, hasSplit, expectedDefault] of [
      ["samples/budget.xlsx", "xlsx", true, false, "interactive"],
      ["samples/notes.docx", "docx", true, false, "interactive"],
      ["samples/guide.docs", "docs", true, true, "interactive"],
      ["samples/readme.md", "md", false, true, "split"],
      ["samples/metrics.csv", "csv", true, true, "interactive"],
      ["samples/events.tsv", "tsv", true, true, "interactive"],
      ["samples/demo.sqlite", "sqlite", true, false, "interactive"],
      ["db/global.db", "sqlite", true, false, "interactive"],
    ] as const) {
      assert.equal(fileKindForPath(path), kind);
      assert.equal(defaultModeForKind(kind), expectedDefault);
      assert.equal(supportedModesForKind(kind).interactive, hasInteractive);
      assert.equal(supportedModesForKind(kind).split, hasSplit);
      assert.equal(supportedModesForKind(kind).view, true);
      assert.equal(supportedModesForKind(kind).raw, true);
      assert.equal(supportedModesForKind(kind).diff, kind !== "sqlite");
    }
  });

  test("falls back to text/raw for code and config files", () => {
    assert.equal(fileKindForPath("config/settings.toml"), "text");
    assert.equal(defaultModeForKind("text"), "raw");
    assert.equal(supportedModesForKind("text").interactive, false);
    assert.equal(supportedModesForKind("text").view, true);
    assert.equal(supportedModesForKind("text").raw, true);
    assert.equal(supportedModesForKind("text").diff, true);
  });
});

describe("tabular codecs", () => {
  test("columnLabel converts indices to Excel letters", () => {
    assert.equal(columnLabel(0), "A");
    assert.equal(columnLabel(25), "Z");
    assert.equal(columnLabel(26), "AA");
    assert.equal(columnLabel(27), "AB");
  });

  test("CSV round-trips quoted commas, quotes, and newlines", () => {
    const rows = [
      ["Name", "Note", "Amount"],
      ["Alpha, Inc.", 'Said "hello"', "123.45"],
      ["Beta", "Line 1\nLine 2", "67"],
    ];
    const csv = serializeDelimited(rows, ",");
    assert.deepEqual(parseDelimited(csv, ","), rows);
  });

  test("TSV round-trips tab-delimited rows", () => {
    const rows = [
      ["id", "title", "status"],
      ["1", "Build viewer", "done"],
      ["2", "Add SQLite", "active"],
    ];
    const tsv = serializeDelimited(rows, "\t");
    assert.deepEqual(parseDelimited(tsv, "\t"), rows);
  });

  test("XLSX round-trips multiple sheets via base64", () => {
    const workbook = {
      sheets: [
        {
          name: "Budget",
          rows: [
            ["Category", "Planned", "Actual"],
            ["Infra", "1200", "1150"],
            ["Tools", "450", "490"],
          ],
        },
        {
          name: "Notes",
          rows: [
            ["Owner", "Summary"],
            ["ADI", "Q4 review"],
          ],
        },
      ],
    };
    const b64 = serializeXlsxBase64(workbook);
    const parsed = parseXlsxBase64(b64);
    assert.deepEqual(
      parsed.sheets.map((s) => s.name),
      ["Budget", "Notes"],
    );
    assert.deepEqual(parsed.sheets[0].rows, workbook.sheets[0].rows);
    assert.deepEqual(parsed.sheets[1].rows, workbook.sheets[1].rows);
  });
});
