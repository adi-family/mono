/// <reference types="node" />
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  filterTools,
  formatToolExitStatus,
  isToolArchived,
  parseToolScopeFilter,
  shortToolId,
  sortTools,
  splitToolArgs,
  toolCodeLanguage,
  toolScopeFilterValue,
  toolScopes,
  toolsKey,
  toolSourceKind,
  type ToolDto,
} from "./tools";

const tool = (id: string, name: string, extra: Partial<ToolDto> = {}): ToolDto => ({
  id,
  name,
  runtime: "sh",
  linked: false,
  bin_name: name,
  system: false,
  created_at: 1_700_000_000,
  ...extra,
});

const projects = [
  { id: "p-web", name: "Web App" },
  { id: "p-api", name: "API Server" },
];

const list: ToolDto[] = [
  tool("aaaa-1111", "deploy", {
    runtime: "ts",
    description: "Push release artifacts",
    project: "p-web",
  }),
  tool("bbbb-2222", "lint", {
    linked: true,
    path: "/Users/dev/scripts/lint.sh",
    description: "Run repository linter",
  }),
  tool("cccc-3333", "adi-status", {
    system: true,
    bin_name: "adi-status",
    description: "Built-in health check",
  }),
  tool("dddd-4444", "legacy-sync", {
    archived_at: 1_700_000_500,
    project: "p-api",
  }),
];

test("toolsKey scopes cache by machine and helpers classify tool metadata", () => {
  assert.deepEqual(toolsKey(), ["settings-tools", ""]);
  assert.deepEqual(toolsKey("mac-mini"), ["settings-tools", "mac-mini"]);

  assert.equal(shortToolId("aaaa-1111-2222"), "aaaa");
  assert.equal(shortToolId("plain"), "plain");

  assert.equal(toolSourceKind(list[0]), "owned");
  assert.equal(toolSourceKind(list[1]), "linked");
  assert.equal(toolSourceKind(list[2]), "system");

  assert.equal(isToolArchived(list[0]), false);
  assert.equal(isToolArchived(list[3]), true);

  assert.equal(toolCodeLanguage("sh"), "sh");
  assert.equal(toolCodeLanguage("ts"), "ts");
  assert.equal(toolCodeLanguage("py"), "py");
  assert.equal(toolCodeLanguage("other"), "plain");
});

test("splitToolArgs splits whitespace and respects quoted arguments", () => {
  assert.deepEqual(splitToolArgs(""), []);
  assert.deepEqual(splitToolArgs("  --dry-run   env=prod "), ["--dry-run", "env=prod"]);
  assert.deepEqual(splitToolArgs("--msg \"hello world\" 'single quoted' plain"), [
    "--msg",
    "hello world",
    "single quoted",
    "plain",
  ]);
  assert.deepEqual(splitToolArgs('a\\ b "escaped \\"quote\\""'), ["a b", 'escaped "quote"']);
});

test("sortTools, toolScopes, and filterTools handle scopes and multi-word queries", () => {
  assert.deepEqual(
    sortTools(list).map((t) => t.name),
    ["adi-status", "deploy", "legacy-sync", "lint"],
  );

  assert.deepEqual(toolScopes(list, projects), [
    { value: "all", label: "All scopes", count: 4 },
    { value: "global", label: "Global", count: 2 },
    { value: "project:p-api", label: "API Server", count: 1 },
    { value: "project:p-web", label: "Web App", count: 1 },
  ]);

  for (const scope of ["all", "global", { project: "p-web" }] as const) {
    assert.deepEqual(parseToolScopeFilter(toolScopeFilterValue(scope)), scope);
  }
  assert.equal(parseToolScopeFilter("project:"), "all");

  assert.deepEqual(
    filterTools(list, "", "global", projects).map((t) => t.name),
    ["lint", "adi-status"],
  );
  assert.deepEqual(
    filterTools(list, "", { project: "p-web" }, projects).map((t) => t.name),
    ["deploy"],
  );
  assert.deepEqual(
    filterTools(list, "linked linter", "all", projects).map((t) => t.name),
    ["lint"],
  );
  assert.deepEqual(
    filterTools(list, "web ts", "all", projects).map((t) => t.name),
    ["deploy"],
  );
});

test("formatToolExitStatus returns clear labels and badge variants", () => {
  assert.deepEqual(formatToolExitStatus(null, null, true), {
    label: "Running…",
    variant: "warning",
  });
  assert.deepEqual(formatToolExitStatus(undefined, null, false), {
    label: "Ready",
    variant: "muted",
  });
  assert.deepEqual(formatToolExitStatus(0, true, false), {
    label: "exit 0",
    variant: "success",
  });
  assert.deepEqual(formatToolExitStatus(2, false, false), {
    label: "exit 2",
    variant: "destructive",
  });
  assert.deepEqual(formatToolExitStatus(null, false, false), {
    label: "no exit code",
    variant: "destructive",
  });
});
