import { Document, Packer, Paragraph } from "docx";
import { type HtmlImage, htmlToContent } from "docx/html";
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

/** The part of Mammoth's model of a Word file that `fitHeaders` works on. */
interface DocxNode {
  type: string;
  children?: DocxNode[];
  isHeader?: boolean;
  rowSpan?: number;
}

/** With the options, which the types that this app has for Mammoth leave out. */
const convertToHtml: (
  input: { arrayBuffer: ArrayBuffer },
  options: { transformDocument: (document: DocxNode) => DocxNode },
) => Promise<{ value: string }> = mammoth.convertToHtml;

/**
 * Lets the header of a table end where its merged cells do. Mammoth ends it after the last row that
 * Word marks as a header row, and HTML cuts a merged cell off there, so the cells of the next row
 * would move into its place.
 *
 * A header that would take the whole table is none. Google Docs marks every row, most of them as not
 * being a header row, and Mammoth takes that for the opposite.
 */
function fitHeaders(node: DocxNode): DocxNode {
  const children = node.children ?? [];
  children.forEach(fitHeaders);
  if (node.type === "table") {
    let end = 0;
    for (const [index, row] of children.entries()) {
      if (index >= end && !row.isHeader) break;
      for (const cell of row.children ?? []) end = Math.max(end, index + (cell.rowSpan ?? 1));
    }
    for (const [index, row] of children.entries()) {
      row.isHeader = index < end && end < children.length;
    }
  }
  return node;
}

/** Convert a base64-encoded `.docx` binary into clean semantic HTML via Mammoth. */
export async function decodeDocxBase64ToHtml(base64: string): Promise<string> {
  if (!base64.trim()) return "<p></p>";
  const arrayBuffer = base64ToArrayBuffer(base64);
  const result = await convertToHtml({ arrayBuffer }, { transformDocument: fitHeaders });
  return result.value || "<p></p>";
}

/**
 * The room for a picture in a row of so many cells, of which Word allows 63: its share of the 601
 * pixels between the page's margins, less the 16 that a cell keeps free at its sides.
 */
const PICTURES_IN_ROWS = Array.from({ length: 63 }, (_, index) => {
  const room = Math.max(Math.floor(601 / (index + 1)) - 16, 1);
  return `tr:has(> :nth-child(${index + 1})) :is(img, svg) { max-width: ${room}px !important; }`;
}).join("\n");

/**
 * What a saved file looks like where the HTML alone would come out wrong on paper.
 *
 * Text pasted from this app or another page brings its look along in `style` attributes. The light
 * text of a dark page cannot be read on white paper, and a table as wide as a screen runs off it, so
 * colours, fonts and the sizes of text and tables stay out of the file. `pre-wrap` keeps the tabs and
 * repeated spaces that a Word file has. Mammoth does not tell how large a picture was, so pictures
 * get their own size, as far as the page and their column have room for it.
 */
const STYLES = `
  * {
    background: none !important;
    color: inherit !important;
    font-family: inherit !important;
    font-size: inherit !important;
    letter-spacing: normal !important;
    line-height: normal !important;
  }
  code, pre { font-family: "Courier New" !important; }
  p, h1, h2, h3, h4, h5, h6, li { white-space: pre-wrap; }
  blockquote {
    margin: 0 0 0 24pt;
    border-left: 1.5pt solid #888888;
    padding-left: 8pt;
    font-style: italic;
  }
  pre { margin-left: 12pt; }
  hr { border-top: 0.75pt solid #cccccc; }
  table { width: 100% !important; margin: 0 !important; table-layout: auto !important; }
  tr, th, td { width: auto !important; height: auto !important; padding: 0 !important; }
  th { text-align: left; }
  img, svg { max-height: 9in !important; }
  ${PICTURES_IN_ROWS}
`;

/** What a tag has after its name. A `>` in a quoted value does not end it. */
const ATTRIBUTES = `(?:"[^"]*"|'[^']*'|[^'">])*`;

/** The names of tags that a browser shows no white space next to. */
const BLOCK =
  "(?:address|article|aside|blockquote|br|caption|d[dlt]|details|div|fig(?:caption|ure)|footer|form|h[1-6r]|header|li|main|nav|[ou]l|p|pre|section|summary|t(?:able|body|d|foot|h|head|r))\\b";

const START_TAG = new RegExp(`<[a-z]${ATTRIBUTES}>`, "gi");
const TABLE_START_TAG = new RegExp(`<t(?:able|body|d|foot|h|head|r)\\b${ATTRIBUTES}>`, "gi");

