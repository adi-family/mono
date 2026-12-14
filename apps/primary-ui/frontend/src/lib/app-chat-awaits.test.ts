import assert from "node:assert/strict";
import test from "node:test";

import { formatAwait } from "./app-chat-awaits";

const NOW = 1_800_000_000;

test("formats a follow_the_run agent await without prompt wall-of-text or wake boilerplate", () => {
  const rawNote =
    "You started agent backend-2 (run 1797216965953-0000) with:\n\n" +
    "FOLLOW-UP to your run 1797214846057-0000 (branch `ws-digitalkassa`) — ONE CHANGE, and it is a fiscal attribute, so get it exactly right. " +
    "IHOR RULED TODAY 14.12.2026: «НДС должен быть 0». Your current default is `vat=11` (22% inclusive), and the test receipt came back with 198.36 ₽ of VAT.\n\n" +
    "This wake fires on any of four things: the run finishing for real, the run sending you an interim report on purpose (`adi.agents.run.reported`), " +
    "the run stopping to ask a person something (`adi.agents.question.asked`), or a turn ending with the run still waiting on something of its own (`adi.agents.run.idle`). " +
    "`adi-mono agents runs --agent backend-2` has the full picture either way.";

  const formatted = formatAwait(
    {
      id: "w-1",
      note: rawNote,
      summary:
        "on adi.agents.run.finished, adi.agents.run.reported, adi.agents.question.asked, adi.agents.run.idle carrying agent=backend-2, run_id=1797216965953-0000",
      events: [
        "adi.agents.run.finished",
        "adi.agents.run.reported",
        "adi.agents.question.asked",
        "adi.agents.run.idle",
      ],
      when: { agent: "backend-2", run_id: "1797216965953-0000" },
      createdAt: NOW - 180,
    },
    "remote-node",
    NOW,
  );

  assert.deepEqual(formatted.target, {
    agent: "backend-2",
    runId: "1797216965953-0000",
    source: "remote-node",
  });
  assert.equal(formatted.label, "Agent backend-2");
  assert.ok(formatted.summaryLabel.startsWith("backend-2 — FOLLOW-UP to your run"));
  assert.ok(formatted.detail);
  assert.ok(!formatted.detail.includes("You started agent"));
  assert.ok(!formatted.detail.includes("This wake fires on"));
  assert.ok(formatted.detail.length <= 145);
  assert.equal(formatted.meta, "waiting 3m");
});

test("detects agent target from summary or note when server omits when", () => {
  const fromSummary = formatAwait(
    {
      id: "w-2",
      note: "Check backend status",
      summary: "on adi.agents.run.finished carrying agent=ops-1, run_id=42",
    },
    undefined,
    NOW,
  );
  assert.deepEqual(fromSummary.target, { agent: "ops-1", runId: "42" });
  assert.equal(fromSummary.detail, "Check backend status");

  const fromNote = formatAwait(
    {
      id: "w-3",
      note: "You started agent qa-bot (run 99-0000) with:\n\nRun smoke tests\n\nThis wake fires on any of four things: ...",
      summary: "",
    },
    undefined,
    NOW,
  );
  assert.deepEqual(fromNote.target, { agent: "qa-bot", runId: "99-0000" });
  assert.equal(fromNote.detail, "Run smoke tests");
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
  assert.equal(timerAwait.meta, "next in 2m · every 1m · expires in 1h");
  assert.ok(!JSON.stringify(timerAwait).includes("topsecret"));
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
