/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import type { KnowledgeHitDto, KnowledgeNoteDto } from "./knowledge";
import {
  buildAuthoringSimilarityQuery,
  clusterColor,
  DEFAULT_SIMILARITY_THRESHOLD,
  excludeSelfHit,
  filterSimilarPairs,
  normalizeSimilarityColorBy,
  normalizeSimilarityScope,
  normalizeSimilarityTab,
  normalizeSimilarityThreshold,
  pairKey,
  similarityPercent,
  similarityTier,
  type KnowledgeSimilarPairDto,
} from "./knowledge-similarity";

const makeNote = (overrides: Partial<KnowledgeNoteDto> = {}): KnowledgeNoteDto => ({
  id: "note-a",
  base: "global/ops",
  title: "Restarting the control panel",
  body: "Run launchctl kickstart to restart the panel.",
  tags: ["ops"],
  source: null,
  embedded: true,
  chunks: 1,
  model: "jina",
  created_at: 1700000000,
  updated_at: 1700000000,
  ...overrides,
});

const makeHit = (overrides: Partial<KnowledgeHitDto> = {}): KnowledgeHitDto => ({
  ...makeNote(),
  score: 0.72,
  chunk: 0,
  ...overrides,
});

test("similarity preference normalizers clamp and fall back safely", () => {
  assert.equal(normalizeSimilarityScope("base"), "base");
  assert.equal(normalizeSimilarityScope("all"), "all");
  assert.equal(normalizeSimilarityScope("invalid"), "all");

  assert.equal(normalizeSimilarityThreshold(0.72), 0.72);
  assert.equal(normalizeSimilarityThreshold(0.05), 0.3);
  assert.equal(normalizeSimilarityThreshold(1.5), 0.95);
  assert.equal(normalizeSimilarityThreshold("bad"), DEFAULT_SIMILARITY_THRESHOLD);

  assert.equal(normalizeSimilarityTab("map"), "map");
  assert.equal(normalizeSimilarityTab("other"), "pairs");

  assert.equal(normalizeSimilarityColorBy("base"), "base");
  assert.equal(normalizeSimilarityColorBy(null), "cluster");
});

test("similarityPercent and similarityTier classify scores cleanly", () => {
  assert.equal(similarityPercent(0.846), 85);
  assert.equal(similarityPercent(1.2), 100);
  assert.equal(similarityPercent(-0.1), 0);
  assert.equal(similarityPercent(Number.NaN), 0);

  assert.equal(similarityTier(0.85), "duplicate");
  assert.equal(similarityTier(0.68), "high");
  assert.equal(similarityTier(0.45), "moderate");
});

test("buildAuthoringSimilarityQuery joins title, tags, and truncated body", () => {
  assert.equal(
    buildAuthoringSimilarityQuery("  Deploy  ", "Run script", "ops, release"),
    "Deploy\n[ops, release]\nRun script",
  );
  assert.equal(buildAuthoringSimilarityQuery("   ", "   ", "   "), "");
  const longBody = "x".repeat(900);
  assert.equal(buildAuthoringSimilarityQuery("Title", longBody, "").length, "Title\n".length + 600);
});

test("excludeSelfHit drops current note and low-score hits", () => {
  const hits = [
    makeHit({ base: "global/ops", id: "self", score: 0.99 }),
    makeHit({ base: "global/ops", id: "close", score: 0.81 }),
    makeHit({ base: "global/notes", id: "self", score: 0.65 }),
    makeHit({ base: "global/ops", id: "weak", score: 0.2 }),
  ];
  const filtered = excludeSelfHit(hits, "global/ops", "self", 0.35);
  assert.deepEqual(
    filtered.map((h) => `${h.base}/${h.id}`),
    ["global/ops/close", "global/notes/self"],
  );
});

test("filterSimilarPairs matches multi-word search across both notes and pairKey is stable", () => {
  const pair1: KnowledgeSimilarPairDto = {
    a: makeNote({ id: "panel-1", title: "Restarting panel", tags: ["ops"] }),
    b: makeNote({ id: "panel-2", base: "project:adi/runbooks", title: "Panel recovery" }),
    score: 0.88,
    chunk_a: 0,
    chunk_b: 0,
  };
  const pair2: KnowledgeSimilarPairDto = {
    a: makeNote({ id: "bread-1", title: "Sourdough hydration", body: "Flour and water" }),
    b: makeNote({ id: "bread-2", title: "Starter feeding", body: "Feed flour daily" }),
    score: 0.74,
    chunk_a: 0,
    chunk_b: 0,
  };

  assert.equal(pairKey(pair1), "global/ops\0panel-1<->project:adi/runbooks\0panel-2");
  assert.equal(filterSimilarPairs([pair1, pair2], "").length, 2);
  assert.deepEqual(filterSimilarPairs([pair1, pair2], "panel runbooks").map(pairKey), [
    pairKey(pair1),
  ]);
  assert.deepEqual(filterSimilarPairs([pair1, pair2], "sourdough").map(pairKey), [pairKey(pair2)]);
  assert.equal(filterSimilarPairs([pair1, pair2], "missing").length, 0);
});

test("clusterColor assigns muted color for singletons and palette colors for clusters", () => {
  assert.ok(clusterColor(null).includes("muted-foreground"));
  assert.ok(clusterColor(0).startsWith("#"));
  assert.notEqual(clusterColor(0), clusterColor(1));
});