/** White space outside of code, with the tag of a block before it and the start of one after it. */
const WHITE_SPACE = new RegExp(
  `<pre\\b[^]*?(?=</pre>)|(</?${BLOCK}${ATTRIBUTES}>)?[ \\t\\r\\n]+(?=(</?${BLOCK})?)`,
  "gi",
);

/** A checkbox and the space after it, which can be in or after the tags around either. */
const CHECKBOX_SPACE = new RegExp(
  `(<input\\b[^>]*"(?:checkbox|radio)"[^>]*>(?:<(?!/?${BLOCK})${ATTRIBUTES}>)*) `,
  "gi",
);

/** Any tag as a whole, so that no `<svg>` in the value of an attribute is taken for one of the page. */
const SVG_TAG = new RegExp(`<(/?)(?:(svg)(?=[\\s>])|[a-z])${ATTRIBUTES}>`, "gi");

/** A picture that `redraw` may have to draw. `drawPictures` gives the outermost `<svg>`s that name. */
const PICTURE = new RegExp(
  `(<img\\b${ATTRIBUTES}?)\\ssrc="(data:image/(?:jpe?g|svg)[^"]*)"|<svg-outer(${ATTRIBUTES})>([^]*?)</svg-outer>`,
  "gi",
);

const SVG_SIZE = /\s(?:width|height)="[^"]*"/gi;

/**
 * The Exif data, in either byte order, of a photo that is to be shown turned. It can also be that of
 * the photo's thumbnail, which costs no more than drawing the photo for nothing.
 */
const TURNED =
  /Exif\0\0(?:II\*\0[^]*?\x12\x01\x03\0\x01\0\0\0[\x02-\x08]|MM\0\*[^]*?\x01\x12\0\x03\0\0\0\x01\0[\x02-\x08])/;

/** A picture as the browser shows it. */
async function draw(source: string, type: string): Promise<string | undefined> {
  const image = new Image();
  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = reject;
    image.src = source;
  });
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  context?.drawImage(image, 0, 0);
  const drawn = canvas.toDataURL(type, 0.95);
  // A canvas that is too large for the browser gives a URL with nothing in it.
  return context && drawn.startsWith(`data:${type}`) ? drawn : undefined;
}

/** What to save for a picture that would not come out right as it is. */
async function redraw(source: string): Promise<HtmlImage | undefined> {
  if (/^data:image\/svg/i.test(source)) {
    const fallback = await draw(source, "image/png");
    return fallback && { data: source, fallback };
  }
  // Exif data comes first in a photo and takes 64 KB at most.
  const start = source.indexOf(",") + 1;
  return TURNED.test(atob(source.slice(start, start + 90_000)))
    ? draw(source, "image/jpeg")
    : undefined;
}

/** An `<svg>` of a page as a file, which has to be XML and to say how large it is. */
function svgFile(attributes: string, content: string): string {
  let start = attributes;
  const box = /\sviewBox="[^"]*?([\d.]+)[\s,]+([\d.]+)\s*"/i.exec(start);
  if (box && !/\s(?:width|height)="[\d.]+[a-z]*"/i.test(start)) {
    start = `${start.replace(SVG_SIZE, "")} width="${box[1]}" height="${box[2]}"`;
  }
  if (!/\sxmlns=/.test(start)) start += ' xmlns="http://www.w3.org/2000/svg"';
  if (!/\sxmlns:xlink=/.test(start)) start += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
  const xml = `<svg${start}>${content}</svg>`
    .replace(/&nbsp;/g, "&#160;")
    .replace(/<(br|hr|img)\b([^>]*?)\/?>/gi, "<$1$2/>");
  return `data:image/svg+xml,${encodeURIComponent(xml)}`;
}

/**
 * Has the browser draw the pictures that would get lost or come out wrong as they are, and moves
 * them out of the HTML.
 *
 * A Word file has a second picture with each SVG, for programs that cannot show one. Mammoth reads
 * only that, and `docx` leaves it empty unless it is given one. Many photos of a phone lie on their
 * side and say so in their Exif data. Browsers go by that, but Word goes by a mark of its own, which
 * Mammoth leaves out.
 */
