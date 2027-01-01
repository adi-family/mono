import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ArrowUpRight, MessageSquare } from "lucide-react";
import { ChatWaitingStatus } from "@design-system/ui";

import { formatAwait } from "../../lib/app-chat-awaits";

const NOW = 1_800_000_000;

test("ChatWaitingStatus renders chat title, last action badge, compact timer, and cancel button without runId or verbose note", () => {
  const formatted = formatAwait(
    {
      id: "w-1",
      note: "You started agent bb-inpv-solver (run 1798845426734-0000) with:\n\nVery long noisy note paragraph that must not appear.",
      summary:
        "on adi.agents.run.finished carrying agent=bb-inpv-solver, run_id=1798845426734-0000",
      when: { agent: "bb-inpv-solver", run_id: "1798845426734-0000" },
      createdAt: NOW - 21 * 60,
      targetTitle: "Duo Jinja2 sandbox escape",
      targetLastAction: "PyCode",
    },
    undefined,
    NOW,
  );

  const html = renderToStaticMarkup(
    <ChatWaitingStatus
      open
      items={[
        {
          id: formatted.id,
          label: formatted.label,
          summaryLabel: formatted.summaryLabel,
          badge: formatted.lastAction,
          meta: formatted.meta,
          action: (
            <button type="button" data-slot="chat-waiting-target" data-plain="true">
              <MessageSquare aria-hidden="true" strokeWidth={1.5} />
              <span>{formatted.label}</span>
              <ArrowUpRight aria-hidden="true" strokeWidth={1.5} />
            </button>
          ),
        },
      ]}
      onCancel={() => {}}
    />,
  );

  assert.match(html, /data-slot="chat-waiting-status"/);
  assert.match(html, /Waiting on 1 task/);
  assert.match(html, /data-slot="chat-waiting-target"/);
  assert.match(html, /Duo Jinja2 sandbox escape/);
  assert.match(html, /data-slot="chat-waiting-action"[^>]*><span[^>]*>PyCode<\/span>/);
  assert.match(html, /data-slot="chat-waiting-timer"[^>]*>21m<\/span>/);
  assert.match(html, /data-slot="chat-waiting-cancel"/);
  assert.match(html, /aria-label="Cancel waiting: Duo Jinja2 sandbox escape"/);
  assert.ok(!html.includes("1798845426734-0000"));
  assert.ok(!html.includes("Very long noisy note paragraph"));
});

test("ChatWaitingStatus omits action badge gracefully when targetLastAction is absent", () => {
  const formatted = formatAwait(
    {
      id: "w-2",
      note: "Waiting on timer",
      summary: "",
      at: NOW + 120,
    },
    undefined,
    NOW,
  );

  const html = renderToStaticMarkup(
    <ChatWaitingStatus
      open
      items={[
        {
          id: formatted.id,
          label: formatted.label,
          summaryLabel: formatted.summaryLabel,
          badge: formatted.lastAction,
          meta: formatted.meta,
        },
      ]}
      onCancel={() => {}}
    />,
  );

  assert.match(html, /Waiting on timer/);
  assert.match(html, /data-slot="chat-waiting-timer"[^>]*>in 2m<\/span>/);
  assert.ok(!html.includes('data-slot="chat-waiting-action"'));
  assert.ok(!html.includes('data-slot="chat-waiting-target"'));
});
