import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatAgentReactorLabel,
  hasAgentReactor,
  isAgentReactorId,
  parseAgentReactorId,
} from "./message-reactions";
import { toggleTurnReactionOptimistically } from "./app-chat/conversations";
import type { AgentPeek } from "./app-chat/types";

describe("message-reactions helpers", () => {
  it("parses local and remote agent reactor ids", () => {
    assert.deepEqual(parseAgentReactorId("agent:helper"), { id: "helper" });
    assert.deepEqual(parseAgentReactorId("agent:hetzner:helper"), {
      source: "hetzner",
      id: "helper",
    });
    assert.equal(parseAgentReactorId("local"), null);
    assert.equal(parseAgentReactorId("alice"), null);
    assert.equal(parseAgentReactorId("agent:"), null);
  });

  it("detects agent reactors and formats labels", () => {
    assert.equal(isAgentReactorId("agent:slava"), true);
    assert.equal(isAgentReactorId("local"), false);
    assert.equal(hasAgentReactor(["local", "agent:slava"]), true);
    assert.equal(hasAgentReactor(["local", "alice"]), false);
    assert.equal(formatAgentReactorLabel({ id: "slava" }, "Slava"), "Slava · agent");
    assert.equal(
      formatAgentReactorLabel({ id: "slava", source: "hetzner" }, "Slava"),
      "Slava (@hetzner) · agent",
    );
  });

  it("toggles local user reaction optimistically while preserving agent reactions", () => {
    const base: AgentPeek = {
      name: "helper",
      run_id: "r1",
      running: false,
      answerable: true,
      interactive: false,
      caps: {},
      cwd: "",
      output: "",
      awaits: [],
      total_turns: 1,
      turns: [
        {
          role: "user",
          text: "Ship it!",
          seq: 0,
          at: 1000,
          pending: false,
          queued: false,
          images: [],
          steps: [],
          reactions: [{ emoji: "🔥", users: ["agent:helper"] }],
        },
      ],
    };

    const plusOne = toggleTurnReactionOptimistically(base, 0, "🔥", "local");
    assert.deepEqual(plusOne.turns[0]?.reactions, [
      { emoji: "🔥", users: ["agent:helper", "local"] },
    ]);

    const toggledBack = toggleTurnReactionOptimistically(plusOne, 0, "🔥", "local");
    assert.deepEqual(toggledBack.turns[0]?.reactions, [{ emoji: "🔥", users: ["agent:helper"] }]);
  });
});
