import type { PresentationData } from "./pptx-codec";
import type { WorkbookData } from "./tabular";

export interface DiffSegment {
  text: string;
  changed: boolean;
}

export interface DiffLine {
  type: "context" | "addition" | "deletion";
  content: string;
  oldLineNumber?: number;
  newLineNumber?: number;
  segments?: DiffSegment[];
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
  collapsedBefore: number;
}

export interface SplitDiffRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

export interface FileDiffResult {
  lines: DiffLine[];
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  hasChanges: boolean;
}

/** Max DP cells before falling back to a coarse prefix/suffix diff to keep UI responsive. */
const MAX_LCS_CELLS = 2_000_000;

function splitLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replaceAll("\r\n", "\n");
  return normalized.split("\n");
}

/** Compute inline word/punctuation segments for a paired deletion and addition line. */
function computeInlineSegments(
  oldLine: string,
  newLine: string,
): { oldSegments: DiffSegment[]; newSegments: DiffSegment[] } | null {
  if (oldLine === newLine) return null;
  // Skip very long lines to keep inline diffing instantaneous.
  if (oldLine.length > 1000 || newLine.length > 1000) return null;

  const tokenize = (s: string) => s.match(/\w+|\s+|[^\w\s]/g) ?? [];
  const a = tokenize(oldLine);
  const b = tokenize(newLine);
  if (a.length * b.length > 40_000) return null;

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;

  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const aMid = a.slice(start, aEnd);
  const bMid = b.slice(start, bEnd);
  const m = aMid.length;
  const n = bMid.length;

  const dp = new Uint32Array((m + 1) * (n + 1));
  const cols = n + 1;
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (aMid[i] === bMid[j]) {
        dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
      } else {
        const down = dp[(i + 1) * cols + j];
        const right = dp[i * cols + (j + 1)];
        dp[i * cols + j] = down >= right ? down : right;
      }
    }
  }

  const oldSegs: DiffSegment[] = [];
  const newSegs: DiffSegment[] = [];
  const push = (list: DiffSegment[], text: string, changed: boolean) => {
    if (!text) return;
    const prev = list[list.length - 1];
    if (prev && prev.changed === changed) {
      prev.text += text;
    } else {
      list.push({ text, changed });
    }
  };

  if (start > 0) {
    const prefix = a.slice(0, start).join("");
    push(oldSegs, prefix, false);
    push(newSegs, prefix, false);
  }

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aMid[i] === bMid[j]) {
      push(oldSegs, aMid[i], false);
      push(newSegs, bMid[j], false);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      push(oldSegs, aMid[i], true);
      i += 1;
    } else {
      push(newSegs, bMid[j], true);
      j += 1;
    }
  }
  while (i < m) {
    push(oldSegs, aMid[i], true);
    i += 1;
  }
  while (j < n) {
    push(newSegs, bMid[j], true);
    j += 1;
  }

  if (aEnd < a.length) {
    const suffix = a.slice(aEnd).join("");
    push(oldSegs, suffix, false);
    push(newSegs, suffix, false);
  }

  return { oldSegments: oldSegs, newSegments: newSegs };
}

/** Attach inline word-level diff segments to paired deletion/addition blocks. */
function attachInlineSegments(lines: DiffLine[]): void {
  let idx = 0;
  while (idx < lines.length) {
    if (lines[idx].type !== "deletion") {
      idx += 1;
      continue;
    }
    const delStart = idx;
    while (idx < lines.length && lines[idx].type === "deletion") idx += 1;
    const addStart = idx;
    while (idx < lines.length && lines[idx].type === "addition") idx += 1;
    const delCount = addStart - delStart;
    const addCount = idx - addStart;
    const pairs = Math.min(delCount, addCount);
    for (let k = 0; k < pairs; k += 1) {
      const delLine = lines[delStart + k];
      const addLine = lines[addStart + k];
      const res = computeInlineSegments(delLine.content, addLine.content);
      if (res) {
        delLine.segments = res.oldSegments;
        addLine.segments = res.newSegments;
      }
    }
  }
}

/** Group raw diff lines into unified hunks with `contextLines` surrounding each change. */
function buildHunks(lines: DiffLine[], contextLines: number): DiffHunk[] {
  const changedIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].type !== "context") changedIndices.push(i);
  }
  if (changedIndices.length === 0) return [];

  const ranges: { start: number; end: number }[] = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(lines.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const hunks: DiffHunk[] = [];
  let prevEnd = -1;
  for (const range of ranges) {
    const slice = lines.slice(range.start, range.end + 1);
    const firstOld = slice.find((l) => l.oldLineNumber !== undefined)?.oldLineNumber ?? 1;
    const firstNew = slice.find((l) => l.newLineNumber !== undefined)?.newLineNumber ?? 1;
    const oldCount = slice.filter((l) => l.type !== "addition").length;
    const newCount = slice.filter((l) => l.type !== "deletion").length;
    hunks.push({
      oldStart: firstOld,
      oldCount,
      newStart: firstNew,
      newCount,
      lines: slice,
      collapsedBefore: range.start - (prevEnd + 1),
    });
    prevEnd = range.end;
  }
  return hunks;
}

