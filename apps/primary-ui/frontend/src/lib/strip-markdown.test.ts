import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stripMarkdown } from "./strip-markdown";

describe("stripMarkdown", () => {
  it("strips nested bold and inline code formatting", () => {
    assert.equal(
      stripMarkdown("Стартанул: **`backend-2`**, run `abc-123`"),
      "Стартанул: backend-2, run abc-123",
    );
    assert.equal(
      stripMarkdown("**bold** *italic* ***both*** ~~strike~~"),
      "bold italic both strike",
    );
    assert.equal(stripMarkdown("__bold__ _italic_ ___both___"), "bold italic both");
    assert.equal(stripMarkdown("**_nested_** and ~~**combo**~~"), "nested and combo");
    assert.equal(stripMarkdown("*a* **b** _c_ __d__"), "a b c d");
  });

  it("preserves identifiers, paths, math, and characters inside code spans", () => {
    assert.equal(
      stripMarkdown("check snake_case_name and my_var_2"),
      "check snake_case_name and my_var_2",
    );
    assert.equal(stripMarkdown("тест_имя_файла"), "тест_имя_файла");
    assert.equal(stripMarkdown("~/adi-family and 2 * 3 = 6"), "~/adi-family and 2 * 3 = 6");
    assert.equal(
      stripMarkdown("route `*.adi` and `foo_bar` and `**raw**`"),
      "route *.adi and foo_bar and **raw**",
    );
    assert.equal(stripMarkdown("inline ``a `b` c`` span"), "inline a `b` c span");
    assert.equal(stripMarkdown("keep `$PORT` and `$1`"), "keep $PORT and $1");
    assert.equal(stripMarkdown("[WIP] fix bug"), "[WIP] fix bug");
  });

  it("unwraps links, images, and autolinks", () => {
    assert.equal(
      stripMarkdown("See [the docs](https://example.com/a_(b)) now"),
      "See the docs now",
    );
    assert.equal(stripMarkdown('[**bold link**](https://example.com "Title")'), "bold link");
    assert.equal(
      stripMarkdown("![Captured screenshot](/api/agents/attachment/44e3f173546f84a65f526ea9)"),
      "Captured screenshot",
    );
    assert.equal(stripMarkdown("[![Logo](https://a.test/l.png)](https://a.test)"), "Logo");
    assert.equal(
      stripMarkdown("<https://example.com> <mailto:hi@example.com>"),
      "https://example.com hi@example.com",
    );
  });

  it("strips headings, blockquotes, lists, rules, and tables", () => {
    assert.equal(stripMarkdown("## Deploy status ##"), "Deploy status");
    assert.equal(stripMarkdown("> > # Quoted heading"), "Quoted heading");
    assert.equal(stripMarkdown("- [x] Shipped\n- [ ] Pending\n* Extra"), "Shipped\nPending\nExtra");
    assert.equal(stripMarkdown("Above\n---\nBelow").replace(/\s+/g, " ").trim(), "Above Below");
    assert.equal(
      stripMarkdown("| Service | Status |\n| --- | --- |\n| api | ok |")
        .replace(/\s+/g, " ")
        .trim(),
      "Service Status api ok",
    );
  });

  it("unwraps fenced code blocks and skips raw adi-ui markup", () => {
    assert.equal(
      stripMarkdown("Run:\n```sh\nfoo_bar --flag\n```\ndone").replace(/\s+/g, " ").trim(),
      "Run: foo_bar --flag done",
    );
    assert.equal(stripMarkdown("```ts\nconst x = 1;").replace(/\s+/g, " ").trim(), "const x = 1;");
    assert.equal(
      stripMarkdown('Pick:\n```adi-ui title="Deploy"\n<div>html</div>\n```')
        .replace(/\s+/g, " ")
        .trim(),
      "Pick: Deploy",
    );
    assert.equal(
      stripMarkdown('Pick:\n```adi-snippet\n{"html":"<p>hi</p>"}\n```').replace(/\s+/g, " ").trim(),
      "Pick:",
    );
  });

  it("unescapes backslash-escaped markdown punctuation", () => {
    assert.equal(stripMarkdown("\\*literal\\* and \\#tag"), "*literal* and #tag");
  });
});
