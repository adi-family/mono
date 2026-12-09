/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CUSTOM_CATEGORY_VALUE,
  draftOfInstall,
  emptySoftwareDraft,
  formatScannedAt,
  groupCategories,
  newSoftwareHref,
  normalizeSlug,
  parseArgsLines,
  parseEnvLines,
  parseVersionArgs,
  readCachedSoftware,
  saveSoftwareBody,
  softwareDraftProblem,
  softwareHref,
  softwareKey,
  sourceDisplayLabel,
  writeCachedSoftware,
  type SoftwareCategory,
  type SoftwareInstall,
  type SoftwareState,
} from "./software";

const sampleCategories: SoftwareCategory[] = [
  {
    slug: "claude-code",
    name: "Claude Code CLI",
    group: "agent-cli",
    description: "Anthropic CLI",
    binaries: ["claude"],
    builtin: true,
    default_id: "auto:claude-code:local",
  },
  {
    slug: "codex",
    name: "Codex CLI",
    group: "agent-cli",
    description: "OpenAI CLI",
    binaries: ["codex"],
    builtin: true,
    default_id: null,
  },
  {
    slug: "bun",
    name: "Bun",
    group: "runtime",
    description: "JS runtime",
    binaries: ["bun"],
    builtin: true,
    default_id: "auto:bun:homebrew",
  },
];

const sampleInstalls: SoftwareInstall[] = [
  {
    id: "auto:claude-code:local",
    category: "claude-code",
    label: "~/.local/bin",
    path: "/Users/alice/.local/bin/claude",
    source: "local",
    origin: "detected",
    version: "2.1.0 (Claude Code)",
    available: true,
    is_default: true,
  },
  {
    id: "auto:bun:homebrew",
    category: "bun",
    label: "Homebrew",
    path: "/opt/homebrew/bin/bun",
    source: "homebrew",
    origin: "detected",
    version: "1.3.14",
    available: true,
    is_default: true,
  },
  {
    id: "auto:bun:home",
    category: "bun",
    label: "~/.bun/bin",
    path: "/Users/alice/.bun/bin/bun",
    source: "bun",
    origin: "detected",
    version: "1.3.5",
    available: true,
    is_default: false,
  },
];

test("query keys and URLs encode category and manual entry params", () => {
  assert.deepEqual(softwareKey(), ["settings-software", ""]);
  assert.deepEqual(softwareKey("studio"), ["settings-software", "studio"]);
  assert.equal(softwareHref(), "/settings/software");
  assert.equal(softwareHref("claude-corp"), "/settings/software?entry=claude-corp");
  assert.equal(newSoftwareHref(), "/settings/software?new=1");
  assert.equal(newSoftwareHref("claude-code"), "/settings/software?new=1&category=claude-code");
});

test("groupCategories splits by group, supports installed/missing filters and multi-word search", () => {
  const all = groupCategories(sampleCategories, sampleInstalls, "", "all");
  assert.deepEqual(
    all.map((g) => g.group),
    ["agent-cli", "runtime"],
  );
  assert.equal(all[1].items[0].installs.length, 2);

  const installedOnly = groupCategories(sampleCategories, sampleInstalls, "", "installed");
  assert.deepEqual(
    installedOnly.flatMap((g) => g.items.map((i) => i.category.slug)),
    ["claude-code", "bun"],
  );

  const missingOnly = groupCategories(sampleCategories, sampleInstalls, "", "missing");
  assert.deepEqual(
    missingOnly.flatMap((g) => g.items.map((i) => i.category.slug)),
    ["codex"],
  );

  const search = groupCategories(sampleCategories, sampleInstalls, "1.3.5 bun", "all");
  assert.deepEqual(
    search.flatMap((g) => g.items.map((i) => i.category.slug)),
    ["bun"],
  );
});

test("normalizeSlug, env/arg parsing, validation, and saveSoftwareBody handle geek inputs", () => {
  assert.equal(normalizeSlug("Claude Code CLI"), "claude-code-cli");
  assert.deepEqual(parseArgsLines(" --config \n\n /etc/a.json "), ["--config", "/etc/a.json"]);
  assert.deepEqual(parseVersionArgs("  -v  --short "), ["-v", "--short"]);
  assert.deepEqual(parseEnvLines("FOO=bar\n# comment\nCLAUDE_CONFIG_DIR=/tmp/c=1"), {
    ok: true,
    value: { FOO: "bar", CLAUDE_CONFIG_DIR: "/tmp/c=1" },
  });
  assert.equal(parseEnvLines("INVALID_LINE").ok, false);
  assert.equal(parseEnvLines("1BAD=val").ok, false);

  const empty = emptySoftwareDraft("claude-code", ["claude-code", "codex"]);
  assert.match(softwareDraftProblem(empty) ?? "", /path/i);

  const custom = {
    ...emptySoftwareDraft(undefined, ["claude-code"]),
    categoryChoice: CUSTOM_CATEGORY_VALUE,
    customSlug: "Aider CLI",
    customName: "Aider CLI",
    label: "Work Aider",
    path: " ~/.local/bin/aider ",
    argsText: "--no-auto-commits\n--yes",
    envText: "AIDER_MODEL=opus",
    versionArgsText: "--version",
    notes: "Custom build",
    setDefault: true,
  };
  assert.equal(softwareDraftProblem(custom), null);
  assert.deepEqual(saveSoftwareBody(custom), {
    id: "",
    category: "aider-cli",
    category_name: "Aider CLI",
    category_description: "",
    label: "Work Aider",
    path: "~/.local/bin/aider",
    args: ["--no-auto-commits", "--yes"],
    env: { AIDER_MODEL: "opus" },
    version_args: ["--version"],
    notes: "Custom build",
    set_default: true,
  });

  const roundTrip = draftOfInstall(
    {
      ...sampleInstalls[0],
      id: "manual-claude",
      origin: "manual",
      args: ["--flag"],
      env: { CLAUDE_CONFIG_DIR: "/tmp/c" },
      version_args: ["-V"],
      notes: "note",
    },
    sampleCategories,
  );
  assert.equal(roundTrip.categoryChoice, "claude-code");
  assert.equal(roundTrip.envText, "CLAUDE_CONFIG_DIR=/tmp/c");
  assert.equal(sourceDisplayLabel("homebrew"), "Homebrew");
});

test("readCachedSoftware and writeCachedSoftware round-trip per source and ignore corrupt entries", () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  } as Storage;

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { localStorage: storage };
  try {
    assert.equal(readCachedSoftware(), undefined);
    const snap: SoftwareState = {
      categories: sampleCategories,
      installs: sampleInstalls,
      scanned_at: 1_700_000_000,
    };
    writeCachedSoftware(undefined, snap);
    assert.deepEqual(readCachedSoftware(), snap);
    assert.equal(readCachedSoftware("studio"), undefined);

    store.set("adi.software.v1:studio", "{not valid json");
    assert.equal(readCachedSoftware("studio"), undefined);

    store.set("adi.software.v1:studio", JSON.stringify({ categories: "bad" }));
    assert.equal(readCachedSoftware("studio"), undefined);
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test("formatScannedAt renders human-readable relative ages", () => {
  const nowMs = 1_700_010_000 * 1000;
  assert.equal(formatScannedAt(0, nowMs), "");
  assert.equal(formatScannedAt(1_700_009_980, nowMs), "just now");
  assert.equal(formatScannedAt(1_700_009_700, nowMs), "5m ago");
  assert.equal(formatScannedAt(1_700_002_800, nowMs), "2h ago");
  assert.equal(formatScannedAt(1_700_010_000 - 3 * 86_400, nowMs), "3d ago");
});
