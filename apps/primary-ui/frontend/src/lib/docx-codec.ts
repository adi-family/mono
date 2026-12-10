import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type FileChild,
} from "docx";
import mammoth from "mammoth/mammoth.browser";

/** Convert a standard base64 string to an ArrayBuffer. */
export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/** Convert a base64-encoded `.docx` binary into clean semantic HTML via Mammoth. */
export async function decodeDocxBase64ToHtml(base64: string): Promise<string> {
  if (!base64.trim()) return "<p></p>";
  const arrayBuffer = base64ToArrayBuffer(base64);
  const result = await mammoth.convertToHtml({ arrayBuffer });
  return result.value || "<p></p>";
}

interface InlineStyle {
  bold?: boolean;
  italics?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
}

function collectRuns(node: Node, style: InlineStyle = {}): TextRun[] {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? "";
    if (!text) return [];
    return [
      new TextRun({
        text,
        bold: style.bold,
        italics: style.italics,
        underline: style.underline ? {} : undefined,
        strike: style.strike,
        font: style.code ? "Courier New" : undefined,
      }),
    ];
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return [];
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (tag === "br") {
    return [new TextRun({ break: 1 })];
  }
  const nextStyle: InlineStyle = {
    bold: style.bold || tag === "strong" || tag === "b",
    italics: style.italics || tag === "em" || tag === "i",
    underline: style.underline || tag === "u",
    strike: style.strike || tag === "s" || tag === "del" || tag === "strike",
    code: style.code || tag === "code",
  };
  const runs: TextRun[] = [];
  for (const child of Array.from(el.childNodes)) {
    runs.push(...collectRuns(child, nextStyle));
  }
  return runs;
}

function headingForTag(tag: string) {
  switch (tag) {
    case "h1":
      return HeadingLevel.HEADING_1;
    case "h2":
      return HeadingLevel.HEADING_2;
    case "h3":
      return HeadingLevel.HEADING_3;
    case "h4":
      return HeadingLevel.HEADING_4;
    case "h5":
      return HeadingLevel.HEADING_5;
    case "h6":
      return HeadingLevel.HEADING_6;
    default:
      return undefined;
  }
}

function tableFromElement(tableEl: HTMLElement): Table | null {
  const trs = Array.from(tableEl.querySelectorAll("tr"));
  if (trs.length === 0) return null;
  const rows = trs.map((tr) => {
    const cells = Array.from(tr.children).filter((c) => {
      const t = c.tagName.toLowerCase();
      return t === "td" || t === "th";
    });
    const tableCells = (cells.length > 0 ? cells : [tr]).map((cell) => {
      const isHeader = cell.tagName.toLowerCase() === "th";
      const runs = collectRuns(cell, isHeader ? { bold: true } : {});
      return new TableCell({
        children: [
          new Paragraph({
            children: runs.length > 0 ? runs : [new TextRun("")],
          }),
        ],
      });
    });
    return new TableRow({ children: tableCells });
  });
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows,
  });
}

function blocksFromContainer(container: Node): FileChild[] {
  const children: FileChild[] = [];
  for (const node of Array.from(container.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? "").trim();
      if (text) {
        children.push(new Paragraph({ children: [new TextRun(text)] }));
      }
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();

    const heading = headingForTag(tag);
    if (heading) {
      const runs = collectRuns(el);
      children.push(
        new Paragraph({ heading, children: runs.length > 0 ? runs : [new TextRun("")] }),
      );
      continue;
    }

    if (tag === "ul" || tag === "ol") {
      const items = Array.from(el.children).filter((c) => c.tagName.toLowerCase() === "li");
      items.forEach((li, index) => {
        const runs = collectRuns(li);
        if (tag === "ul") {
          children.push(
            new Paragraph({
              bullet: { level: 0 },
              children: runs.length > 0 ? runs : [new TextRun("")],
            }),
          );
        } else {
          children.push(
            new Paragraph({
              indent: { left: 360 },
              children: [new TextRun({ text: `${index + 1}. ` }), ...runs],
            }),
          );
        }
      });
      continue;
    }

    if (tag === "blockquote") {
      const runs = collectRuns(el, { italics: true });
      children.push(
        new Paragraph({
          indent: { left: 480 },
          border: {
            left: {
              color: "888888",
              space: 8,
              style: BorderStyle.SINGLE,
              size: 12,
            },
          },
          children: runs.length > 0 ? runs : [new TextRun("")],
        }),
      );
      continue;
    }

    if (tag === "table") {
      const tbl = tableFromElement(el);
      if (tbl) children.push(tbl);
      continue;
    }

    if (tag === "pre") {
      const lines = (el.textContent ?? "").split("\n");
      for (const line of lines) {
        children.push(
          new Paragraph({
            indent: { left: 240 },
            children: [new TextRun({ text: line, font: "Courier New" })],
          }),
        );
      }
      continue;
    }

    if (tag === "hr") {
      children.push(
        new Paragraph({
          border: {
            bottom: {
              color: "CCCCCC",
              space: 1,
              style: BorderStyle.SINGLE,
              size: 6,
            },
          },
          children: [new TextRun("")],
        }),
      );
      continue;
    }

    if (tag === "div" || tag === "section" || tag === "article") {
      const nested = blocksFromContainer(el);
      if (nested.length > 0) {
        children.push(...nested);
      } else {
        const runs = collectRuns(el);
        if (runs.length > 0) children.push(new Paragraph({ children: runs }));
      }
      continue;
    }

    // Default: paragraph (`p`, or any inline/unknown element).
    const runs = collectRuns(el);
    const alignAttr = el.style?.textAlign;
    const alignment =
      alignAttr === "center"
        ? AlignmentType.CENTER
        : alignAttr === "right"
          ? AlignmentType.RIGHT
          : undefined;
    children.push(
      new Paragraph({
        alignment,
        children: runs.length > 0 ? runs : [new TextRun("")],
      }),
    );
  }
  return children;
}

/** Convert edited HTML into a spec-compliant base64-encoded `.docx` file. */
export async function encodeHtmlToDocxBase64(html: string): Promise<string> {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(html || "<p></p>", "text/html");
  const children = blocksFromContainer(parsed.body);
  const doc = new Document({
    sections: [
      {
        children: children.length > 0 ? children : [new Paragraph({ children: [new TextRun("")] })],
      },
    ],
  });
  return Packer.toBase64String(doc);
}
