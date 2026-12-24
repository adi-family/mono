import { Document, Packer, Paragraph } from "docx";
import { htmlToContent } from "docx/html";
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

/**
 * What a saved file looks like where the HTML alone would come out wrong on paper.
 *
 * Text pasted from this app or another page brings its colours, fonts and pixel sizes along in `style`
 * attributes. The light text of a dark page cannot be read on white paper, so none of these go into
 * the file. `pre-wrap` keeps the tabs and repeated spaces that a Word file has. A list item with
 * blocks in it goes without, or the white space between those would become empty paragraphs.
 * Mammoth does not tell how large a picture was, so pictures get their own size, as far as the page
 * and their column have room for it.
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
  p, h1, h2, h3, h4, h5, h6, li:not(:has(> p, > div, > ul, > ol, > table)) { white-space: pre-wrap; }
  blockquote {
    margin: 0 0 0 24pt;
    border-left: 1.5pt solid #888888;
    padding-left: 8pt;
    font-style: italic;
  }
  pre { margin-left: 12pt; }
  hr { border-top: 0.75pt solid #cccccc; }
  table { width: 100%; }
  th { text-align: left; }
  img { max-height: 9in; }
  tr:has(> :nth-child(2)) img { max-width: 50%; }
  tr:has(> :nth-child(3)) img { max-width: 33%; }
  tr:has(> :nth-child(4)) img { max-width: 25%; }
`;

/** Convert edited HTML into a spec-compliant base64-encoded `.docx` file. */
export async function encodeHtmlToDocxBase64(html: string): Promise<string> {
  const source = html
    // With `pre-wrap`, a line break in the HTML's source would be one in the document as well.
    .replace(/<pre\b[^]*?<\/pre>|[ \t\r\n]+/gi, (match) =>
      match.trim() || !/[\r\n]/.test(match) ? match : " ",
    )
    // Mammoth tells endnotes from footnotes by their ids only, and `docx` goes by Word's own mark.
    .replace(/<li id="endnote-/g, '<li style="mso-element: endnote" id="endnote-');
  const children = htmlToContent(source, { stylesheet: STYLES });
  const doc = new Document({
    sections: [{ children: children.length > 0 ? children : [new Paragraph("")] }],
  });
  return Packer.toBase64String(doc);
}
