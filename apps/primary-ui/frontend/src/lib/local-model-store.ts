import { useRef } from "react";
import { keepPreviousData, type QueryClient, type QueryKey } from "@tanstack/react-query";

import {
  browserStorage,
  readSavedIn,
  writeSavedIn,
  type Saved,
  type SavedFamily,
} from "./saved-results";

/**
 * Structural deep equality for plain data values (primitives, arrays, Dates, and plain objects).
 * Used as the default row comparator in `reconcileList`, `useStableList`, and `createLocalListStore`.
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!deepEqual(a[index], b[index])) return false;
    }
    return true;
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (let index = 0; index < keysA.length; index += 1) {
    const key = keysA[index];
    if (!Object.hasOwn(objB, key) || !deepEqual(objA[key], objB[key])) return false;
  }
  return true;
}

/**
 * Reconciles `next` against `prev` by key:
 * - Deleted items are dropped.
 * - Added or changed items take their new object.
 * - Unchanged items keep their exact `prev` object reference so `React.memo` rows skip re-rendering.
 * - If every item and its order are unchanged, `prev` itself is returned.
 */
export function reconcileList<T>(
  prev: readonly T[],
  next: readonly T[],
  getKey: (item: T) => string,
  isEqual: (a: T, b: T) => boolean = deepEqual,
): T[] {
  if (
    prev.length === next.length &&
    prev.every((item, index) => {
      const candidate = next[index];
      return getKey(item) === getKey(candidate) && isEqual(item, candidate);
    })
  ) {
    return prev as T[];
  }
  const prevByKey = new Map<string, T>();
  for (const item of prev) {
    prevByKey.set(getKey(item), item);
  }
  return next.map((item) => {
    const prior = prevByKey.get(getKey(item));
    return prior !== undefined && isEqual(prior, item) ? prior : item;
  });
}

/**
 * React hook that stabilizes a derived list across renders by preserving exact object references
 * for unchanged rows (and the exact array reference when nothing changed).
 */
export function useStableList<T>(
  items: readonly T[],
  getKey: (item: T) => string,
  isEqual: (a: T, b: T) => boolean = deepEqual,
): T[] {
  const prevRef = useRef<T[]>([]);
  const stabilized = reconcileList(prevRef.current, items, getKey, isEqual);
  prevRef.current = stabilized;
  return stabilized;
}

export interface LocalListStoreConfig<T> {
  /** Browser storage family (prefix + LRU retention cap). */
  family: SavedFamily;
  /** Stable unique identity for each row in the collection. */
  getKey: (item: T) => string;
  /** Structural equality check used to keep unchanged row references intact (defaults to `deepEqual`). */
  isEqual?: (a: T, b: T) => boolean;
  /** Parses a stored browser payload back into typed rows; drop malformed items. */
  parse: (payload: unknown, viewId: string) => T[];
  /** Optional compaction before writing to browser storage. */
  serialize?: (items: readonly T[], viewId: string) => unknown;
  /** Optional storage provider (defaults to `window.localStorage`; injectable in tests). */
  storage?: () => Storage | undefined;
}

export interface LocalListStore<T> {
  /** Synchronous read of the latest stored view (memory or localStorage) for instant first-paint. */
  read: (viewId: string) => Saved<T[]> | undefined;
  /**
   * Replaces a view's rows from any source (GraphQL, REST, WS push, or custom function).
   * Reconciles against the previous list so unchanged rows keep their reference, then persists.
   */
  replace: (viewId: string, nextItems: readonly T[]) => T[];
  /**
   * Updates a single row in `viewId` (e.g., from a separate REST call, live snapshot, or local edit),
   * preserving every other row's reference, and persists to storage.
   */
  patchItem: (viewId: string, key: string, updater: (current: T) => T | null) => T[] | undefined;
  /** Inserts or updates a single row in `viewId`, preserving unchanged references, and persists. */
  upsertItem: (viewId: string, item: T, position?: "start" | "end") => T[];
  /** Removes a single row by key from `viewId`, preserving remaining references, and persists. */
  removeItem: (viewId: string, key: string) => T[] | undefined;
  /** Applies a single-item update across every loaded view in this store and persists each changed view. */
  patchAllViews: (key: string, updater: (current: T) => T | null) => Map<string, T[]>;
}

/**
 * Transport-agnostic local model store for a collection view.
 * Separates storage + row reconciliation from how data is fetched (GraphQL, REST, WS, or local edits).
 */
