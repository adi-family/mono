import { settingsRequest } from "./settings-api";

/*
 * Embedding backends: the registry of ways ADI turns text into vectors, and which consumer
 * (`indexer`, `knowledge`, `facts`) resolves through each.
 *
 * Types mirror the native API wire shapes (`/api/embeddings/backends*`, `/api/embeddings/settings`).
 * Every read and write is scoped to one machine (`source` is a paired node's petname, or
 * `undefined` for this machine).
 */

export type EmbeddingRuntime = "candle" | "ollama" | "openai" | "hash";

export type EmbeddingBackend = {
  id: string;
  label?: string;
  runtime: string;
  model: string;
  dimensions: number;
  base_url?: string;
  api_key_env?: string;
  doc_prefix?: string;
  query_prefix?: string;
  fallbacks?: string[];
  created_at: number;
  updated_at: number;
  available: boolean;
  used_by?: string[];
};

export type ConsumerIndexStatus = {
  indexed_models: string[];
  total: number;
  up_to_date: number;
  stale: number;
  last_indexed?: string | null;
  reembedding: boolean;
};

export type ConsumerAssignment = {
  consumer: string;
  backend: string;
  resolvable: boolean;
  index_status?: ConsumerIndexStatus | null;
};

export type EmbeddingBackendsState = {
  backends: EmbeddingBackend[];
  assignments: ConsumerAssignment[];
};

export type SaveEmbeddingBackend = {
  id: string;
  label: string;
  runtime: string;
  model: string;
  dimensions: number;
  base_url: string;
  api_key_env: string;
  doc_prefix: string;
  query_prefix: string;
  fallbacks: string[];
};

export type EmbeddingTestResult = {
  verdict: "ok" | "failed" | string;
  message: string;
  elapsed_ms: number;
  dimensions?: number;
};

export type ReembedConsumerResult = {
  consumer: string;
  model: string;
  targets: number;
  embedded: number;
  skipped: number;
  failed: number;
  message: string;
};

export type EmbeddingRuntimeMeta = {
  id: EmbeddingRuntime;
  label: string;
  shortLabel: string;
  description: string;
  suggestedId: string;
  suggestedLabel: string;
  fixedModel?: { model: string; dimensions: number };
  defaultBaseUrl?: string;
  baseUrlLabel?: string;
  baseUrlHint?: string;
  modelPlaceholder?: string;
  dimensionsPlaceholder?: string;
  defaultApiKeyEnv?: string;
};

export const EMBEDDING_RUNTIMES: readonly EmbeddingRuntimeMeta[] = [
  {
    id: "candle",
    label: "Candle (in-process)",
    shortLabel: "candle",
    description: "Built-in jina-embeddings-v2-base-code (768d) — runs locally, no server needed.",
    suggestedId: "candle",
    suggestedLabel: "Local Candle",
    fixedModel: { model: "jinaai/jina-embeddings-v2-base-code", dimensions: 768 },
  },
  {
    id: "ollama",
    label: "Ollama",
    shortLabel: "ollama",
    description: "Local Ollama server (/api/embed) — e.g. nomic-embed-text or mxbai-embed-large.",
    suggestedId: "ollama",
    suggestedLabel: "Local Ollama",
    defaultBaseUrl: "http://127.0.0.1:11434",
    baseUrlLabel: "Host",
    baseUrlHint: "The local Ollama server address.",
    modelPlaceholder: "nomic-embed-text",
    dimensionsPlaceholder: "768",
  },
  {
    id: "openai",
    label: "OpenAI-compatible",
    shortLabel: "openai",
    description: "Any OpenAI-compatible /v1/embeddings endpoint authenticated with an API key.",
    suggestedId: "openai",
    suggestedLabel: "OpenAI Embeddings",
    defaultBaseUrl: "https://api.openai.com/v1",
    baseUrlLabel: "Base URL",
    baseUrlHint: "The OpenAI-compatible endpoint base URL.",
    modelPlaceholder: "text-embedding-3-small",
    dimensionsPlaceholder: "1536",
    defaultApiKeyEnv: "OPENAI_API_KEY",
  },
  {
    id: "hash",
    label: "Hash (offline)",
    shortLabel: "hash",
    description: "Deterministic word-overlap vectors (256d) — no model download, no network.",
    suggestedId: "hash",
    suggestedLabel: "Hash fallback",
    fixedModel: { model: "hash-bow-256", dimensions: 256 },
  },
];

