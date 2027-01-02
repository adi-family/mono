import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { MarkdownViewer } from "./MarkdownViewer";

describe("MarkdownViewer HTML and <details>/<summary>/<code> rendering", () => {
  it("renders <details><summary><code>, <details open>, nested markdown, and code blocks in view mode", () => {
    const content = [
      "# Guide",
      "",
      "<details open>",
      "<summary>Run <code>bun run typecheck</code></summary>",
      "",
      "Details with **markdown** and a fenced block:",
      "",
      "```sh",
      "bun run typecheck",
      "```",
      "",
      "</details>",
    ].join("\n");

    const html = renderToStaticMarkup(
      <MarkdownViewer path="guides/demo.mdx" value={content} mode="view" />,
    );

    assert.ok(html.includes('data-slot="markdown-view"'));
    assert.ok(html.includes('<details open=""'));
    assert.ok(html.includes('data-slot="markdown-details"'));
    assert.ok(html.includes('data-slot="markdown-summary"'));
    assert.ok(html.includes('data-slot="markdown-details-body"'));
    assert.ok(html.includes("bun run typecheck"));
    assert.ok(html.includes("<strong>markdown</strong>"));
    assert.ok(html.includes("<pre "));
    assert.ok(!html.includes("&lt;details"));
  });

  it("preserves GFM task checkboxes and renders safe inline/block HTML tags in split mode", () => {
    const content = [
      "- [x] Done",
      "- [ ] Todo",
      "",
      "<details>",
      "<summary>Shortcuts</summary>",
      "",
      'Press <kbd>⌘</kbd>+<kbd>S</kbd>, see <mark>saved</mark>, <ins>new</ins>, <del>old</del>, H<sub>2</sub>O<sup>2</sup>, <abbr title="Markdown">MD</abbr>.',
      "",
      "<dl><dt>Key</dt><dd>Value<br>Next line</dd></dl>",
      "",
      "</details>",
    ].join("\n");

    const html = renderToStaticMarkup(
      <MarkdownViewer path="notes/tasks.md" value={content} mode="split" />,
    );

    assert.ok(html.includes('data-slot="markdown-split"'));
    assert.ok(html.includes('type="checkbox"'));
    assert.ok(html.includes("<kbd "));
    assert.ok(html.includes("<mark "));
    assert.ok(html.includes("<ins "));
    assert.ok(html.includes("<del>old</del>"));
    assert.ok(html.includes("<sub "));
    assert.ok(html.includes("<sup "));
    assert.ok(html.includes('title="Markdown"'));
    assert.ok(html.includes("<dl "));
    assert.ok(html.includes("Value<br/>Next line"));
  });

  it("strips XSS vectors in MarkdownViewer", () => {
    const content = [
      '<details ontoggle="alert(1)"><summary onclick="alert(2)">Info</summary>',
      "",
      "<script>alert('xss')</script>",
      '<iframe src="https://evil.test"></iframe>',
      '<a href="javascript:alert(3)">bad link</a>',
      '<img src="javascript:alert(4)" alt="bad img" onerror="alert(5)" />',
      "",
      "</details>",
    ].join("\n");

    const html = renderToStaticMarkup(
      <MarkdownViewer path="notes/untrusted.md" value={content} mode="view" />,
    );

    assert.ok(!html.includes("<script"));
    assert.ok(!html.includes("<iframe"));
    assert.ok(!html.includes("alert("));
    assert.ok(!html.includes("javascript:"));
    assert.ok(!html.includes("ontoggle"));
    assert.ok(!html.includes("onclick"));
    assert.ok(!html.includes("onerror"));
    assert.ok(html.includes("<span>bad link</span>"));
    assert.ok(html.includes("<span>bad img</span>"));
  });
});
