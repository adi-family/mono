/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import JSZip from "jszip";

import { decodeDocxBase64ToHtml, encodeHtmlToDocxBase64 } from "./docx-codec";

/** The header of a PNG and nothing after it, which is as much of a picture as a save looks at. */
function png(width: number, height: number): string {
  const bytes = Buffer.alloc(33);
  bytes.write("\x89PNG\r\n\x1a\n\0\0\0\rIHDR", "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

/** The text part of the Word file that saving `html` writes. */
async function savedXml(html: string): Promise<string> {
  const zip = await JSZip.loadAsync(await encodeHtmlToDocxBase64(html), { base64: true });
  const xml = await zip.file("word/document.xml")?.async("string");
  assert.ok(xml);
  return xml;
}

/** The width and height in pixels of each picture that saving `html` writes. */
async function savedPictures(html: string): Promise<number[][]> {
  const extents = (await savedXml(html)).matchAll(/<wp:extent cx="(\d+)" cy="(\d+)"/g);
  return Array.from(extents, ([, width, height]) => [Number(width) / 9525, Number(height) / 9525]);
}

/** HTML as opening a Word file gives it. */
const DOCUMENTS = {
  "headings and text styles":
    "<h1>Report</h1><p><strong>Bold</strong>, <em>italic</em> and <s>struck</s></p>",
  "links to the web and to a mail address":
    '<p>See <a href="https://example.com/a?b=1&amp;c=2">the <strong>site</strong></a> or <a href="mailto:ann@example.com">write</a>.</p>',
  "links to a bookmark": '<p><a href="#part">Jump</a></p><h2><a id="part"></a>Second part</h2>',
  "a picture": `<p>Logo: <img alt="A dot" src="${png(8, 8)}" /></p>`,
  "paragraphs, a list and a table in a cell":
    "<table><tr><td><p>First line</p><p>Second line</p></td><td><p>Outer</p><ul><li>Point</li></ul><table><tr><td><p>Inner</p></td></tr></table></td></tr></table>",
  "header rows and merged cells":
    '<table><thead><tr><th colspan="2"><p><strong>Both</strong></p></th></tr></thead><tbody><tr><td rowspan="2"><p>Tall</p></td><td><p>One</p></td></tr><tr><td><p>Two</p></td></tr></tbody></table>',
  "the levels of a list":
    "<ul><li>Top<ul><li>Nested<ul><li>Deep</li></ul></li></ul></li><li>Last</li></ul>",
  "numbered lists":
    "<ol><li>One</li><li>Two<ol><li>Two a</li></ol></li></ol><p>Between</p><ol><li>One again</li></ol>",
  "footnotes and endnotes":
    '<p>Claim<sup><a href="#footnote-1" id="footnote-ref-1">[1]</a></sup> and source<sup><a href="#endnote-1" id="endnote-ref-1">[2]</a></sup></p><ol><li id="footnote-1"><p> At the foot. <a href="#footnote-ref-1">↑</a></p></li><li id="endnote-1"><p> At the end. <a href="#endnote-ref-1">↑</a></p></li></ol>',
  "superscript and subscript": "<p>x<sup>2</sup> and H<sub>2</sub>O</p>",
  "tabs and repeated spaces": "<p>Name:\tAnn  Lee</p><ul><li>Name:\tAnn  Lee</li></ul>",
};

describe("docx-codec", () => {
  for (const [name, html] of Object.entries(DOCUMENTS)) {
    test(`a save keeps ${name}`, async () => {
      assert.equal(await decodeDocxBase64ToHtml(await encodeHtmlToDocxBase64(html)), html);
    });
  }

  test("a save numbers every list from one", async () => {
    const xml = await savedXml(
      "<ol><li>One</li><li>Two</li></ol><p>Between</p><ol><li>One again</li></ol>",
    );
    const [first, second, other] = Array.from(
      xml.matchAll(/<w:numId w:val="(\d+)"\/>/g),
      ([, id]) => id,
    );
    assert.ok(first && other);
    assert.equal(second, first);
    assert.notEqual(other, first);
    assert.doesNotMatch(xml, />1\. /);
  });

  test("a save fits pictures to the page and to their column", async () => {
    const cells = (count: number) =>
      `<table><tr><td><img src="${png(1500, 500)}"></td>${"<td>Text</td>".repeat(count - 1)}</tr></table>`;
    assert.deepEqual(await savedPictures(`<p><img src="${png(200, 100)}"></p>`), [[200, 100]]);
    assert.deepEqual(await savedPictures(`<p><img src="${png(1500, 500)}"></p>`), [[601, 200]]);
    assert.deepEqual(await savedPictures(`<p><img src="${png(600, 2400)}"></p>`), [[216, 864]]);
    assert.deepEqual(await savedPictures(cells(1)), [[601, 200]]);
    assert.deepEqual(await savedPictures(cells(2)), [[301, 100]]);
    assert.deepEqual(await savedPictures(cells(3)), [[198, 66]]);
    assert.deepEqual(await savedPictures(cells(4)), [[150, 50]]);
  });

  test("a save leaves out the colours, fonts and sizes of pasted text", async () => {
    const xml = await savedXml(
      '<p style="line-height: 3; letter-spacing: 1px"><span style="color: #fafafa; background: #111111; font: 40px Geist">Pasted</span></p>',
    );
    assert.match(xml, />Pasted</);
    assert.doesNotMatch(xml, /<w:(?:color|highlight|rFonts|shd|spacing|sz)\b/);
  });

  test("a save formats quotes, code, rules and tables", async () => {
    const xml = await savedXml(
      "<blockquote>Quote</blockquote><pre>Code</pre><hr><table><tr><th>Header</th></tr></table>",
    );
    assert.match(
      xml,
      /<w:left w:val="single" w:color="888888" w:sz="12" w:space="8"\/><\/w:pBdr><w:ind w:left="480"\/><\/w:pPr><w:r><w:rPr><w:i\/>/,
    );
    assert.match(xml, /<w:ind w:left="240"\/><\/w:pPr><w:r><w:rPr><w:rFonts w:ascii="Courier New"/);
    assert.match(xml, /<w:bottom w:val="single" w:color="CCCCCC" w:sz="6"/);
    assert.match(xml, /<w:tblW w:type="pct" w:w="100%"\/>/);
    assert.match(xml, /<w:jc w:val="left"\/><\/w:pPr><w:r><w:rPr><w:b\/>/);
  });

  test("a save takes a line break in the HTML for a space, except in code", async () => {
    const xml = await savedXml(
      "<p>One\n  sentence</p>\n<ul>\n  <li>Top\n    <ul>\n      <li>Nested</li>\n    </ul>\n  </li>\n</ul>\n<pre>first\n  second</pre>\n",
    );
    const paragraphs = xml.split(/<w:p[ />]/).slice(1);
    assert.deepEqual(
      paragraphs.map((paragraph) =>
        paragraph.replace(/<w:br\/>/g, "\n").replace(/<[^>]*>|^[^<]*>/g, ""),
      ),
      ["One sentence", "Top", "Nested", "first\n  second"],
    );
  });

  test("a save of an empty document writes a paragraph", async () => {
    assert.match(await savedXml(""), /<w:p[ />]/);
    assert.equal(await decodeDocxBase64ToHtml(await encodeHtmlToDocxBase64("")), "<p></p>");
  });
});
