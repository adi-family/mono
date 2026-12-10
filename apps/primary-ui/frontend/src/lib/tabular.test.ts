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
  test("classifies interactive formats and defaults to interactive mode", () => {
    for (const [path, kind, hasSplit] of [
      ["samples/budget.xlsx", "xlsx", false],
      ["samples/notes.docx", "docx", false],
      ["samples/guide.docs", "docs", true],
      ["samples/readme.md", "md", true],
      ["samples/metrics.csv", "csv", true],
      ["samples/events.tsv", "tsv", true],
      ["samples/demo.sqlite", "sqlite", false],
      ["db/global.db", "sqlite", false],
    ] as const) {
      assert.equal(fileKindForPath(path), kind);
      assert.equal(defaultModeForKind(kind), "interactive");
      assert.equal(supportedModesForKind(kind).interactive, true);
      assert.equal(supportedModesForKind(kind).split, hasSplit);
      assert.equal(supportedModesForKind(kind).view, true);
      assert.equal(supportedModesForKind(kind).raw, true);
    }
  });

  test("falls back to text/raw for code and config files", () => {
    assert.equal(fileKindForPath("config/settings.toml"), "text");
    assert.equal(defaultModeForKind("text"), "raw");
    assert.equal(supportedModesForKind("text").interactive, false);
    assert.equal(supportedModesForKind("text").view, true);
    assert.equal(supportedModesForKind("text").raw, true);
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