export type EmbeddingConsumerMeta = {
  id: string;
  label: string;
  description: string;
};

/** Fixed order matching the backend API (`indexer`, `knowledge`, `facts`). */
export const EMBEDDING_CONSUMERS: readonly EmbeddingConsumerMeta[] = [
  {
    id: "indexer",
    label: "Code indexer",
    description: "Symbols and semantic code search.",
  },
  {
    id: "knowledge",
    label: "Knowledge bases",
    description: "Notes searched by meaning.",
  },
  {
    id: "facts",
    label: "Facts",
    description: "Sentences and candidate pairs.",
  },
];

/** A backend id is its file stem in `embeddings/backends/<id>.toml`: ASCII safe path segment. */
export const embeddingBackendNamePattern = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

// ---- Queries & URLs ------------------------------------------------------------------------

export const embeddingBackendsKey = (source?: string) =>
  ["settings-embedding-backends", source ?? ""] as const;

export const loadEmbeddingBackends =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<EmbeddingBackendsState>(source, "/embeddings/backends", undefined, signal);

export function embeddingBackendHref(id?: string): string {
  if (!id) return "/settings/embedding-backends";
  return `/settings/embedding-backends?${new URLSearchParams({ backend: id })}`;
}

export function newEmbeddingBackendHref(options?: { clone?: string }): string {
  const params = new URLSearchParams({ new: "1" });
  if (options?.clone) params.set("clone", options.clone);
  return `/settings/embedding-backends?${params}`;
}

// ---- Runtime & display helpers -------------------------------------------------------------

export function runtimeMeta(runtime: string): EmbeddingRuntimeMeta | undefined {
  return EMBEDDING_RUNTIMES.find((item) => item.id === runtime);
}

export function isFixedModelRuntime(runtime: string): boolean {
  return !!runtimeMeta(runtime)?.fixedModel;
}

export function displayName(backend: Pick<EmbeddingBackend, "id" | "label">): string {
  return backend.label?.trim() || backend.id;
}

/** Unavailable backends sort to the top so operators notice them first; then alphabetical. */
export function sortEmbeddingBackends(backends: readonly EmbeddingBackend[]): EmbeddingBackend[] {
  return [...backends].sort((a, b) => {
    if (a.available !== b.available) return a.available ? 1 : -1;
    return displayName(a).localeCompare(displayName(b));
  });
}

