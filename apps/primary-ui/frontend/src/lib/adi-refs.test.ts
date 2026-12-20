import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  adiRefHref,
  adiRefRawId,
  buildAdiRefClipboardHtml,
  describeAdiRef,
  findAdiRefMatches,
  formatAdiRef,
  parseAdiHref,
  parseAdiRefFromHtml,
  parseAdiRefJson,
  parseAdiRefToken,
  sanitizeAdiRefLabel,
} from "./adi-refs";

describe("adi-refs token parsing and formatting", () => {
  it("parses and round-trips chat refs with adi: prefix, agent, runId, node, and label", () => {
    const ref = parseAdiRefToken("[[adi:chat:coder/1797479361420-0001@studio|Fix login flow]]");
    assert.deepEqual(ref, {
      kind: "chat",
      agent: "coder",
      runId: "1797479361420-0001",
      source: "studio",
      label: "Fix login flow",
    });
    assert.equal(formatAdiRef(ref!), "[[adi:chat:coder/1797479361420-0001@studio|Fix login flow]]");
    assert.equal(adiRefHref(ref!), "/chats/1797479361420-0001?node=studio");
    assert.equal(adiRefRawId(ref!), "1797479361420-0001");
  });

  it("supports conversation/thread aliases and chat refs without agent", () => {
    const ref = parseAdiRefToken("[[adi:conversation:run-42|Weekly sync]]");
    assert.deepEqual(ref, {
      kind: "chat",
      runId: "run-42",
      label: "Weekly sync",
    });
    assert.equal(formatAdiRef(ref!), "[[adi:chat:run-42|Weekly sync]]");
  });

  it("parses task refs and explicit block embeds", () => {
    const ref = parseAdiRefToken("![[adi:task:T-128|Refactor auth middleware]]");
    assert.deepEqual(ref, {
      kind: "task",
      id: "T-128",
      label: "Refactor auth middleware",
      embed: true,
    });
    assert.equal(formatAdiRef(ref!), "![[adi:task:T-128|Refactor auth middleware]]");
    assert.equal(adiRefHref(ref!), "/tasks/T-128");
  });

  it("parses scoped knowledge bases and notes with colons and slashes", () => {
    const noteRef = parseAdiRefToken(
      "[[adi:knowledge:project:adi-design/design/refund-policy|Refund policy]]",
    );
    assert.deepEqual(noteRef, {
      kind: "knowledge",
      base: "project:adi-design/design",
      noteId: "refund-policy",
      label: "Refund policy",
    });
    assert.equal(
      adiRefHref(noteRef!),
      "/knowledge?base=project%3Aadi-design%2Fdesign&note=refund-policy",
    );

    const baseOnlyRef = parseAdiRefToken("[[adi:kb:global/runbooks|Runbooks]]");
    assert.deepEqual(baseOnlyRef, {
      kind: "knowledge",
      base: "global/runbooks",
      label: "Runbooks",
    });
    assert.equal(adiRefHref(baseOnlyRef!), "/knowledge?base=global%2Frunbooks");
  });

  it("parses agent and file refs with optional line numbers", () => {
    const agentRef = parseAdiRefToken("[[adi:agent:architect|Lead Architect]]");
    assert.deepEqual(agentRef, {
      kind: "agent",
      name: "architect",
      label: "Lead Architect",
    });
    assert.equal(adiRefHref(agentRef!), "/chats?agent=architect");

    const fileRef = parseAdiRefToken("[[adi:file:agents/adi-agent.toml:42|adi-agent.toml]]");
    assert.deepEqual(fileRef, {
      kind: "file",
      path: "agents/adi-agent.toml",
      line: 42,
      label: "adi-agent.toml",
    });
    assert.equal(adiRefHref(fileRef!), "/files?path=agents%2Fadi-agent.toml#L42");
  });

  it("rejects non-adi wiki links, unknown kinds, and path traversal", () => {
    assert.equal(parseAdiRefToken("[[chat:run-1|No adi prefix]]"), null);
    assert.equal(parseAdiRefToken("[[task:T-1|No adi prefix]]"), null);
    assert.equal(parseAdiRefToken("[[adi:unknown:abc|Nope]]"), null);
    assert.equal(parseAdiRefToken("[[adi:file:../etc/passwd|Bad]]"), null);
  });

  it("sanitizes pipe and bracket characters and caps overly long labels", () => {
    assert.equal(sanitizeAdiRefLabel("Fix [auth] | v2\nnow"), "Fix auth · v2 now");
    const long =
      "db-2: pre-apply measurement for the commission set (1797590000000 / 1797600000000 / 1797610000000)";
    const capped = sanitizeAdiRefLabel(long);
    assert.ok(capped && capped.length <= 64 && capped.endsWith("…"));
  });

  it("finds multiple adi tokens in mixed prose while ignoring generic wiki links", () => {
    const matches = findAdiRefMatches(
      "Check [[adi:chat:coder/run-1|Auth debug]] and [[adi:task:T-9|Ship fix]], ignore [[foo:bar]] and [[task:T-2]].",
    );
    assert.equal(matches.length, 2);
    assert.equal(matches[0].ref.kind, "chat");
    assert.equal(matches[1].ref.kind, "task");
  });
});

