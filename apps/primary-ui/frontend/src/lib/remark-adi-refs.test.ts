import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { remarkAdiRefs, type MdastNode } from "./remark-adi-refs";

describe("remarkAdiRefs AST plugin", () => {
  it("skips fenced code blocks, inline code, and links", () => {
    const tree: MdastNode = {
      type: "root",
      children: [
        { type: "code", value: "[[adi:task:T-1|Inside fence]]" },
        {
          type: "paragraph",
          children: [
            { type: "inlineCode", value: "[[adi:chat:run-1|Inline code]]" },
            { type: "text", value: " and " },
            {
              type: "link",
              children: [{ type: "text", value: "[[adi:agent:coder|Inside link]]" }],
            },
          ],
        },
      ],
    };
    remarkAdiRefs()(tree);
    assert.equal(tree.children![0].type, "code");
    assert.equal(tree.children![0].value, "[[adi:task:T-1|Inside fence]]");
    assert.equal(tree.children![1].children![0].type, "inlineCode");
    assert.equal(tree.children![1].children![2].children![0].type, "text");
  });

  it("splits paragraphs around explicit ![[adi:...]] embeds so blocks never nest in paragraphs", () => {
    const tree: MdastNode = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [{ type: "text", value: "Before ![[adi:task:T-5|Fix bug]] after" }],
        },
      ],
    };
    remarkAdiRefs()(tree);
    assert.equal(tree.children!.length, 3);
    assert.equal(tree.children![0].type, "paragraph");
    assert.equal(tree.children![1].type, "adiRef");
    assert.equal(tree.children![1].data?.hProperties?.["data-display"], "block");
    assert.equal(tree.children![2].type, "paragraph");
  });
});
