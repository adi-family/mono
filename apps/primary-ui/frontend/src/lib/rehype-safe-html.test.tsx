import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

import { rehypeSafeHtml, sanitizeHtmlUrl } from "./rehype-safe-html";

function render(md: string) {
  return renderToStaticMarkup(
    <Markdown remarkPlugins={[remarkGfm, remarkBreaks]} rehypePlugins={[rehypeSafeHtml]}>
      {md}
    </Markdown>,
  );
}

describe("sanitizeHtmlUrl", () => {
  it("allows relative URLs and http/https/mailto schemes", () => {
    assert.equal(sanitizeHtmlUrl("/files?path=docs/readme.mdx"), "/files?path=docs/readme.mdx");
    assert.equal(sanitizeHtmlUrl("#section-1"), "#section-1");
    assert.equal(sanitizeHtmlUrl("./images/a.png"), "./images/a.png");
    assert.equal(sanitizeHtmlUrl("https://example.com/a:b"), "https://example.com/a:b");
    assert.equal(sanitizeHtmlUrl("http://example.com"), "http://example.com");
    assert.equal(sanitizeHtmlUrl("mailto:user@example.com"), "mailto:user@example.com");
  });

  it("rejects javascript, vbscript, data, and control-char obfuscated URIs", () => {
    assert.equal(sanitizeHtmlUrl("javascript:alert(1)"), null);
    assert.equal(sanitizeHtmlUrl("  JaVaScRiPt:alert(1)"), null);
    assert.equal(sanitizeHtmlUrl("java\tscript:alert(1)"), null);
    assert.equal(sanitizeHtmlUrl("java\nscript:alert(1)"), null);
    assert.equal(sanitizeHtmlUrl("\u0000javascript:alert(1)"), null);
    assert.equal(sanitizeHtmlUrl("vbscript:msgbox(1)"), null);
    assert.equal(sanitizeHtmlUrl("data:text/html,<script>alert(1)</script>"), null);
  });
});

describe("rehypeSafeHtml", () => {
  it("parses <details><summary><code> inline and multi-line with markdown body", () => {
    const inlineHtml = render(
      "<details><summary><code>git diff</code></summary>Summary body</details>",
    );
    assert.ok(
      inlineHtml.includes(
        "<details><summary><code>git diff</code></summary>Summary body</details>",
      ),
    );

    const blockHtml = render(
      [
        "<details open>",
        "<summary>Inspect <code>config.toml</code></summary>",
        "",
        "Some **bold** text and:",
        "",
        "```ts",
        "const ok = true;",
        "```",
        "",
        "</details>",
      ].join("\n"),
    );
    assert.ok(blockHtml.includes('<details open="">'));
    assert.ok(blockHtml.includes("<summary>Inspect <code>config.toml</code></summary>"));
    assert.ok(blockHtml.includes("<strong>bold</strong>"));
    assert.ok(blockHtml.includes('<code class="language-ts">const ok = true;\n</code>'));
  });

  it("supports nested <details> and standard safe inline/block HTML tags", () => {
    const html = render(
      [
        "<details>",
        "<summary>Outer <code>a</code></summary>",
        "",
        "<details open>",
        "<summary>Inner <code>b</code></summary>",
        "",
        'Press <kbd>⌘</kbd>+<kbd>K</kbd>, H<sub>2</sub>O<sup>2</sup>, <mark>hi</mark>, <ins>new</ins>, <del>old</del>, <abbr title="HyperText Markup Language">HTML</abbr>.',
        "",
        "</details>",
        "",
        "<dl><dt>Term</dt><dd>Definition<br/>Line 2</dd></dl>",
        "",
        "</details>",
      ].join("\n"),
    );
    assert.equal((html.match(/<details/g) ?? []).length, 2);
    assert.ok(html.includes("<kbd>⌘</kbd>+<kbd>K</kbd>"));
    assert.ok(html.includes("<sub>2</sub>"));
    assert.ok(html.includes("<sup>2</sup>"));
    assert.ok(html.includes("<mark>hi</mark>"));
    assert.ok(html.includes("<ins>new</ins>"));
    assert.ok(html.includes("<del>old</del>"));
    assert.ok(html.includes('<abbr title="HyperText Markup Language">HTML</abbr>'));
    assert.ok(html.includes("<dl><dt>Term</dt><dd>Definition<br/>Line 2</dd></dl>"));
  });

  it("decodes HTML entities in text and attributes while still blocking encoded XSS", () => {
    const html = render(
      '<details><summary><code>Array&lt;string&gt;</code> &amp; &rarr;</summary><a href="&#106;avascript:alert(1)">bad</a></details>',
    );
    assert.ok(html.includes("<code>Array&lt;string&gt;</code> &amp; →"));
    assert.ok(!html.includes("javascript:"));
    assert.ok(html.includes("<a>bad</a>"));
  });

  it("preserves unknown angle-bracket tokens like generics and CLI placeholders as escaped text", () => {
    const html = render("Use `Result` or plain Vec<String> and run adi-mono <slug>.");
    assert.ok(html.includes("Vec&lt;String&gt;"));
    assert.ok(html.includes("&lt;slug&gt;"));
  });

  it("strips dangerous tags, inner script/style/iframe/svg payloads, event handlers, and styles", () => {
    const html = render(
      [
        "<script>alert('xss')</script>",
        "<script>",
        "",
        "alert('split-xss')",
        "",
        "</script>",
        "<style>body{display:none}</style>",
        '<iframe src="https://evil.example" srcdoc="<script>alert(1)</script>">fallback</iframe>',
        '<svg onload="alert(1)"><script>alert(2)</script></svg>',
        '<details open ontoggle="alert(1)" style="position:fixed" data-slot="fake"><summary onclick="alert(2)">Safe</summary><img src="https://example.com/a.png" onerror="alert(3)" /><a href="javascript:alert(4)">nope</a></details>',
      ].join("\n\n"),
    );

    assert.ok(!html.includes("<script"));
    assert.ok(!html.includes("alert("));
    assert.ok(!html.includes("<style"));
    assert.ok(!html.includes("display:none"));
    assert.ok(!html.includes("<iframe"));
    assert.ok(!html.includes("fallback"));
    assert.ok(!html.includes("<svg"));
    assert.ok(!html.includes("ontoggle"));
    assert.ok(!html.includes("onclick"));
    assert.ok(!html.includes("onerror"));
    assert.ok(!html.includes("style="));
    assert.ok(!html.includes("data-slot="));
    assert.ok(!html.includes("javascript:"));
    assert.ok(html.includes("<summary>Safe</summary>"));
    assert.ok(html.includes('src="https://example.com/a.png"'));
  });

  it("strips HTML comments and handles unclosed tags gracefully", () => {
    const html = render("<!-- hidden --><details><summary>Streaming <code>partial");
    assert.ok(!html.includes("hidden"));
    assert.ok(
      html.includes("<details><summary>Streaming <code>partial</code></summary></details>"),
    );
  });

  it("never nests block HTML elements inside <p>", () => {
    const html = render("Intro <details><summary>More</summary>Body</details> outro");
    assert.ok(!html.includes("<p><details"));
    assert.match(html, /<p>Intro\s*<\/p>/);
    assert.ok(html.includes("<details><summary>More</summary>Body</details>"));
    assert.match(html, /<p>\s*outro<\/p>/);
  });
});