async function drawPictures(html: string) {
  const images: Record<string, HtmlImage> = {};
  // An `<svg>` can have others inside it.
  let depth = 0;
  const marked = html.replace(SVG_TAG, (tag, slash, svg) =>
    svg && (slash ? --depth : depth++) === 0 ? tag.replace(svg, "svg-outer") : tag,
  );
  let drawn = "";
  let end = 0;
  for (const match of marked.matchAll(PICTURE)) {
    const [markup, image, source, attributes, content] = match;
    let picture: HtmlImage | undefined;
    try {
      picture = await redraw(
        image
          ? source
              .replace(/&quot;/g, '"')
              .replace(/&lt;/g, "<")
              .replace(/&gt;/g, ">")
              .replace(/&amp;/g, "&")
          : svgFile(attributes, content),
      );
    } catch {
      // The browser cannot show it, so it is saved as it is.
    }
    if (!picture) continue;
    const address = `picture-${match.index}`;
    images[address] = picture;
    drawn += marked.slice(end, match.index);
    // An `<img>` would take a width of `1em` for one pixel, so it goes by the size in the file.
    drawn += image
      ? `${image} src="${address}"`
      : `<img${attributes.replace(SVG_SIZE, "")} src="${address}">`;
    end = match.index + markup.length;
  }
  drawn += marked.slice(end);
  return { html: drawn.replace(/(<\/?svg)-outer/gi, "$1"), images };
}

/** A formula's TeX if the page has it, or else what is in it, apart, or a half would read as 12. */
function formulaText(math: string): string {
  const tex = /<annotation\b[^>]*tex"[^>]*>([^<]*)/i.exec(math)?.[1];
  const parts = math
    .replace(/<annotation\b[^]*?<\/annotation[^>]*>/gi, "")
    .replace(/<[^>]*>/g, " ");
  const text = (tex || parts).replace(/\s+/g, " ").trim();
  return /^<math[^>]*"block"/i.test(math) ? `<span style="display: block">${text}</span>` : text;
}

/**
 * Leaves out what a browser does not show of the white space, as `pre-wrap` would have it all in the
 * document: any between two blocks, and the line breaks of the HTML's source. The spaces of a line
 * with nothing else stay, because Mammoth leaves out a line without any.
 */
function fitWhiteSpace(match: string, before = "", after = ""): string {
  const space = match.slice(before.length);
  const isCode = space.startsWith("<");
  const isLine = !before.startsWith("</") && after.startsWith("</");
  if (before && after && !isLine) return before;
  if (isCode || !/[\r\n]/.test(space)) return match;
  return before || after ? before : " ";
}

/** Changes in the HTML what STYLES cannot. */
function prepare(html: string): string {
  return (
    html
      // Both would win over STYLES.
      .replace(/<style(?=[\s>])[^]*?<\/style>|<\/?col(?:group)?\b[^>]*>/gi, "")
      // Mammoth cannot read an equation in a Word file, so the save after the next opening would
      // lose it. `docx` makes one of `<math>`, and leaves out how KaTeX shows it, also without one.
      .replace(/(<\/math><\/span>)?<span class="katex-html"/gi, (tag, math) =>
        math ? tag : "<span",
      )
      .replace(/<math(?=[\s>])[^]*?<\/math>/gi, formulaText)
      .replace(WHITE_SPACE, fitWhiteSpace)
      // `docx` writes a space of its own after a checkbox.
      .replace(CHECKBOX_SPACE, "$1")
      // Word makes one table of two with nothing between them.
      .replace(
        /<\/table>(?=(?:\s|<\/?(?:article|div|figure|section|span)\b[^>]*>)*<table\b)/gi,
        "</table><p></p>",
      )
      .replace(START_TAG, (tag) =>
        tag
          // The formulas of other editors, which `docx` makes equations of as well.
          .replace(/\s(?:data-(?:latex|value)="[^"]*"|class="[^"]*\bmath-tex\b[^"]*")/gi, "")
          .replace(/\sstyle="[^"]*"/i, (style) => style.replace(/\s*!\s*important/gi, "")),
      )
      // `docx` draws all lines of a table that does not say anything about them, but only the ones
      // it says something about if it does, and the light ones of a dark page do not show on paper.
      .replace(TABLE_START_TAG, (tag) =>
        tag.replace(/\sborder="[^"]*"|\bborder[-\w]*\s*:[^;"]*/gi, ""),
      )
      // Mammoth tells endnotes from footnotes by their ids only, and `docx` goes by Word's own mark.
      .replace(/<li id="endnote-/g, '<li style="mso-element: endnote" id="endnote-')
  );
}

/** Convert edited HTML into a spec-compliant base64-encoded `.docx` file. */
export async function encodeHtmlToDocxBase64(html: string): Promise<string> {
  const { html: source, images } = await drawPictures(html);
  const children = htmlToContent(prepare(source), { stylesheet: STYLES, images });
  const doc = new Document({
    sections: [{ children: children.length > 0 ? children : [new Paragraph("")] }],
  });
  return Packer.toBase64String(doc);
}
