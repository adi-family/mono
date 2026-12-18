import {
  KnowledgeSimilarityMapDocument,
  SimilarKnowledgeNotesDocument,
  SimilarKnowledgePairsDocument,
  type KnowledgeNoteFieldsFragment,
} from "../graphql/generated/graphql";
import { jsonStorageCodec, type LocalStorageCodec } from "@design-system/ui";
import { graphqlRequest, isRemoteGraphqlUnavailable } from "./graphql-client";
import {
  knowledgeRequest,
  normalizeNote,
  type KnowledgeHitDto,
  type KnowledgeNoteDto,
} from "./knowledge";
import { createLocalListStore } from "./local-model-store";
import { readSavedIn, writeSavedIn, type Saved, type SavedFamily } from "./saved-results";

export type SimilarityScope = "all" | "base";
export type SimilarityTab = "pairs" | "map";
export type SimilarityMapColorBy = "cluster" | "base";

export const DEFAULT_SIMILARITY_THRESHOLD = 0.55;
export const MIN_SIMILARITY_THRESHOLD = 0.3;
export const MAX_SIMILARITY_THRESHOLD = 0.95;
export const DUPLICATE_SCORE_THRESHOLD = 0.78;

export interface KnowledgeSimilarResponse {
  base: string;
  id: string;
  model?: string | null;
  bases: string[];
  hits: KnowledgeHitDto[];
}

export interface KnowledgeSimilarPairDto {
  a: KnowledgeNoteDto;
  b: KnowledgeNoteDto;
  score: number;
  chunk_a: number;
  chunk_b: number;
}

export interface KnowledgeSimilarPairsResponse {
  model?: string | null;
  bases: string[];
  min_score: number;
  scanned: number;
  total_embedded: number;
  pairs: KnowledgeSimilarPairDto[];
}

export interface KnowledgeSimilarityPointDto {
  note: KnowledgeNoteDto;
  x: number;
  y: number;
  cluster?: number | null;
}

export interface KnowledgeSimilarityEdgeDto {
  a_base: string;
  a_id: string;
  b_base: string;
  b_id: string;
  score: number;
}

export interface KnowledgeSimilarityMapResponse {
  model?: string | null;
  bases: string[];
  min_score: number;
  total_embedded: number;
  clusters: number;
  points: KnowledgeSimilarityPointDto[];
  edges: KnowledgeSimilarityEdgeDto[];
}

export function noteKey(base: string, id: string): string {
  return `${base}\0${id}`;
}

export function pairKey(pair: Pick<KnowledgeSimilarPairDto, "a" | "b">): string {
  return `${noteKey(pair.a.base, pair.a.id)}<->${noteKey(pair.b.base, pair.b.id)}`;
}

// MARK: Persisted user preferences

export const SIMILARITY_SCOPE_KEY = "adi.knowledge.similarity.scope.v1";
export const SIMILARITY_THRESHOLD_KEY = "adi.knowledge.similarity.threshold.v1";
export const SIMILARITY_TAB_KEY = "adi.knowledge.similarity.tab.v1";
export const SIMILARITY_COLOR_BY_KEY = "adi.knowledge.similarity.color-by.v1";

export function normalizeSimilarityScope(value: unknown): SimilarityScope {
  return value === "base" ? "base" : "all";
}

export function normalizeSimilarityThreshold(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_SIMILARITY_THRESHOLD;
  return (
    Math.round(Math.min(MAX_SIMILARITY_THRESHOLD, Math.max(MIN_SIMILARITY_THRESHOLD, num)) * 100) /
    100
  );
}

export function normalizeSimilarityTab(value: unknown): SimilarityTab {
  return value === "map" ? "map" : "pairs";
}

export function normalizeSimilarityColorBy(value: unknown): SimilarityMapColorBy {
  return value === "base" ? "base" : "cluster";
}

export const similarityScopeCodec: LocalStorageCodec<SimilarityScope> = {
  parse: (stored) => normalizeSimilarityScope(jsonStorageCodec.parse(stored)),
  serialize: (value) => JSON.stringify(normalizeSimilarityScope(value)),
};

export const similarityThresholdCodec: LocalStorageCodec<number> = {
  parse: (stored) => normalizeSimilarityThreshold(jsonStorageCodec.parse(stored)),
  serialize: (value) => JSON.stringify(normalizeSimilarityThreshold(value)),
};