export function filterEmbeddingBackends(
  backends: readonly EmbeddingBackend[],
  search: string,
): EmbeddingBackend[] {
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...backends];
  return backends.filter((item) => {
    const haystack = [
      item.id,
      item.label ?? "",
      item.runtime,
      item.model,
      item.base_url ?? "",
      ...(item.used_by ?? []),
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/**
 * Other backends that can act as a fallback for the current backend. The registry only accepts
 * fallbacks declaring the exact same model and vector width.
 */
export function compatibleFallbacks(
  backends: readonly EmbeddingBackend[],
  currentId: string,
  model: string,
  dimensions: number,
): EmbeddingBackend[] {
  const trimmedModel = model.trim();
  return backends.filter((item) => {
    if (item.id === currentId.trim()) return false;
    if (!trimmedModel || dimensions <= 0) return true;
    return item.model === trimmedModel && item.dimensions === dimensions;
  });
}

/** Build the full consumer -> backend map with one consumer updated. */
export function buildAssignmentsMap(
  current: readonly ConsumerAssignment[],
  consumer: string,
  backend: string,
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const row of current) {
    if (row.backend.trim()) {
      map[row.consumer] = row.backend.trim();
    }
  }
  const next = backend.trim();
  if (next) {
    map[consumer] = next;
  } else {
    delete map[consumer];
  }
  return map;
}

// ---- Draft & validation --------------------------------------------------------------------

export type EmbeddingBackendDraft = {
  id: string;
  label: string;
  runtime: string;
  model: string;
  dimensions: string;
  base_url: string;
  api_key_env: string;
  doc_prefix: string;
  query_prefix: string;
  fallbacks: string[];
};

export const emptyDraft: EmbeddingBackendDraft = {
  id: "",
  label: "",
  runtime: "",
  model: "",
  dimensions: "",
  base_url: "",
  api_key_env: "",
  doc_prefix: "",
  query_prefix: "",
  fallbacks: [],
};

export function draftOf(backend: EmbeddingBackend): EmbeddingBackendDraft {
  return {
    id: backend.id,
    label: backend.label ?? "",
    runtime: backend.runtime,
    model: backend.model,
    dimensions: backend.dimensions > 0 ? String(backend.dimensions) : "",
    base_url: backend.base_url ?? "",
    api_key_env: backend.api_key_env ?? "",
    doc_prefix: backend.doc_prefix ?? "",
    query_prefix: backend.query_prefix ?? "",
    fallbacks: [...(backend.fallbacks ?? [])],
  };
}

export function uniqueId(base: string, existingIds: readonly string[]): string {
  const taken = new Set(existingIds);
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

export function cloneDraft(
  backend: EmbeddingBackend,
  existingIds: readonly string[],
): EmbeddingBackendDraft {
  const base = draftOf(backend);
  return {
    ...base,
    id: uniqueId(`${backend.id}-copy`, existingIds),
    label: backend.label?.trim() ? `${backend.label.trim()} (copy)` : "",
  };
}

export function draftForRuntime(
  runtime: EmbeddingRuntime,
  existingIds: readonly string[],
  current?: Partial<EmbeddingBackendDraft>,
): EmbeddingBackendDraft {
  const meta = runtimeMeta(runtime);
  const fixed = meta?.fixedModel;
  return {
    id: current?.id?.trim() ? current.id : uniqueId(meta?.suggestedId ?? runtime, existingIds),
    label: current?.label?.trim() ? current.label : (meta?.suggestedLabel ?? ""),
    runtime,
    model: fixed ? fixed.model : (meta?.modelPlaceholder ?? ""),
    dimensions: fixed ? String(fixed.dimensions) : (meta?.dimensionsPlaceholder ?? ""),
    base_url: meta?.defaultBaseUrl ?? "",
    api_key_env: meta?.defaultApiKeyEnv ?? "",
    doc_prefix: "",
    query_prefix: "",
    fallbacks: [],
  };
}

export function effectiveModelAndDimensions(draft: EmbeddingBackendDraft): {
  model: string;
  dimensions: number;
} {
  const fixed = runtimeMeta(draft.runtime)?.fixedModel;
  if (fixed) return fixed;
  const parsed = Number.parseInt(draft.dimensions.trim(), 10);
  return {
    model: draft.model.trim(),
    dimensions: Number.isFinite(parsed) && parsed > 0 ? parsed : 0,
  };
}

export function draftProblem(
  draft: EmbeddingBackendDraft,
  existingIds: readonly string[],
  editingId?: string,
  options?: { allowBlankId?: boolean },
): string | null {
  const id = draft.id.trim();
  if (!id) {
    if (!options?.allowBlankId) return "Give the backend a name.";
  } else {
    if (!embeddingBackendNamePattern.test(id)) {
      return "Use letters, numbers, dots, hyphens, or underscores for the name.";
    }
    if (!editingId && existingIds.includes(id)) {
      return `A backend named “${id}” already exists.`;
    }
  }

  const runtime = draft.runtime.trim();
  if (!runtime || !runtimeMeta(runtime)) {
    return "Pick a runtime.";
  }

  if (!isFixedModelRuntime(runtime)) {
    if (!draft.model.trim()) return "Enter the model name.";
    const dims = Number.parseInt(draft.dimensions.trim(), 10);
    if (!Number.isFinite(dims) || dims <= 0) {
      return "Enter a positive vector dimension count.";
    }
  }

  return null;
}

export function saveBody(draft: EmbeddingBackendDraft): SaveEmbeddingBackend {
  const runtime = draft.runtime.trim();
  const fixed = isFixedModelRuntime(runtime);
  const dims = Number.parseInt(draft.dimensions.trim(), 10);
  return {
    id: draft.id.trim(),
    label: draft.label.trim(),
    runtime,
    model: fixed ? "" : draft.model.trim(),
    dimensions: fixed ? 0 : Number.isFinite(dims) && dims > 0 ? dims : 0,
    base_url: fixed ? "" : draft.base_url.trim(),
    api_key_env: runtime === "openai" ? draft.api_key_env.trim() : "",
    doc_prefix: draft.doc_prefix,
    query_prefix: draft.query_prefix,
    fallbacks: draft.fallbacks.map((item) => item.trim()).filter(Boolean),
  };
}