export function createLocalListStore<T>(config: LocalListStoreConfig<T>): LocalListStore<T> {
  const {
    family,
    getKey,
    isEqual = deepEqual,
    parse,
    serialize,
    storage = browserStorage,
  } = config;
  const memory = new Map<string, Saved<T[]>>();

  function persist(viewId: string, items: T[], now = Date.now()): Saved<T[]> {
    const entry: Saved<T[]> = { data: items, savedAt: now };
    memory.set(viewId, entry);
    const payload = serialize ? serialize(items, viewId) : items;
    writeSavedIn(family, viewId, payload, storage(), now);
    return entry;
  }

  function read(viewId: string): Saved<T[]> | undefined {
    const cached = memory.get(viewId);
    if (cached) return cached;
    const restored = readSavedIn(family, viewId, (payload) => parse(payload, viewId), storage());
    if (restored) {
      memory.set(viewId, restored);
    }
    return restored;
  }

  function replace(viewId: string, nextItems: readonly T[]): T[] {
    const prev = read(viewId)?.data ?? [];
    const stabilized = reconcileList(prev, nextItems, getKey, isEqual);
    persist(viewId, stabilized);
    return stabilized;
  }

  function patchItem(
    viewId: string,
    key: string,
    updater: (current: T) => T | null,
  ): T[] | undefined {
    const existing = read(viewId);
    if (!existing) return undefined;
    let changed = false;
    const next: T[] = [];
    for (const item of existing.data) {
      if (getKey(item) !== key) {
        next.push(item);
        continue;
      }
      const updated = updater(item);
      if (updated === null) {
        changed = true;
        continue;
      }
      if (isEqual(item, updated)) {
        next.push(item);
      } else {
        changed = true;
        next.push(updated);
      }
    }
    if (!changed) return existing.data;
    persist(viewId, next);
    return next;
  }

  function upsertItem(viewId: string, item: T, position: "start" | "end" = "start"): T[] {
    const prev = read(viewId)?.data ?? [];
    const key = getKey(item);
    const index = prev.findIndex((entry) => getKey(entry) === key);
    if (index !== -1) {
      if (isEqual(prev[index], item)) return prev;
      const next = prev.slice();
      next[index] = item;
      persist(viewId, next);
      return next;
    }
    const next = position === "start" ? [item, ...prev] : [...prev, item];
    persist(viewId, next);
    return next;
  }

  function removeItem(viewId: string, key: string): T[] | undefined {
    return patchItem(viewId, key, () => null);
  }

  function patchAllViews(key: string, updater: (current: T) => T | null): Map<string, T[]> {
    const updatedViews = new Map<string, T[]>();
    for (const viewId of memory.keys()) {
      const before = memory.get(viewId)?.data;
      const after = patchItem(viewId, key, updater);
      if (after && after !== before) {
        updatedViews.set(viewId, after);
      }
    }
    return updatedViews;
  }

  return {
    read,
    replace,
    patchItem,
    upsertItem,
    removeItem,
    patchAllViews,
  };
}

export interface PersistedEndpointOptions<T, TQueryKey extends QueryKey = QueryKey> {
  queryKey: TQueryKey;
  viewId: string;
  store: LocalListStore<T>;
  /** Transport-agnostic fetcher: GraphQL, REST, or any async function returning `T[]`. */
  fetchFn: (context: { signal: AbortSignal }) => Promise<T[]>;
  enabled?: boolean;
  refetchInterval?: number | false;
  retry?: boolean | number;
}

/**
 * Builds TanStack Query options backed by a `LocalListStore`:
 * - Hydrates synchronously from `store.read(viewId)` for instant first-paint on page load.
 * - Uses `keepPreviousData` so filter/view switches never blink empty.
 * - Reconciles and persists every fetched result via `store.replace`.
 */
export function persistedEndpointOptions<T, TQueryKey extends QueryKey = QueryKey>({
  queryKey,
  viewId,
  store,
  fetchFn,
  enabled = true,
  refetchInterval,
  retry = false,
}: PersistedEndpointOptions<T, TQueryKey>) {
  return {
    queryKey,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const rows = await fetchFn({ signal });
      return store.replace(viewId, rows);
    },
    enabled,
    refetchInterval,
    retry,
    placeholderData: keepPreviousData,
    initialData: () => store.read(viewId)?.data,
    initialDataUpdatedAt: () => store.read(viewId)?.savedAt,
  };
}

/**
 * Writes a single-item update (from a secondary REST endpoint, live snapshot, or local mutation)
 * into both the `LocalListStore` (persisted) and the TanStack Query cache without disturbing
 * untouched row references.
 */
export function patchPersistedEndpointItem<T>(
  client: QueryClient,
  queryKey: QueryKey,
  viewId: string,
  store: LocalListStore<T>,
  key: string,
  updater: (current: T) => T | null,
): T[] | undefined {
  const next = store.patchItem(viewId, key, updater);
  if (next) {
    client.setQueryData<T[]>(queryKey, next);
  }
  return next;
}