export const similarityTabCodec: LocalStorageCodec<SimilarityTab> = {
  parse: (stored) => normalizeSimilarityTab(jsonStorageCodec.parse(stored)),
  serialize: (value) => JSON.stringify(normalizeSimilarityTab(value)),
};

export const similarityColorByCodec: LocalStorageCodec<SimilarityMapColorBy> = {
  parse: (stored) => normalizeSimilarityColorBy(jsonStorageCodec.parse(stored)),
  serialize: (value) => JSON.stringify(normalizeSimilarityColorBy(value)),
};

// MARK: Query keys & local stores

export const knowledgeSimilarNotesKey = (
  source: string | undefined,
  base: string,
  id: string,
  bases: readonly string[],
) => ["knowledge-similar-notes", source ?? "", base, id, bases.join(",")] as const;

export const knowledgeSimilarPairsKey = (
  source: string | undefined,
  bases: readonly string[],
  minScore: number,
) => ["knowledge-similar-pairs", source ?? "", bases.join(","), minScore.toFixed(2)] as const;

export const knowledgeSimilarityMapKey = (
  source: string | undefined,
  bases: readonly string[],
  minScore: number,
) => ["knowledge-similarity-map", source ?? "", bases.join(","), minScore.toFixed(2)] as const;

export const knowledgeAuthoringSimilarKey = (
  source: string | undefined,
  query: string,
  bases: readonly string[],
) => ["knowledge-authoring-similar", source ?? "", query, bases.join(",")] as const;

const savedSimilarNotesFamily: SavedFamily = {
  prefix: "adi.knowledge.similar-notes.v1:",
  keep: 24,
};
const savedSimilarPairsFamily: SavedFamily = {
  prefix: "adi.knowledge.similar-pairs.v1:",
  keep: 12,
};
const savedSimilarityMapFamily: SavedFamily = {
  prefix: "adi.knowledge.similarity-map.v1:",
  keep: 8,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSavedHit(raw: unknown): KnowledgeHitDto | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.base !== "string") return null;
  const note = normalizeNote(raw as Partial<KnowledgeNoteDto>, raw.base);
  const score = typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : 0;
  const chunk = typeof raw.chunk === "number" && Number.isFinite(raw.chunk) ? raw.chunk : 0;
  return { ...note, score, chunk };
}

function parseSavedPair(raw: unknown): KnowledgeSimilarPairDto | null {
  if (!isRecord(raw) || !isRecord(raw.a) || !isRecord(raw.b)) return null;
  const a = normalizeNote(raw.a as Partial<KnowledgeNoteDto>);
  const b = normalizeNote(raw.b as Partial<KnowledgeNoteDto>);
  if (!a.id || !b.id) return null;
  return {
    a,
    b,
    score: typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : 0,
    chunk_a: typeof raw.chunk_a === "number" && Number.isFinite(raw.chunk_a) ? raw.chunk_a : 0,
    chunk_b: typeof raw.chunk_b === "number" && Number.isFinite(raw.chunk_b) ? raw.chunk_b : 0,
  };
}

export const similarNotesListStore = createLocalListStore<KnowledgeHitDto>({
  family: savedSimilarNotesFamily,
  getKey: (hit) => noteKey(hit.base, hit.id),
  parse: (payload) =>
    Array.isArray(payload)
      ? payload.map(parseSavedHit).filter((h): h is KnowledgeHitDto => h !== null)
      : [],
});

export const similarPairsListStore = createLocalListStore<KnowledgeSimilarPairDto>({
  family: savedSimilarPairsFamily,
  getKey: pairKey,
  parse: (payload) =>
    Array.isArray(payload)
      ? payload.map(parseSavedPair).filter((p): p is KnowledgeSimilarPairDto => p !== null)
      : [],
});

export function readSavedSimilarityMap(
  viewId: string,
): Saved<KnowledgeSimilarityMapResponse> | undefined {
  return readSavedIn(savedSimilarityMapFamily, viewId, parseSimilarityMapResponse);
}

export function writeSavedSimilarityMap(viewId: string, map: KnowledgeSimilarityMapResponse): void {
  writeSavedIn(savedSimilarityMapFamily, viewId, map);
}

