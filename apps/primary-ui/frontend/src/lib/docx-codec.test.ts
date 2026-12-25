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

/** The same of a JPEG, with the Exif data of a photo before it. */
function jpeg(width: number, height: number, exif = ""): string {
  const bytes = Buffer.from(
    `\xff\xd8${exif}\xff\xc0\0\x0b\x08hhww\x01\x01\x11\0\xff\xd9`,
    "latin1",
  );
  bytes.writeUInt16BE(height, exif.length + 7);
  bytes.writeUInt16BE(width, exif.length + 9);
  return `data:image/jpeg;base64,${bytes.toString("base64")}`;
}

/** Exif data that has a photo shown turned by 90 degrees, in the two byte orders there are. */
const TURNED = [
  "\xff\xe1\0\x22Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0",
  "\xff\xe1\0\x22Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0",
];

/** The text part of a Word file, and the file with that part changed. */
async function documentXml(base64: string, change = (xml: string) => xml) {
  const zip = await JSZip.loadAsync(base64, { base64: true });
  const xml = await zip.file("word/document.xml")?.async("string");
  assert.ok(xml);
  zip.file("word/document.xml", change(xml));
  return { xml, changed: await zip.generateAsync({ type: "base64" }) };
}

/** The text part of the Word file that saving `html` writes. */
async function savedXml(html: string): Promise<string> {
  return (await documentXml(await encodeHtmlToDocxBase64(html))).xml;
}

/** The width and height in pixels of each picture in a Word file. */
async function pictureSizes(base64: string): Promise<number[][]> {
  const extents = (await documentXml(base64)).xml.matchAll(/<wp:extent cx="(\d+)" cy="(\d+)"/g);
  return Array.from(extents, ([, width, height]) => [Number(width) / 9525, Number(height) / 9525]);
}

/** The width and height in pixels of each picture that saving `html` writes. */
async function savedPictures(html: string): Promise<number[][]> {
  return pictureSizes(await encodeHtmlToDocxBase64(html));
}

/** The HTML that opening a file gives after `html` was saved to it. */
async function reopened(html: string): Promise<string> {
  return decodeDocxBase64ToHtml(await encodeHtmlToDocxBase64(html));
}

/**
 * Saves `html` with stand-ins for the pictures and the canvas of a browser, which Bun does not have.
 * Every picture is `width` by `height` to them. `given` is what they had to draw.
 */
