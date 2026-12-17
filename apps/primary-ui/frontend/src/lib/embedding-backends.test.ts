/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildAssignmentsMap,
  cloneDraft,
  compatibleFallbacks,
  displayName,
  draftForRuntime,
  draftOf,
  draftProblem,
  embeddingBackendHref,
  embeddingBackendsKey,
  filterEmbeddingBackends,
  isFixedModelRuntime,
  newEmbeddingBackendHref,
  saveBody,
  sortEmbeddingBackends,
  type EmbeddingBackend,
} from "./embedding-backends";

const sample = (overrides: Partial<EmbeddingBackend> = {}): EmbeddingBackend => ({
  id: "ollama",
  label: "Local Ollama",
  runtime: "ollama",
  model: "nomic-embed-text",
  dimensions: 768,
  base_url: "http://127.0.0.1:11434",
  api_key_env: "",
  doc_prefix: "",
  query_prefix: "",
  fallbacks: [],
  created_at: 1,
  updated_at: 2,
  available: true,
  used_by: [],
  ...overrides,
});

test("query keys and hrefs encode source and backend id", () => {
  assert.deepEqual(embeddingBackendsKey(), ["settings-embedding-backends", ""]);
  assert.deepEqual(embeddingBackendsKey("studio"), ["settings-embedding-backends", "studio"]);
  assert.equal(embeddingBackendHref(), "/settings/embedding-backends");
  assert.equal(embeddingBackendHref("ollama"), "/settings/embedding-backends?backend=ollama");
  assert.equal(newEmbeddingBackendHref(), "/settings/embedding-backends?new=1");
  assert.equal(
    newEmbeddingBackendHref({ clone: "ollama" }),
    "/settings/embedding-backends?new=1&clone=ollama",
  );
});

test("displayName falls back to id when label is blank", () => {
  assert.equal(displayName({ id: "hash", label: "" }), "hash");
  assert.equal(displayName({ id: "hash", label: "  Offline hash  " }), "Offline hash");
});

test("sortEmbeddingBackends puts unavailable backends first", () => {
  const sorted = sortEmbeddingBackends([
    sample({ id: "zeta", label: "Zeta", available: true }),
    sample({ id: "candle", label: "Candle", runtime: "candle", available: false }),
    sample({ id: "alpha", label: "Alpha", available: true }),
  ]);
  assert.deepEqual(
    sorted.map((b) => b.id),
    ["candle", "alpha", "zeta"],
  );
});

test("filterEmbeddingBackends matches id, label, runtime, model, and consumers", () => {
  const list = [
    sample({ id: "ollama", model: "nomic-embed-text", used_by: ["facts"] }),
    sample({ id: "openai", label: "OpenAI", runtime: "openai", model: "text-embedding-3-small" }),
  ];
  assert.deepEqual(
    filterEmbeddingBackends(list, "facts").map((b) => b.id),
    ["ollama"],
  );
  assert.deepEqual(
    filterEmbeddingBackends(list, "openai small").map((b) => b.id),
    ["openai"],
  );
  assert.equal(filterEmbeddingBackends(list, "missing").length, 0);
});

test("compatibleFallbacks keeps only other backends with matching model and width", () => {
  const list = [
    sample({ id: "ollama-local", model: "nomic-embed-text", dimensions: 768 }),
    sample({ id: "ollama-remote", model: "nomic-embed-text", dimensions: 768 }),
    sample({ id: "openai", runtime: "openai", model: "text-embedding-3-small", dimensions: 1536 }),
  ];
  assert.deepEqual(
    compatibleFallbacks(list, "ollama-local", "nomic-embed-text", 768).map((b) => b.id),
    ["ollama-remote"],
  );
});

test("buildAssignmentsMap updates one consumer and omits cleared ones", () => {
  const current = [
    { consumer: "indexer", backend: "candle", resolvable: true },
    { consumer: "knowledge", backend: "candle", resolvable: true },
    { consumer: "facts", backend: "", resolvable: false },
  ];
  assert.deepEqual(buildAssignmentsMap(current, "facts", "ollama"), {
    indexer: "candle",
    knowledge: "candle",
    facts: "ollama",
  });
  assert.deepEqual(buildAssignmentsMap(current, "indexer", ""), {
    knowledge: "candle",
  });
});

test("fixed model runtimes validate without model/dimensions and serialize cleanly", () => {
  assert.equal(isFixedModelRuntime("candle"), true);
  assert.equal(isFixedModelRuntime("hash"), true);
  assert.equal(isFixedModelRuntime("ollama"), false);
  assert.equal(isFixedModelRuntime("openai"), false);

  const draft = draftForRuntime("candle", []);
  assert.equal(draft.id, "candle");
  assert.equal(draftProblem(draft, []), null);
  const body = saveBody(draft);
  assert.equal(body.runtime, "candle");
  assert.equal(body.model, "");
  assert.equal(body.dimensions, 0);
  assert.equal(body.base_url, "");
  assert.equal(body.api_key_env, "");
});

test("non-fixed runtimes require model and positive dimensions", () => {
  const draft = draftForRuntime("openai", ["openai"]);
  assert.equal(draft.id, "openai-2");
  assert.equal(draftProblem(draft, ["openai"]), null);
  assert.equal(draftProblem({ ...draft, model: "" }, ["openai"]), "Enter the model name.");
  assert.equal(
    draftProblem({ ...draft, dimensions: "0" }, ["openai"]),
    "Enter a positive vector dimension count.",
  );
  assert.equal(
    draftProblem({ ...draft, id: "openai" }, ["openai"]),
    "A backend named “openai” already exists.",
  );
  // Allow blank id when testing an unsaved draft
  assert.equal(
    draftProblem({ ...draft, id: "" }, ["openai"], undefined, { allowBlankId: true }),
    null,
  );
});

test("cloneDraft picks a unique id and preserves prefixes", () => {
  const cloned = cloneDraft(
    sample({ id: "ollama", doc_prefix: "search_document: ", query_prefix: "search_query: " }),
    ["ollama", "ollama-copy"],
  );
  assert.equal(cloned.id, "ollama-copy-2");
  assert.equal(cloned.doc_prefix, "search_document: ");
  assert.equal(cloned.query_prefix, "search_query: ");
  assert.equal(saveBody(draftOf(sample({ doc_prefix: "doc: " }))).doc_prefix, "doc: ");
});