/** Compute a full line-by-line diff, unified hunks, and stats between `oldText` and `newText`. */
export function computeLineDiff(
  oldText: string,
  newText: string,
  contextLines = 3,
): FileDiffResult {
  if (oldText === newText) {
    const unchanged = splitLines(oldText).map<DiffLine>((content, i) => ({
      type: "context",
      content,
      oldLineNumber: i + 1,
      newLineNumber: i + 1,
    }));
    return {
      lines: unchanged,
      hunks: [],
      additions: 0,
      deletions: 0,
      hasChanges: false,
    };
  }

  const a = splitLines(oldText);
  const b = splitLines(newText);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }

  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const lines: DiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;

  for (let i = 0; i < prefix; i += 1) {
    lines.push({
      type: "context",
      content: a[i],
      oldLineNumber: oldLine++,
      newLineNumber: newLine++,
    });
  }

  const aMid = a.slice(prefix, aEnd);
  const bMid = b.slice(prefix, bEnd);
  const m = aMid.length;
  const n = bMid.length;

  let additions = 0;
  let deletions = 0;

  if (m === 0) {
    for (const content of bMid) {
      lines.push({ type: "addition", content, newLineNumber: newLine++ });
      additions += 1;
    }
  } else if (n === 0) {
    for (const content of aMid) {
      lines.push({ type: "deletion", content, oldLineNumber: oldLine++ });
      deletions += 1;
    }
  } else if (m * n > MAX_LCS_CELLS) {
    // Coarse fallback for very large changed regions.
    for (const content of aMid) {
      lines.push({ type: "deletion", content, oldLineNumber: oldLine++ });
      deletions += 1;
    }
    for (const content of bMid) {
      lines.push({ type: "addition", content, newLineNumber: newLine++ });
      additions += 1;
    }
  } else {
    const cols = n + 1;
    const dp = new Uint32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aMid[i] === bMid[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * cols + j];
          const right = dp[i * cols + (j + 1)];
          dp[i * cols + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        lines.push({
          type: "context",
          content: aMid[i],
          oldLineNumber: oldLine++,
          newLineNumber: newLine++,
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        lines.push({
          type: "deletion",
          content: aMid[i],
          oldLineNumber: oldLine++,
        });
        deletions += 1;
        i += 1;
      } else {
        lines.push({
          type: "addition",
          content: bMid[j],
          newLineNumber: newLine++,
        });
        additions += 1;
        j += 1;
      }
    }
    while (i < m) {
      lines.push({ type: "deletion", content: aMid[i], oldLineNumber: oldLine++ });
      deletions += 1;
      i += 1;
    }
    while (j < n) {
      lines.push({ type: "addition", content: bMid[j], newLineNumber: newLine++ });
      additions += 1;
      j += 1;
    }
  }

  for (let i = aEnd; i < a.length; i += 1) {
    lines.push({
      type: "context",
      content: a[i],
      oldLineNumber: oldLine++,
      newLineNumber: newLine++,
    });
  }

  attachInlineSegments(lines);
  const hunks = buildHunks(lines, contextLines);

  return {
    lines,
    hunks,
    additions,
    deletions,
    hasChanges: additions > 0 || deletions > 0,
  };
}

/** Convert a sequence of unified diff lines into aligned side-by-side rows. */
export function buildSplitRows(lines: readonly DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.type === "context") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].type === "deletion") {
      dels.push(lines[i]);
      i += 1;
    }
    while (i < lines.length && lines[i].type === "addition") {
      adds.push(lines[i]);
      i += 1;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      rows.push({
        left: dels[k] ?? null,
        right: adds[k] ?? null,
      });
    }
  }
  return rows;
}

/** Format an XLSX workbook into deterministic, readable sheet/row lines for diffing. */
export function formatWorkbookForDiff(workbook: WorkbookData | null): string {
  if (!workbook || workbook.sheets.length === 0) return "";
  const blocks: string[] = [];
  for (const sheet of workbook.sheets) {
    const sheetLines = [`=== Sheet: ${sheet.name} ===`];
    sheet.rows.forEach((row, rowIdx) => {
      const cells = row.map((cell) => cell.replaceAll("\n", "\\n")).join("\t| ");
      sheetLines.push(`${rowIdx + 1}: ${cells}`);
    });
    blocks.push(sheetLines.join("\n"));
  }
  return blocks.join("\n\n");
}

/** Format compact HTML (e.g. DOCX output) with block-level line breaks for readable line diffs. */
export function formatHtmlForDiff(html: string): string {
  if (!html) return "";
  return html
    .replace(
      /(<\/(?:p|h[1-6]|div|li|ul|ol|blockquote|tr|table|thead|tbody|pre|section|article)>|<br\s*\/?>|<hr\s*\/?>)/gi,
      "$1\n",
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Format a PPTX presentation into deterministic, readable slide-by-slide lines for diffing. */
export function formatPresentationForDiff(presentation: PresentationData | null): string {
  if (!presentation || presentation.slides.length === 0) return "";
  const blocks: string[] = [];
  presentation.slides.forEach((slide, slideIdx) => {
    const lines = [`=== Slide ${slideIdx + 1} (bg: ${slide.background ?? "#ffffff"}) ===`];
    slide.elements.forEach((el, elIdx) => {
      if (el.kind === "text" || el.kind === "shape") {
        const label = el.kind === "shape" ? `Shape(${el.shape})` : (el.role ?? "Text");
        const content = el.paragraphs.map((p) => `${p.bullet ? "• " : ""}${p.text}`).join(" / ");
        lines.push(`  [${elIdx + 1}] ${label}: ${content}`);
      } else if (el.kind === "table") {
        lines.push(`  [${elIdx + 1}] Table (${el.rows.length} rows):`);
        el.rows.forEach((row, ri) => {
          lines.push(`    ${ri + 1}: ${row.join(" | ")}`);
        });
      } else if (el.kind === "image") {
        lines.push(`  [${elIdx + 1}] Image: ${el.alt ?? "embedded image"}`);
      }
    });
    if (slide.notes.trim()) {
      lines.push(`  Notes: ${slide.notes.replaceAll("\n", " ")}`);
    }
    blocks.push(lines.join("\n"));
  });
  return blocks.join("\n\n");
}