function parseSimilarityMapResponse(raw: unknown): KnowledgeSimilarityMapResponse {
  if (!isRecord(raw)) {
    throw new Error("invalid map payload");
  }
  const points: KnowledgeSimilarityPointDto[] = Array.isArray(raw.points)
    ? raw.points
        .map((p): KnowledgeSimilarityPointDto | null => {
          if (!isRecord(p) || !isRecord(p.note)) return null;
          const note = normalizeNote(p.note as Partial<KnowledgeNoteDto>);
          if (!note.id) return null;
          const x = typeof p.x === "number" && Number.isFinite(p.x) ? p.x : 0;
          const y = typeof p.y === "number" && Number.isFinite(p.y) ? p.y : 0;
          const cluster =
            typeof p.cluster === "number" && Number.isInteger(p.cluster) ? p.cluster : null;
          return { note, x, y, cluster };
        })
        .filter((p): p is KnowledgeSimilarityPointDto => p !== null)
    : [];
  const edges: KnowledgeSimilarityEdgeDto[] = Array.isArray(raw.edges)
    ? raw.edges
        .map((e): KnowledgeSimilarityEdgeDto | null => {
          if (
            !isRecord(e) ||
            typeof e.a_base !== "string" ||
            typeof e.a_id !== "string" ||
            typeof e.b_base !== "string" ||
            typeof e.b_id !== "string"
          ) {
            return null;
          }
          return {
            a_base: e.a_base,
            a_id: e.a_id,
            b_base: e.b_base,
            b_id: e.b_id,
            score: typeof e.score === "number" && Number.isFinite(e.score) ? e.score : 0,
          };
        })
        .filter((e): e is KnowledgeSimilarityEdgeDto => e !== null)
    : [];
  return {
    model: typeof raw.model === "string" ? raw.model : null,
    bases: Array.isArray(raw.bases)
      ? raw.bases.filter((b): b is string => typeof b === "string")
      : [],
    min_score:
      typeof raw.min_score === "number" && Number.isFinite(raw.min_score)
        ? raw.min_score
        : DEFAULT_SIMILARITY_THRESHOLD,
    total_embedded:
      typeof raw.total_embedded === "number" && Number.isFinite(raw.total_embedded)
        ? raw.total_embedded
        : points.length,
    clusters: typeof raw.clusters === "number" && Number.isFinite(raw.clusters) ? raw.clusters : 0,
    points,
    edges,
  };
}

// MARK: Fetchers (GraphQL primary with REST fallback)

function mapNoteFragment(note: KnowledgeNoteFieldsFragment): KnowledgeNoteDto {
  return {
    id: note.id,
    base: note.base,
    title: note.title,
    body: note.body,
    tags: note.tags,
    source: note.source,
    embedded: note.embedded,
    chunks: note.chunks,
    model: note.model,
    created_at: note.createdAt,
    updated_at: note.updatedAt,
  };
}

export const loadSimilarKnowledgeNotes =
  (
    source: string | undefined,
    params: { base: string; id: string; bases?: string[]; limit?: number; minScore?: number },
  ) =>
  async ({ signal }: { signal: AbortSignal }): Promise<KnowledgeSimilarResponse> => {
    const viewId = `${source ?? ""}|${params.base}|${params.id}|${(params.bases ?? []).join(",")}`;
    let result: KnowledgeSimilarResponse;
    try {
      const { similarKnowledgeNotes } = await graphqlRequest(
        source,
        SimilarKnowledgeNotesDocument,
        {
          input: {
            base: params.base,
            id: params.id,
            bases: params.bases ?? [],
            limit: params.limit ?? 8,
            minScore: params.minScore ?? 0.25,
          },
        },
        signal,
      );
      result = {
        base: similarKnowledgeNotes.base,
        id: similarKnowledgeNotes.id,
        model: similarKnowledgeNotes.model,
        bases: similarKnowledgeNotes.bases,
        hits: similarKnowledgeNotes.hits.map((h) => ({
          id: h.id,
          base: h.base,
          title: h.title,
          body: h.body,
          tags: h.tags,
          source: h.source,
          embedded: h.embedded,
          chunks: h.chunks,
          model: h.model,
          created_at: h.createdAt,
          updated_at: h.updatedAt,
          score: h.score,
          chunk: h.chunk,
        })),
      };
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(source, cause)) throw cause;
      const raw = await knowledgeRequest<Partial<KnowledgeSimilarResponse>>(
        source,
        "/knowledge/similar",
        {
          base: params.base,
          id: params.id,
          bases: params.bases ?? [],
          limit: params.limit ?? 8,
          min_score: params.minScore ?? 0.25,
        },
        signal,
      );
      result = {
        base: raw.base ?? params.base,
        id: raw.id ?? params.id,
        model: raw.model ?? null,
        bases: Array.isArray(raw.bases) ? raw.bases : [],
        hits: Array.isArray(raw.hits)
          ? raw.hits.map((h) => ({
              ...normalizeNote(h),
              score: typeof h.score === "number" ? h.score : 0,
              chunk: typeof h.chunk === "number" ? h.chunk : 0,
            }))
          : [],
      };
    }
    const reconciledHits = similarNotesListStore.replace(viewId, result.hits);
    return { ...result, hits: reconciledHits };
  };

