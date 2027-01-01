import assert from "node:assert/strict";
import test from "node:test";

import { formatAwait } from "./app-chat-awaits";

const NOW = 1_800_000_000;

test("formats a watched agent run with target title, last action, compact timer, and no verbose note or runId", () => {
  const rawNote =
    "You started agent bb-inpv-solver (run 1798845426734-0000) with:\n\n" +
    "bb-inpv-solver R01 (Duo Jinja2 sandbox escape, BUGBOUNTY-2321, hyp #17447) finished/reported. " +
    "Read `run-said 1798845426734-0000`: did it confirm the escape?\n\n" +
    "This wake fires on any of four things: the run finishing for real, the run sending you an interim report...";

  const formatted = formatAwait(
    {
      id: "w-1",
      note: rawNote,
      summary:
        "on adi.agents.run.finished, adi.agents.run.reported carrying agent=bb-inpv-solver, run_id=1798845426734-0000",
      events: ["adi.agents.run.finished", "adi.agents.run.reported"],
      when: { agent: "bb-inpv-solver", run_id: "1798845426734-0000" },
      createdAt: NOW - 21 * 60,
      targetTitle: "Duo Jinja2 sandbox escape",
      targetLastAction: "PyCode",
    },
    "remote-node",
    NOW,
  );

  assert.deepEqual(formatted.target, {
    agent: "bb-inpv-solver",
    runId: "1798845426734-0000",
    source: "remote-node",
  });
  assert.equal(formatted.label, "Duo Jinja2 sandbox escape");
  assert.equal(formatted.lastAction, "PyCode");
  assert.equal(formatted.meta, "21m");
  assert.equal(formatted.summaryLabel, "Duo Jinja2 sandbox escape · PyCode");
  assert.ok(!formatted.label.includes("1798845426734-0000"));
  assert.ok(!formatted.summaryLabel.includes("1798845426734-0000"));
  assert.ok(!formatted.summaryLabel.includes("This wake fires on"));
});

test("falls back to target agent name and omits lastAction when server omits target metadata", () => {
  const fromSummary = formatAwait(
    {
      id: "w-2",
      note: "Check backend status with lots of extra details",
      summary: "on adi.agents.run.finished carrying agent=ops-1, run_id=42",
      createdAt: NOW - 45,
    },
    undefined,
    NOW,
  );
  assert.deepEqual(fromSummary.target, { agent: "ops-1", runId: "42" });
  assert.equal(fromSummary.label, "ops-1");
  assert.equal(fromSummary.summaryLabel, "ops-1");
  assert.equal(fromSummary.lastAction, undefined);
  assert.equal(fromSummary.meta, "45s");

  const fromNote = formatAwait(
    {
      id: "w-3",
      note: "You started agent qa-bot (run 99-0000) with:\n\nRun smoke tests\n\nThis wake fires on any of four things: ...",
      summary: "",
      createdAt: NOW - (3600 + 5 * 60),
    },
    undefined,
    NOW,
  );
  assert.deepEqual(fromNote.target, { agent: "qa-bot", runId: "99-0000" });
  assert.equal(fromNote.label, "qa-bot");
  assert.equal(fromNote.meta, "1h 5m");
});

test("keeps lastAction visible in summaryLabel even when targetTitle is long", () => {
  const formatted = formatAwait(
    {
      id: "w-long",
      note: "",
      summary: "",
      when: { agent: "backend-2", run_id: "123" },
      targetTitle:
        "Investigate intermittent timeout during parallel database migration verification in staging",
      targetLastAction: "Running unit tests",
      createdAt: NOW - 3600,
    },
    undefined,
    NOW,
  );

  assert.equal(formatted.lastAction, "Running unit tests");
  assert.equal(formatted.meta, "1h");
  assert.ok(formatted.summaryLabel.endsWith("· Running unit tests"));
  assert.ok(formatted.summaryLabel.length <= 92);
});

test("formats event and timer awaits concisely and never leaks check commands", () => {
  const eventAwait = formatAwait(
    {
      id: "build",
      note: "Waiting for the build to finish.",
      summary: "on build.finished",
      check: "private-build-command --token secret",
    },
    undefined,
    NOW,
  );
  assert.equal(eventAwait.target, undefined);
  assert.equal(eventAwait.label, "Waiting for the build to finish.");
  assert.equal(eventAwait.meta, "on build.finished");
  assert.ok(!JSON.stringify(eventAwait).includes("private-"));

  const timerAwait = formatAwait(
    {
      id: "poll",
      note: "Check deployment health",
      summary: "at 14:05 UTC, then every 60s, if the check passes",
      at: NOW + 120,
      every: 60,
      expiresAt: NOW + 3600,
      check: "curl -H 'Authorization: Bearer topsecret' https://internal/health",
    },
    undefined,
    NOW,
  );
  assert.equal(timerAwait.label, "Check deployment health");
  assert.equal(timerAwait.meta, "in 2m · every 1m");
  assert.ok(!JSON.stringify(timerAwait).includes("topsecret"));

  const dueAwait = formatAwait(
    {
      id: "due",
      note: "Retry sync",
      summary: "",
      at: NOW - 10,
    },
    undefined,
    NOW,
  );
  assert.equal(dueAwait.meta, "due now");
});

test("falls back cleanly when note and summary are empty", () => {
  const empty = formatAwait(
    { id: "unknown", note: "  ", summary: "", check: "never-show-this-command" },
    undefined,
    NOW,
  );
  assert.equal(empty.label, "Waiting for a background task to finish.");
  assert.equal(empty.meta, undefined);
  assert.ok(!JSON.stringify(empty).includes("never-show"));
});
