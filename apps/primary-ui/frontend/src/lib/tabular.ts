import * as XLSX from "xlsx";

export interface SheetData {
  name: string;
  rows: string[][];
}

export interface WorkbookData {
  sheets: SheetData[];
}

/** Convert a 0-based column index to spreadsheet letters (0 -> A, 25 -> Z, 26 -> AA). */
export function columnLabel(index: number): string {
  let n = index;
  let out = "";
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

/**
 * Parse RFC-4180 CSV or TSV text into a rectangular-ish 2D string array.
 * Handles quoted fields, escaped quotes (`""`), embedded newlines, and CRLF/LF.
 */
export function parseDelimited(text: string, delimiter: "," | "\t"): string[][] {
  if (!text) return [[""]];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  // Strip UTF-8 BOM if present.
  if (text.charCodeAt(0) === 0xfeff) {
    i = 1;
  }

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      i += 1;
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 2;
    } else if (ch === "\n" || ch === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else {
      field += ch;
      i += 1;
    }
  }

  // Trailing field / row (ignore a single trailing newline that left an empty row).
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return normalizeRows(rows);
}

/** Serialize a 2D string array back into RFC-4180 CSV or TSV text. */
export function serializeDelimited(
  rows: readonly (readonly string[])[],
  delimiter: "," | "\t",
): string {
  const lines = rows.map((row) =>
    row
      .map((cell) => {
        const value = cell ?? "";
        const needsQuote =
          value.includes(delimiter) ||
          value.includes('"') ||
          value.includes("\n") ||
          value.includes("\r");
        if (!needsQuote) return value;
        return `"${value.replaceAll('"', '""')}"`;
      })
      .join(delimiter),
  );
  return `${lines.join("\n")}\n`;
}

/** Ensure every row has the same column count (at least 1x1). */
export function normalizeRows(rows: string[][]): string[][] {
  if (rows.length === 0) return [[""]];
  const maxCols = Math.max(1, ...rows.map((r) => r.length));
  return rows.map((r) => {
    if (r.length === maxCols) return [...r];
    return [...r, ...Array<string>(maxCols - r.length).fill("")];
  });
}

/** Decode a base64-encoded `.xlsx` / `.xls` / `.ods` workbook into editable sheet matrices. */
export function parseXlsxBase64(base64: string): WorkbookData {
  if (!base64.trim()) {
    return { sheets: [{ name: "Sheet1", rows: [[""]] }] };
  }
  const wb = XLSX.read(base64, { type: "base64", cellDates: true });
  const names = wb.SheetNames.length > 0 ? wb.SheetNames : ["Sheet1"];
  const sheets: SheetData[] = names.map((name) => {
    const ws = wb.Sheets[name];
    if (!ws) return { name, rows: [[""]] };
    const raw = XLSX.utils.sheet_to_json<unknown[]>(ws, {
      header: 1,
      defval: "",
      raw: false,
    });
    const rows = raw.map((row) =>
      Array.isArray(row)
        ? row.map((cell) => (cell === null || cell === undefined ? "" : String(cell)))
        : [""],
    );
    return { name, rows: normalizeRows(rows) };
  });
  return { sheets };
}

/** Encode editable sheet matrices back into a base64-encoded `.xlsx` file. */
export function serializeXlsxBase64(workbook: WorkbookData): string {
  const wb = XLSX.utils.book_new();
  const sheets = workbook.sheets.length > 0 ? workbook.sheets : [{ name: "Sheet1", rows: [[""]] }];
  for (const sheet of sheets) {
    const typedRows = sheet.rows.map((row) =>
      row.map((cell) => {
        const trimmed = cell.trim();
        if (trimmed !== "" && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
          const num = Number(trimmed);
          if (Number.isFinite(num) && String(num) === trimmed) {
            return num;
          }
        }
        return cell;
      }),
    );
    const ws = XLSX.utils.aoa_to_sheet(typedRows);
    // Keep sheet names valid for Excel (<= 31 chars, no []:*?/\).
    const safeName = sheet.name.replace(/[\[\]:*?/\\]/g, "_").slice(0, 31) || "Sheet";
    XLSX.utils.book_append_sheet(wb, ws, safeName);
  }
  return XLSX.write(wb, { type: "base64", bookType: "xlsx" }) as string;
}