export const loadSimilarKnowledgePairs =
  (
    source: string | undefined,
    params: { bases?: string[]; minScore?: number; limit?: number } = {},
  ) =>
  async ({ signal }: { signal: AbortSignal }): Promise<KnowledgeSimilarPairsResponse> => {
    const minScore = params.minScore ?? DEFAULT_SIMILARITY_THRESHOLD;
    const viewId = `${source ?? ""}|${(params.bases ?? []).join(",")}|${minScore.toFixed(2)}`;
    let result: KnowledgeSimilarPairsResponse;
    try {
      const { similarKnowledgePairs } = await graphqlRequest(
        source,
        SimilarKnowledgePairsDocument,
        {
          input: {
            bases: params.bases ?? [],
            minScore,
            limit: params.limit ?? 80,
          },
        },
        signal,
      );
      result = {
        model: similarKnowledgePairs.model,
        bases: similarKnowledgePairs.bases,
        min_score: similarKnowledgePairs.minScore,
        scanned: similarKnowledgePairs.scanned,
        total_embedded: similarKnowledgePairs.totalEmbedded,
        pairs: similarKnowledgePairs.pairs.map((p) => ({
          a: mapNoteFragment(p.a),
          b: mapNoteFragment(p.b),
          score: p.score,
          chunk_a: p.chunkA,
          chunk_b: p.chunkB,
        })),
      };
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(source, cause)) throw cause;
      const raw = await knowledgeRequest<Partial<KnowledgeSimilarPairsResponse>>(
        source,
        "/knowledge/similar/pairs",
        {
          bases: params.bases ?? [],
          min_score: minScore,
          limit: params.limit ?? 80,
        },
        signal,
      );
      result = {
        model: raw.model ?? null,
        bases: Array.isArray(raw.bases) ? raw.bases : [],
        min_score: typeof raw.min_score === "number" ? raw.min_score : minScore,
        scanned: typeof raw.scanned === "number" ? raw.scanned : 0,
        total_embedded: typeof raw.total_embedded === "number" ? raw.total_embedded : 0,
        pairs: Array.isArray(raw.pairs)
          ? raw.pairs
              .map((p) => parseSavedPair(p))
              .filter((p): p is KnowledgeSimilarPairDto => p !== null)
          : [],
      };
    }
    const reconciledPairs = similarPairsListStore.replace(viewId, result.pairs);
    return { ...result, pairs: reconciledPairs };
  };

export const loadKnowledgeSimilarityMap =
  (
    source: string | undefined,
    params: { bases?: string[]; minScore?: number; maxPoints?: number } = {},
  ) =>
  async ({ signal }: { signal: AbortSignal }): Promise<KnowledgeSimilarityMapResponse> => {
    const minScore = params.minScore ?? DEFAULT_SIMILARITY_THRESHOLD;
    const viewId = `${source ?? ""}|${(params.bases ?? []).join(",")}|${minScore.toFixed(2)}`;
    let result: KnowledgeSimilarityMapResponse;
    try {
      const { knowledgeSimilarityMap } = await graphqlRequest(
        source,
        KnowledgeSimilarityMapDocument,
        {
          input: {
            bases: params.bases ?? [],
            minScore,
            maxPoints: params.maxPoints ?? 300,
          },
        },
        signal,
      );
      result = {
        model: knowledgeSimilarityMap.model,
        bases: knowledgeSimilarityMap.bases,
        min_score: knowledgeSimilarityMap.minScore,
        total_embedded: knowledgeSimilarityMap.totalEmbedded,
        clusters: knowledgeSimilarityMap.clusters,
        points: knowledgeSimilarityMap.points.map((p) => ({
          note: mapNoteFragment(p.note),
          x: p.x,
          y: p.y,
          cluster: p.cluster ?? null,
        })),
        edges: knowledgeSimilarityMap.edges.map((e) => ({
          a_base: e.aBase,
          a_id: e.aId,
          b_base: e.bBase,
          b_id: e.bId,
          score: e.score,
        })),
      };
    } catch (cause) {
      if (!isRemoteGraphqlUnavailable(source, cause)) throw cause;
      const raw = await knowledgeRequest<unknown>(
        source,
        "/knowledge/similar/map",
        {
          bases: params.bases ?? [],
          min_score: minScore,
          max_points: params.maxPoints ?? 300,
        },
        signal,
      );
      result = parseSimilarityMapResponse(raw);
    }
    writeSavedSimilarityMap(viewId, result);
    return result;
  };

