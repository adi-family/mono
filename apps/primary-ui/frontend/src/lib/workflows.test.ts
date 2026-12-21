/// <reference types="node" />
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  filterWorkflows,
  isTerminalRunStatus,
  parseRunInputJson,
  parseWorkflowTab,
  runStatusVariant,
  seedWorkflowInputJson,
  skeletonFromSchema,
  stepOutcomeVariant,
  workflowFileEditorHref,
  workflowHref,
  workflowRunDetailKey,
  workflowRunsKey,
  workflowSourceKey,
  workflowsKey,
  type WorkflowDto,
} from "./workflows";

const list: WorkflowDto[] = [
  {
    id: "daily-digest",
    project: null,
    path: "workflows/daily-digest.ts",
    enabled: true,
    triggers: ["cron 0 9 * * *"],
  },
  {
    id: "triage-pr",
    project: "adin",
    path: "projects/adin/workflows/triage-pr.ts",
    enabled: false,
    triggers: ["event github.pr.opened"],
  },
];

test("workflow query keys and href builders encode machine, workflow id, tab, and file path", () => {
  assert.deepEqual(workflowsKey(), ["settings-workflows", ""]);
  assert.deepEqual(workflowsKey("studio"), ["settings-workflows", "studio"]);
  assert.deepEqual(workflowSourceKey("studio", "workflows/a.ts"), [
    "settings-workflow-source",
    "studio",
    "workflows/a.ts",
  ]);
  assert.deepEqual(workflowRunsKey(undefined, "w1"), ["settings-workflow-runs", "", "w1"]);
  assert.deepEqual(workflowRunDetailKey("studio", "r1"), [
    "settings-workflow-run-detail",
    "studio",
    "r1",
  ]);

  assert.equal(workflowHref(), "/settings/workflows");
  assert.equal(workflowHref("daily-digest"), "/settings/workflows?workflow=daily-digest");
  assert.equal(workflowHref("daily-digest", "input"), "/settings/workflows?workflow=daily-digest");
  assert.equal(
    workflowHref("daily-digest", "runs"),
    "/settings/workflows?workflow=daily-digest&tab=runs",
  );
  assert.equal(
    workflowFileEditorHref("workflows/daily-digest.ts"),
    "/files?path=workflows%2Fdaily-digest.ts",
  );
  assert.equal(
    workflowFileEditorHref("workflows/daily-digest.ts", "studio"),
    "/files?path=workflows%2Fdaily-digest.ts&node=studio",
  );
});

test("parseWorkflowTab falls back to input for unknown or null values", () => {
  assert.equal(parseWorkflowTab(null), "input");
  assert.equal(parseWorkflowTab("unknown"), "input");
  assert.equal(parseWorkflowTab("output"), "output");
  assert.equal(parseWorkflowTab("code"), "code");
  assert.equal(parseWorkflowTab("run"), "run");
  assert.equal(parseWorkflowTab("runs"), "runs");
});

test("filterWorkflows supports search words and global/project scope filtering", () => {
  assert.deepEqual(
    filterWorkflows(list, "").map((w) => w.id),
    ["daily-digest", "triage-pr"],
  );
  assert.deepEqual(
    filterWorkflows(list, "", "global").map((w) => w.id),
    ["daily-digest"],
  );
  assert.deepEqual(
    filterWorkflows(list, "", "project").map((w) => w.id),
    ["triage-pr"],
  );
  assert.deepEqual(
    filterWorkflows(list, "adin github").map((w) => w.id),
    ["triage-pr"],
  );
});

test("skeletonFromSchema and seedWorkflowInputJson build nested defaults and examples", () => {
  assert.equal(seedWorkflowInputJson(null), "{}");
  assert.deepEqual(
    skeletonFromSchema({
      type: "object",
      properties: {
        repo: { type: "string", examples: ["adi/core"] },
        count: { type: "integer", default: 5 },
        dryRun: { type: "boolean" },
        tags: { type: "array" },
        nested: { properties: { note: { type: "string" } } },
      },
    }),
    {
      repo: "adi/core",
      count: 5,
      dryRun: false,
      tags: [],
      nested: { note: "" },
    },
  );
});

test("parseRunInputJson accepts blank or valid JSON and reports invalid JSON", () => {
  assert.deepEqual(parseRunInputJson("   "), { ok: true, value: undefined });
  assert.deepEqual(parseRunInputJson('{"a":1}'), { ok: true, value: { a: 1 } });
  const bad = parseRunInputJson("{bad}");
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.error, /valid JSON/);
});

test("run and step status helpers classify terminal and badge variants", () => {
  assert.equal(isTerminalRunStatus("done"), true);
  assert.equal(isTerminalRunStatus("failed"), true);
  assert.equal(isTerminalRunStatus("stuck"), true);
  assert.equal(isTerminalRunStatus("running"), false);
  assert.equal(isTerminalRunStatus("waiting on task"), false);

  assert.equal(runStatusVariant("done"), "success");
  assert.equal(runStatusVariant("failed"), "destructive");
  assert.equal(runStatusVariant("running"), "warning");

  assert.equal(stepOutcomeVariant("ok"), "success");
  assert.equal(stepOutcomeVariant("gave_up"), "destructive");
  assert.equal(stepOutcomeVariant("timed_out"), "destructive");
});