async function saveInBrowser(html: string, width: number, height: number, hasContext = true) {
  const given: string[] = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => (hasContext ? { drawImage() {} } : null),
    toDataURL(type: string) {
      if (canvas.width * canvas.height === 0) return "data:,";
      return (type === "image/png" ? png : jpeg)(canvas.width, canvas.height);
    },
  };
  const globals = {
    Image: class {
      naturalWidth = width;
      naturalHeight = height;
      onload?: () => void;
      set src(source: string) {
        given.push(decodeURIComponent(source));
        queueMicrotask(() => this.onload?.());
      }
    },
    document: { createElement: () => canvas },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  try {
    return { saved: await encodeHtmlToDocxBase64(html), given };
  } finally {
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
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
  "a header of two rows":
    '<table><thead><tr><th rowspan="2"><p><strong>Name</strong></p></th><th><p><strong>Score</strong></p></th></tr><tr><th><p><strong>Math</strong></p></th></tr></thead><tbody><tr><td><p>Ann</p></td><td><p>5</p></td></tr></tbody></table>',
  "the levels of a list":
    "<ul><li>Top<ul><li>Nested<ul><li>Deep</li></ul></li></ul></li><li>Last</li></ul>",
  "numbered lists":
    "<ol><li>One</li><li>Two<ol><li>Two a</li></ol></li></ol><p>Between</p><ol><li>One again</li></ol>",
  "footnotes and endnotes":
    '<p>Claim<sup><a href="#footnote-1" id="footnote-ref-1">[1]</a></sup> and source<sup><a href="#endnote-1" id="endnote-ref-1">[2]</a></sup></p><ol><li id="footnote-1"><p> At the foot. <a href="#footnote-ref-1">↑</a></p></li><li id="endnote-1"><p> At the end. <a href="#endnote-ref-1">↑</a></p></li></ol>',
  "superscript and subscript": "<p>x<sup>2</sup> and H<sub>2</sub>O</p>",
  "tabs and repeated spaces":
    "<p>Name:\tAnn  Lee</p><ul><li>Name:\tAnn  Lee<ul><li>Age:\t30</li></ul></li></ul>",
  "a line with nothing but a space": "<p>One</p><p> </p><p>Two</p>",
  checkboxes:
    '<p><input type="checkbox" checked="checked" /> Yes</p><p><input type="checkbox" /> <em>No</em></p>',
  "text that reads like markup":
    '<p>style="color: red !important", border="1", data-latex="x" and &lt;math&gt;y&lt;/math&gt;</p>',
};

describe("docx-codec", () => {
  for (const [name, html] of Object.entries(DOCUMENTS)) {
    test(`a save keeps ${name}`, async () => {
      assert.equal(await reopened(html), html);
    });
  }

  test("a save has one space after a checkbox where the page has one", async () => {
    for (const html of [
      '<p><strong><input type="checkbox"></strong> Yes</p>',
      '<p><label><input type="checkbox"><b> Yes</b></label></p>',
    ]) {
      assert.equal((await reopened(html)).replace(/<[^>]*>/g, ""), " Yes");
    }
  });

  test("opening a file keeps a header cell that is merged down into the other rows", async () => {
    const html = DOCUMENTS["a header of two rows"];
    const { xml, changed } = await documentXml(await encodeHtmlToDocxBase64(html), (xml) =>
      xml.replace(/(<w:tblHeader\/>.*?)<w:tblHeader\/>/, "$1"),
    );
    assert.equal(xml.match(/<w:tblHeader\/>/g)?.length, 2);
    assert.equal(await decodeDocxBase64ToHtml(changed), html);
  });

  test("opening a file from Google Docs takes no row for a header that is marked not to be one", async () => {
    const html = "<table><tr><td><p>One</p></td></tr><tr><td><p>Two</p></td></tr></table>";
    const { changed } = await documentXml(await encodeHtmlToDocxBase64(html), (xml) =>
      xml.replace(/<w:tr>/g, '<w:tr><w:trPr><w:tblHeader w:val="0"/></w:trPr>'),
    );
    assert.equal(await decodeDocxBase64ToHtml(changed), html);
  });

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
    // Many pages say this of their pictures, but it is not the room that there is in a column.
    const style = 'style="max-width: 100%; max-height: none"';
    const cells = (count: number) =>
      `<table><tr><td><img src="${png(1500, 500)}" ${style}></td>${"<td>Text</td>".repeat(count - 1)}</tr></table>`;
    assert.deepEqual(await savedPictures(`<p><img src="${png(200, 100)}"></p>`), [[200, 100]]);
    assert.deepEqual(await savedPictures(`<p><img src="${png(1500, 500)}"></p>`), [[601, 200]]);
    assert.deepEqual(await savedPictures(`<p><img src="${png(600, 2400)}" ${style}></p>`), [
      [216, 864],
    ]);
    // Each less than its share of 601, as a cell keeps 16 free at its sides.
    assert.deepEqual(await savedPictures(cells(1)), [[585, 195]]);
    assert.deepEqual(await savedPictures(cells(2)), [[284, 95]]);
    assert.deepEqual(await savedPictures(cells(4)), [[134, 45]]);
    assert.deepEqual(await savedPictures(cells(8)), [[59, 20]]);
    assert.deepEqual(await savedPictures(cells(20)), [[14, 5]]);
  });

  test("a save keeps SVGs for the one after it", async () => {
    const svg = '<svg viewBox="0 0 120 40"><title>R&amp;D</title></svg>';
    const file = svg.replace(
      '40">',
      '40" width="120" height="40" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">',
    );
    const url = `data:image/svg+xml,${file.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}`;
    // Not every browser writes the `<` in an attribute as `&lt;`.
    const escaped = url.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    for (const html of [svg, `<img src="${url}">`, `<img data-code="<svg>" src="${escaped}">`]) {
      const { saved, given } = await saveInBrowser(`<p>Logo ${html}</p>`, 120, 40);
      assert.deepEqual(given, [`data:image/svg+xml,${file}`]);
      const opened = await decodeDocxBase64ToHtml(saved);
      assert.equal(opened, `<p>Logo <img src="${png(120, 40)}" /></p>`);
      assert.equal(await reopened(opened), opened);
    }
  });

  test("a save has SVGs drawn as a whole and writes them in their own size", async () => {
    const { saved, given } = await saveInBrowser(
      '<p><svg width="1em" height="2em"><svg x="1"></svg><svg x="2"><text>R&nbsp;D<br></text></svg></svg> and <svg-icon><svg width="2ex" height="3ex" viewBox="0 0 900 900"></svg></svg-icon></p>',
      9,
      9,
    );
    assert.equal(given.length, 2);
    assert.match(
      given[0],
      />(<svg x="1"><\/svg><svg x="2"><text>R&#160;D<br\/><\/text><\/svg><\/svg>)$/,
    );
    assert.deepEqual(await pictureSizes(saved), [
      [16, 32],
      [16, 24],
    ]);
  });

  test("a save turns a photo as a browser does, and leaves alone what is upright", async () => {
    for (const exif of TURNED) {
      const html = `<p><img alt="Ann" src="${jpeg(400, 300, exif)}"></p>`;
      const { saved } = await saveInBrowser(html, 300, 400);
      assert.deepEqual(await pictureSizes(saved), [[300, 400]]);
      const opened = await decodeDocxBase64ToHtml(saved);
      assert.equal(opened, `<p><img alt="Ann" src="${jpeg(300, 400)}" /></p>`);
    }
    for (const exif of ["", ...TURNED.map((exif) => exif.replace("\x06", "\x01"))]) {
      const html = `<p><img src="${jpeg(400, 300, exif)}" /></p>`;
      const { saved, given } = await saveInBrowser(html, 300, 400);
      assert.deepEqual(given, []);
      assert.equal(await decodeDocxBase64ToHtml(saved), html);
    }
  });

  test("a save goes on with a picture that the browser cannot draw", async () => {
    const html = `<p><svg width="20" height="10"></svg><img src="${jpeg(40, 30, TURNED[0])}"></p>`;
    const sizes = [
      [20, 10],
      [40, 30],
    ];
    assert.deepEqual(await savedPictures(html), sizes);
    for (const { saved } of [
      await saveInBrowser(html, 0, 0),
      await saveInBrowser(html, 30, 40, false),
    ]) {
      assert.deepEqual(await pictureSizes(saved), sizes);
    }
  });

  test("a save writes formulas as text, which is all that opening a file can read", async () => {
    const half = "<mfrac><mn>1</mn><mn>2</mn></mfrac>";
    const math = `<math><semantics>${half}<annotation encoding="application/x-tex">\\frac{1}{2}</annotation></semantics></math>`;
    const formulas = {
      [`<span class="katex"><span class="katex-mathml">${math}</span><span class="katex-html" aria-hidden="true">21</span></span>`]:
        "\\frac{1}{2}",
      '<span class="katex"><span class="katex-html" aria-hidden="true">x</span></span>': "x",
      [`<math><semantics>${half}<annotation-xml encoding="MathML-Content"><cn>0.5</cn></annotation-xml></semantics></math>`]:
        "1 2",
      [`<span data-latex="\\frac{1}{2}">${math}</span>`]: "\\frac{1}{2}",
      '<span class="ql-formula" data-value="x">x</span>': "x",
      '<span class="math-tex">\\(x\\)</span>': "\\(x\\)",
      [`<math-renderer>$x$</math-renderer> and ${math}`]: "$x$ and \\frac{1}{2}",
    };
    for (const [formula, text] of Object.entries(formulas)) {
      assert.equal(await reopened(`<p>It is ${formula}.</p>`), `<p>It is ${text}.</p>`);
    }
    assert.equal(
      await reopened('<p>So<math display="block"><mi>x</mi></math>is it</p>'),
      "<p>So</p><p>x</p><p>is it</p>",
    );
  });

  test("a save leaves out the colours, fonts and sizes of pasted text", async () => {
    const xml = await savedXml(
      '<style>p { color: #fafafa !important }</style><p style="line-height: 3; letter-spacing: 1px"><span style="color: #fafafa !important; background: #111111 ! important; font: 40px Geist">Pasted</span></p>',
    );
    assert.match(xml, />Pasted</);
    assert.doesNotMatch(xml, /<w:(?:color|highlight|rFonts|shd|spacing|sz)\b/);
  });

  test("a save gives a pasted table the width and the lines of any other", async () => {
    const rows = [
      '<tr style="height: 21px; border-bottom: 1px solid rgba(255, 255, 255, 0.09)"><td style="width: 450px; padding: 24px; border: 1px solid #ffffff">Wide</td><td width="500">table</td></tr>',
      "<tr><td>Wide</td><td>table</td></tr>",
    ];
    const plain = await savedXml(`<table>${rows[1]}</table>`);
    assert.match(plain, /<w:insideH w:val="single"[^>]*\/><w:insideV w:val="single"/);
    for (const html of [
      `<table style="table-layout: fixed; width: 0px; margin-left: 400px"><colgroup><col width="700"><col style="width: 500px"></colgroup>${rows[1]}</table>`,
      `<table style="width: 900px !important">${rows[1]}</table>`,
      `<table border="1">${rows[1]}</table>`,
      `<table style="border: none">${rows[0]}</table>`,
    ]) {
      assert.equal(await savedXml(html), plain);
    }
  });

  test("a save keeps two tables apart", async () => {
    const table = "<table><tr><td>Cell</td></tr></table>";
    for (const html of [
      `${table}${table}`,
      `<div>${table}</div>\n<div>${table}</div>`,
      `<figure>${table}</figure><figure>${table}</figure>`,
    ]) {
      assert.match(await savedXml(html), /<\/w:tbl><w:p\/><w:tbl>/);
    }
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

  test("a save does not make a quote of the indent of a mail", async () => {
    const xml = await savedXml(
      '<blockquote style="margin: 0 0 0 40px; border: none; padding: 0px">Text</blockquote>',
    );
    assert.match(xml, /<w:pPr><w:ind w:left="600"\/><\/w:pPr>/);
  });

  test("a save takes a line break in the HTML for a space, except in code", async () => {
    const xml = await savedXml(
      "<h1 title='a > b'>\n  Title\n</h1>\n<p>One\n  sentence<br>\n  and more</p>\n<ul>\n  <li>Top\n    <ul>\n      <li>Nested</li>\n    </ul>\n  </li>\n  <li>\n    <p>First</p> <p>Second</p>\n  </li>\n</ul>\n<pre>first\n  second</pre>\n",
    );
    const paragraphs = xml.split(/<w:p[ />]/).slice(1);
    assert.deepEqual(
      paragraphs.map((paragraph) =>
        paragraph.replace(/<w:br\/>/g, "\n").replace(/<[^>]*>|^[^<]*>/g, ""),
      ),
      ["Title", "One sentence\nand more", "Top", "Nested", "First", "Second", "first\n  second"],
    );
  });

  test("a save of an empty document writes a paragraph", async () => {
    assert.match(await savedXml(""), /<w:p[ />]/);
    assert.equal(await reopened(""), "<p></p>");
  });
});
