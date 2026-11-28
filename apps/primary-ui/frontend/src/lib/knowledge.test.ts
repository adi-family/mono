/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  baseDisplayName,
  baseInitial,
  baseSubtitle,
  buildBaseAddress,
  buildProjectNameMap,
  filterNotesLocally,
  formatKnowledgeAge,
  groupKnowledgeBases,
  isHttpUrl,
  isValidSegment,
  normalizeNote,
  noteExcerpt,
  parseTagInput,
  type KnowledgeBaseDto,
  type KnowledgeNoteDto,
} from "./knowledge";

const sampleBase = (overrides: Partial<KnowledgeBaseDto> = {}): KnowledgeBaseDto => ({
  id: "agent:solver/memory",
  level: "agent",
  owner: "solver",
  name: "memory",
  provider: "sqlite",
  description: null,
  memory: true,
  notes: 12,
  embedded: 12,
  stale: 0,
  error: null,
  created_at: 1700000000,
  updated_at: 1700000000,
  ...overrides,
});

const sampleNote = (overrides: Partial<KnowledgeNoteDto> = {}): KnowledgeNoteDto => ({
  id: "refund-policy",
  base: "agent:support/memory",
  title: "Refund policy",
  body: "## Rules\n\nFull refund within **14 days** of purchase. See [docs](https://example.com).",
  tags: ["billing", "policy"],
  source: null,
  embedded: true,
  chunks: 1,
  model: "jina",
  created_at: 1700000000,
  updated_at: 1700003600,
  ...overrides,
});

test("baseDisplayName formats agent, project, and global bases cleanly", () => {
  const projects = buildProjectNameMap([{ id: "adi-design", name: "ADI Design" }]);

  assert.equal(baseDisplayName(sampleBase()), "solver");
  assert.equal(
    baseDisplayName(sampleBase({ id: "agent:solver/scratch", name: "scratch", memory: false })),
    "solver / scratch",
  );
  assert.equal(
    baseDisplayName(
      sampleBase({
        id: "project:adi-design/design",
        level: "project",
        owner: "adi-design",
        name: "design",
        memory: false,
      }),
      projects,
    ),
    "ADI Design / design",
  );
  assert.equal(
    baseDisplayName(
      sampleBase({
        id: "global/runbooks",
        level: "global",
        owner: null,
        name: "runbooks",
        memory: false,
      }),
    ),
    "runbooks",
  );
});

test("groupKnowledgeBases partitions and sorts bases by display name", () => {
  const grouped = groupKnowledgeBases([
    sampleBase({ id: "agent:zeta/memory", owner: "zeta", name: "memory" }),
    sampleBase({ id: "agent:alpha/memory", owner: "alpha", name: "memory" }),
    sampleBase({
      id: "project:adi/business",
      level: "project",
      owner: "adi",
      name: "business",
      memory: false,
    }),
    sampleBase({
      id: "global/runbooks",
      level: "global",
      owner: null,
      name: "runbooks",
      memory: false,
    }),
  ]);

  assert.deepEqual(
    grouped.agent.map((b) => b.id),
    ["agent:alpha/memory", "agent:zeta/memory"],
  );
  assert.deepEqual(
    grouped.project.map((b) => b.id),
    ["project:adi/business"],
  );
  assert.deepEqual(
    grouped.global.map((b) => b.id),
    ["global/runbooks"],
  );
});

test("baseInitial picks the first alphanumeric character uppercased", () => {
  assert.equal(baseInitial("adi-agent"), "A");
  assert.equal(baseInitial("  _ops"), "O");
  assert.equal(baseInitial(""), "?");
});

test("baseSubtitle includes count, scope label, and stale notice when stale > 0", () => {
  assert.equal(baseSubtitle(sampleBase({ notes: 1, stale: 0 })), "1 note · agent memory");
  assert.equal(
    baseSubtitle(sampleBase({ notes: 5, stale: 2 })),
    "5 notes · agent memory · 2 stale",
  );
  assert.equal(
    baseSubtitle(
      sampleBase({
        level: "project",
        owner: "adi",
        name: "business",
        memory: false,
        notes: 91,
        stale: 0,
      }),
    ),
    "91 notes · project · adi",
  );
});

test("noteExcerpt strips markdown formatting and truncates cleanly", () => {
  const text = noteExcerpt(sampleNote().body, 80);
  assert.equal(text, "Rules Full refund within 14 days of purchase. See docs.");
  assert.equal(noteExcerpt("a".repeat(200), 20), `${"a".repeat(19)}…`);
});

test("filterNotesLocally matches multi-word queries across title, body, tags, and id", () => {
  const notes = [
    sampleNote(),
    sampleNote({
      id: "deploy-steps",
      title: "Staging deploy",
      body: "Merge to main and wait for CI.",
      tags: ["ops"],
    }),
  ];

  assert.equal(filterNotesLocally(notes, "").length, 2);
  assert.deepEqual(
    filterNotesLocally(notes, "refund billing").map((n) => n.id),
    ["refund-policy"],
  );
  assert.deepEqual(
    filterNotesLocally(notes, "ci ops").map((n) => n.id),
    ["deploy-steps"],
  );
  assert.equal(filterNotesLocally(notes, "nonexistent").length, 0);
});

test("parseTagInput normalizes, splits, and deduplicates tags", () => {
  assert.deepEqual(parseTagInput("Ops, billing, ops,  , Net\nBilling"), ["ops", "billing", "net"]);
});

test("buildBaseAddress and isValidSegment enforce store naming rules", () => {
  assert.equal(buildBaseAddress("global", "", "runbooks"), "global/runbooks");
  assert.equal(buildBaseAddress("project", "adi", "business"), "project:adi/business");
  assert.equal(buildBaseAddress("agent", "adi-agent", "memory"), "agent:adi-agent/memory");

  assert.equal(isValidSegment("run-books.v1"), true);
  assert.equal(isValidSegment(".hidden"), false);
  assert.equal(isValidSegment("a/b"), false);
  assert.equal(isValidSegment("has space"), false);
  assert.equal(isValidSegment(""), false);
});

test("isHttpUrl allows only http/https links", () => {
  assert.equal(isHttpUrl("https://withadi.dev/docs"), true);
  assert.equal(isHttpUrl("http://app.adi/tasks"), true);
  assert.equal(isHttpUrl("javascript:alert(1)"), false);
  assert.equal(isHttpUrl("docs/notes.md"), false);
});

test("formatKnowledgeAge formats relative durations", () => {
  const now = 1_700_000_000_000;
  assert.equal(formatKnowledgeAge(1_700_000_000 - 10, now), "now");
  assert.equal(formatKnowledgeAge(1_700_000_000 - 300, now), "5m");
  assert.equal(formatKnowledgeAge(1_700_000_000 - 7200, now), "2h");
  assert.equal(formatKnowledgeAge(1_700_000_000 - 86400 * 3, now), "3d");
  assert.equal(formatKnowledgeAge(0, now), "—");
});

test("normalizeNote defaults omitted tags and optional fields safely", () => {
  const normalized = normalizeNote({ id: "note-1", title: "Hello", body: "World" }, "global/ops");
  assert.deepEqual(normalized.tags, []);
  assert.equal(normalized.base, "global/ops");
  assert.equal(normalized.source, null);
  assert.equal(normalized.embedded, false);
});