describe("adi-refs URL parsing, display badges, and clipboard HTML codec", () => {
  it("parses internal routes and remote .n.adi URLs", () => {
    assert.deepEqual(parseAdiHref("/chats/run-9?node=studio", "Deploy"), {
      kind: "chat",
      runId: "run-9",
      source: "studio",
      label: "Deploy",
    });
    assert.deepEqual(parseAdiHref("https://app.adi/tasks/T-42"), {
      kind: "task",
      id: "T-42",
    });
    assert.deepEqual(
      parseAdiHref("https://app.hetzner.n.adi/knowledge?base=global/ops&note=deploy-steps"),
      {
        kind: "knowledge",
        base: "global/ops",
        noteId: "deploy-steps",
        source: "hetzner",
      },
    );
    assert.deepEqual(parseAdiHref("/files?path=agents/a.toml#L12"), {
      kind: "file",
      path: "agents/a.toml",
      line: 12,
    });
    assert.equal(parseAdiHref("https://example.com/tasks/T-42"), null);
  });

  it("round-trips structured refs through HTML clipboard with canonical plain token body", () => {
    const ref = {
      kind: "chat" as const,
      agent: "coder",
      runId: "1797-01",
      label: 'Investigate "quotes" & <tags>',
    };
    const html = buildAdiRefClipboardHtml(ref);
    assert.ok(html.includes(">[[adi:chat:coder/1797-01|Investigate"));
    const decoded = parseAdiRefFromHtml(html);
    assert.deepEqual(decoded, ref);
    assert.deepEqual(parseAdiRefJson(JSON.stringify(ref)), ref);
  });

  it("exposes visible entity identifiers on inline display descriptors", () => {
    const taskDisplay = describeAdiRef({
      kind: "task",
      id: "T-7",
      label: "Add custom blocks",
    });
    assert.equal(taskDisplay.kindLabel, "Task");
    assert.equal(taskDisplay.name, "Add custom blocks");
    assert.equal(taskDisplay.badgeId, "T-7");
    assert.equal(taskDisplay.href, "/tasks/T-7");

    const chatDisplay = describeAdiRef({
      kind: "chat",
      agent: "coder",
      runId: "1797479361420-0001",
      label: "Fix login",
    });
    assert.equal(chatDisplay.prefix, "coder · ");
    assert.equal(chatDisplay.name, "Fix login");
    assert.equal(chatDisplay.badgeId, "1797479361420-0001");

    const knowledgeDisplay = describeAdiRef({
      kind: "knowledge",
      base: "global/ops",
      noteId: "deploy-steps",
      label: "Deploy Steps",
    });
    assert.equal(knowledgeDisplay.prefix, "global/ops/");
    assert.equal(knowledgeDisplay.name, "Deploy Steps");
    assert.equal(knowledgeDisplay.badgeId, "deploy-steps");
  });
});
