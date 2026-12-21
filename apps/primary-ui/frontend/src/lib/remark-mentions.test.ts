import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { findMentionMatches, remarkMentions } from "./remark-mentions";
import type { MdastNode } from "./remark-adi-refs";

describe("remark-mentions", () => {
  it("extracts @agent, @local:agent, @node:agent, and @all while trimming trailing punctuation", () => {
    const matches = findMentionMatches(
      "@bugbounty-adi-agent, you're tagged! Check with @local:adi-agent, @hetzner-nosh:ihor-base: and @all.",
    );
    assert.deepEqual(
      matches.map((m) => m.handle),
      ["bugbounty-adi-agent", "local:adi-agent", "hetzner-nosh:ihor-base", "all"],
    );
  });

  it("ignores email addresses and npm scoped packages", () => {
    assert.deepEqual(
      findMentionMatches("email alice@example.com or install @tanstack/react-query"),
      [],
    );
  });

  it("transforms text nodes while skipping code blocks and inline code", () => {
    const tree: MdastNode = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "Hey @bugbounty-adi-agent, check " },
            { type: "inlineCode", value: "@not-a-pill" },
          ],
        },
        {
          type: "code",
          value: "@also-not-a-pill",
        },
      ],
    };
    remarkMentions()(tree);
    const para = tree.children?.[0];
    assert.equal(para?.children?.[1]?.type, "adiMention");
    assert.equal(para?.children?.[1]?.data?.hProperties?.["data-handle"], "bugbounty-adi-agent");
    assert.equal(para?.children?.[3]?.type, "inlineCode");
    assert.equal(tree.children?.[1]?.type, "code");
  });
});
