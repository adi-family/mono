/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  createBlankPresentation,
  decodePptxBase64,
  encodePresentationToPptxBase64,
  type PresentationData,
} from "./pptx-codec";

// 1x1 transparent PNG
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("pptx-codec", () => {
  test("round-trips slides, text formatting, shapes, tables, images, and speaker notes", async () => {
    const deck: PresentationData = {
      widthInches: 13.3333,
      heightInches: 7.5,
      slides: [
        {
          id: "slide-1",
          background: "#0f172a",
          notes: "Welcome everyone to the Q4 review.\nMention roadmap highlights.",
          elements: [
            {
              id: "el-title",
              kind: "text",
              role: "title",
              x: 8,
              y: 12,
              w: 84,
              h: 18,
              paragraphs: [
                {
                  text: "Q4 Product & Engineering Review",
                  bold: true,
                  align: "center",
                  fontSize: 38,
                  fontFamily: "Century Gothic",
                  color: "#f8fafc",
                },
              ],
            },
            {
              id: "el-bullets",
              kind: "text",
              role: "body",
              x: 8,
              y: 36,
              w: 44,
              h: 48,
              paragraphs: [
                {
                  text: "Launched file viewers & diff",
                  bullet: true,
                  fontSize: 20,
                  color: "#e2e8f0",
                },
                {
                  text: "Added PPTX interactive editor",
                  bullet: true,
                  italic: true,
                  fontSize: 20,
                  color: "#93c5fd",
                },
              ],
            },
            {
              id: "el-badge",
              kind: "shape",
              shape: "roundRect",
              x: 56,
              y: 36,
              w: 36,
              h: 22,
              fillColor: "#2563eb",
              borderColor: "#60a5fa",
              paragraphs: [
                {
                  text: "99.9% uptime",
                  bold: true,
                  align: "center",
                  fontSize: 22,
                  color: "#ffffff",
                },
              ],
            },
          ],
        },
        {
          id: "slide-2",
          background: "#ffffff",
          notes: "",
          elements: [
            {
              id: "el-table",
              kind: "table",
              x: 6,
              y: 14,
              w: 50,
              h: 50,
              rows: [
                ["Milestone", "Owner", "Status"],
                ["File viewers", "Core UI", "Done"],
                ["Presentations", "Core UI", "In Progress"],
              ],
            },
            {
              id: "el-img",
              kind: "image",
              x: 60,
              y: 14,
              w: 32,
              h: 50,
              src: TINY_PNG_DATA_URL,
              alt: "Sample Pixel",
            },
          ],
        },
      ],
    };

    const base64 = await encodePresentationToPptxBase64(deck);
    assert.ok(base64.length > 200);

    const decoded = await decodePptxBase64(base64);
    assert.equal(decoded.slides.length, 2);
    assert.ok(Math.abs(decoded.widthInches - 13.3333) < 0.01);
    assert.ok(Math.abs(decoded.heightInches - 7.5) < 0.01);

    const s1 = decoded.slides[0];
    assert.equal(s1.background, "#0f172a");
    assert.equal(s1.notes, "Welcome everyone to the Q4 review.\nMention roadmap highlights.");
    assert.equal(s1.elements.length, 3);

    const title = s1.elements[0];
    assert.equal(title.kind, "text");
    if (title.kind === "text") {
      assert.equal(title.paragraphs[0].text, "Q4 Product & Engineering Review");
      assert.equal(title.paragraphs[0].bold, true);
      assert.equal(title.paragraphs[0].align, "center");
      assert.equal(title.paragraphs[0].fontSize, 38);
      assert.equal(title.paragraphs[0].fontFamily, "Century Gothic");
      assert.equal(title.paragraphs[0].color, "#f8fafc");
    }

    const bullets = s1.elements[1];
    assert.equal(bullets.kind, "text");
    if (bullets.kind === "text") {
      assert.equal(bullets.paragraphs.length, 2);
      assert.equal(bullets.paragraphs[0].bullet, true);
      assert.equal(bullets.paragraphs[1].italic, true);
    }

    const shape = s1.elements[2];
    assert.equal(shape.kind, "shape");
    if (shape.kind === "shape") {
      assert.equal(shape.shape, "roundRect");
      assert.equal(shape.fillColor, "#2563eb");
      assert.equal(shape.paragraphs[0].text, "99.9% uptime");
    }

    const s2 = decoded.slides[1];
    assert.equal(s2.background, "#ffffff");
    assert.equal(s2.notes, "");
    assert.equal(s2.elements.length, 2);

    const table = s2.elements[0];
    assert.equal(table.kind, "table");
    if (table.kind === "table") {
      assert.deepEqual(table.rows, [
        ["Milestone", "Owner", "Status"],
        ["File viewers", "Core UI", "Done"],
        ["Presentations", "Core UI", "In Progress"],
      ]);
    }

    const img = s2.elements[1];
    assert.equal(img.kind, "image");
    if (img.kind === "image") {
      assert.equal(img.src, TINY_PNG_DATA_URL);
      assert.equal(img.alt, "Sample Pixel");
    }
  });

  test("decodes empty base64 into a blank presentation", async () => {
    const decoded = await decodePptxBase64("");
    assert.equal(decoded.slides.length, 1);
    assert.ok(decoded.slides[0].elements.length >= 1);
  });

  test("handles XML special characters safely", async () => {
    const deck = createBlankPresentation();
    const first = deck.slides[0].elements[0];
    if (first.kind === "text") {
      first.paragraphs[0].text = "R&D <Alpha> \"Beta\" 'Gamma'";
    }
    const base64 = await encodePresentationToPptxBase64(deck);
    const decoded = await decodePptxBase64(base64);
    const decodedFirst = decoded.slides[0].elements[0];
    assert.equal(decodedFirst.kind, "text");
    if (decodedFirst.kind === "text") {
      assert.equal(decodedFirst.paragraphs[0].text, "R&D <Alpha> \"Beta\" 'Gamma'");
    }
  });
});
