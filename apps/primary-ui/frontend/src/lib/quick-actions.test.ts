import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildPostOnboardingQuickActions, primaryAgentDraftHref } from "./quick-actions";

describe("buildPostOnboardingQuickActions", () => {
  it("omits migration actions when no prior Claude Code or Codex usage was detected", () => {
    const actions = buildPostOnboardingQuickActions([]);
    assert.deepEqual(
      actions.map((a) => a.id),
      ["import-project", "create-project", "create-app", "browse-marketplace"],
    );
    const marketplace = actions.find((a) => a.id === "browse-marketplace");
    assert.equal(marketplace?.kind, "route");
    assert.equal(marketplace?.to, "/marketplace");
    for (const action of actions.filter((a) => a.kind === "chat")) {
      assert.ok(action.prompt && action.prompt.length > 20, `missing prompt for ${action.id}`);
    }
  });

  it("prepends Claude Code and Codex migration actions when prior sessions exist", () => {
    const actions = buildPostOnboardingQuickActions([
      { tool: "claude-code", label: "Claude Code", session_count: 4, config_items: 1 },
      { tool: "codex", label: "Codex", session_count: 1, config_items: 0 },
    ]);
    assert.deepEqual(
      actions.map((a) => a.id),
      [
        "migrate-claude-code",
        "migrate-codex",
        "import-project",
        "create-project",
        "create-app",
        "browse-marketplace",
      ],
    );
    assert.match(actions[0].description, /4 sessions/);
    assert.match(actions[0].description, /1 config item/);
    assert.match(actions[1].description, /1 session found/);
  });

  it("builds a primary-agent draft deep link", () => {
    const href = primaryAgentDraftHref("Hello ADI");
    assert.equal(href, "/chats?agent=adi-agent&draft=Hello+ADI");
  });
});