// MARK: Pure display & filtering helpers

export type SimilarityTier = "duplicate" | "high" | "moderate";

export function similarityPercent(score: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.round(Math.min(1, Math.max(0, score)) * 100);
}

export function similarityTier(score: number): SimilarityTier {
  if (score >= DUPLICATE_SCORE_THRESHOLD) return "duplicate";
  if (score >= 0.62) return "high";
  return "moderate";
}

export function similarityBadgeClass(score: number): string {
  const tier = similarityTier(score);
  if (tier === "duplicate") {
    return "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300";
  }
  if (tier === "high") {
    return "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300";
  }
  return "border-border bg-muted/70 text-muted-foreground";
}

/** Combine draft title, tags, and body into a compact semantic query for authoring similarity. */
export function buildAuthoringSimilarityQuery(title: string, body: string, tags: string): string {
  const cleanTitle = title.trim();
  const cleanTags = tags.trim();
  const cleanBody = body.trim().slice(0, 600);
  const parts = [cleanTitle, cleanTags ? `[${cleanTags}]` : "", cleanBody].filter(Boolean);
  return parts.join("\n").trim();
}

/** Remove the note currently being edited from authoring similarity suggestions. */
export function excludeSelfHit(
  hits: readonly KnowledgeHitDto[],
  selfBase?: string,
  selfId?: string,
  minScore = 0.35,
): KnowledgeHitDto[] {
  return hits.filter(
    (hit) =>
      hit.score >= minScore && !(selfBase && selfId && hit.base === selfBase && hit.id === selfId),
  );
}

/** Filter similar pairs locally by text across both notes' titles, bodies, tags, and bases. */
export function filterSimilarPairs(
  pairs: readonly KnowledgeSimilarPairDto[],
  query: string,
): KnowledgeSimilarPairDto[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...pairs];
  const terms = q.split(/\s+/).filter(Boolean);
  return pairs.filter((pair) => {
    const haystack = [
      pair.a.title,
      pair.a.body,
      pair.a.id,
      pair.a.base,
      ...(pair.a.tags ?? []),
      pair.b.title,
      pair.b.body,
      pair.b.id,
      pair.b.base,
      ...(pair.b.tags ?? []),
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((t) => haystack.includes(t));
  });
}

/** Distinct, legible palette for similarity clusters and knowledge bases on the 2D SVG map. */
export const SIMILARITY_PALETTE = [
  "#3b82f6", // blue
  "#10b981", // emerald
  "#f59e0b", // amber
  "#ec4899", // pink
  "#8b5cf6", // violet
  "#06b6d4", // cyan
  "#f97316", // orange
  "#84cc16", // lime
  "#ef4444", // red
  "#14b8a6", // teal
] as const;

export function clusterColor(cluster: number | null | undefined): string {
  if (cluster === null || cluster === undefined || cluster < 0) {
    return "var(--color-muted-foreground, #94a3b8)";
  }
  return SIMILARITY_PALETTE[cluster % SIMILARITY_PALETTE.length];
}

export function basePaletteColor(baseId: string, baseOrder: readonly string[]): string {
  const idx = baseOrder.indexOf(baseId);
  const slot = idx >= 0 ? idx : Math.abs(hashString(baseId));
  return SIMILARITY_PALETTE[slot % SIMILARITY_PALETTE.length];
}

function hashString(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0;
  }
  return hash;
}
