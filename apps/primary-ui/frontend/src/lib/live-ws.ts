import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query";

import type { TypedDocumentString } from "../graphql/generated/graphql";
import { IS_PRIMARY_APP } from "./app-api";
import {
  GRAPHQL_MIN_VERSION,
  graphqlEndpoint,
  isCachedRemoteGraphqlUnavailable,
  isRemoteGraphqlUnavailableFrame,
  markRemoteGraphqlUnavailable,
} from "./graphql-client";
import { isCachedNodeAtLeast, nodeSupportsMinVersion } from "./node-version";

export interface LiveWatch {
  method: string;
  path: string;
  body?: string;
}

export interface LiveFrame {
  key: string;
  status: number;
  data: unknown;
}

export type LiveListener = (frame: LiveFrame) => void;

export function liveWatchKey(watch: LiveWatch): string {
  return `${watch.method} ${watch.path}\n${watch.body ?? ""}`;
}

export function liveWsUrl(): string | null {
  if (typeof window === "undefined" || !window.location?.host) return null;
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/api/ws`;
}

interface WatchEntry {
  watch: LiveWatch;
  listeners: Set<LiveListener>;
}

export type WebSocketFactory = (url: string) => WebSocket;

/**
 * Shared client for `GET /api/ws` — keeps one auto-reconnecting WebSocket per tab,
 * multiplexes active read subscriptions, and delivers changed snapshots directly to listeners.
 */
export class LiveSocketHub {
  private readonly urlFn: () => string | null;
  private readonly createSocket: WebSocketFactory;
  private entries = new Map<string, WatchEntry>();
  private stateListeners = new Set<() => void>();
  private socket: WebSocket | null = null;
  private connected = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private flushScheduled = false;

  constructor(
    urlFn: () => string | null = liveWsUrl,
    createSocket: WebSocketFactory = (url) => new WebSocket(url),
  ) {
    this.urlFn = urlFn;
    this.createSocket = createSocket;
  }

  isConnected = (): boolean => this.connected;

  subscribeConnection = (listener: () => void): (() => void) => {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  };

  subscribe(watch: LiveWatch, listener: LiveListener): () => void {
    const key = liveWatchKey(watch);
    let entry = this.entries.get(key);
    let addedTopic = false;
    if (!entry) {
      entry = { watch, listeners: new Set() };
      this.entries.set(key, entry);
      addedTopic = true;
    }
    entry.listeners.add(listener);

    if (this.entries.size > 0) {
      this.ensureOpen();
    }
    if (addedTopic) {
      this.scheduleSync();
    }

    return () => {
      const current = this.entries.get(key);
      if (!current) return;
      current.listeners.delete(listener);
      if (current.listeners.size === 0) {
        this.entries.delete(key);
        this.scheduleSync();
      }
      if (this.entries.size === 0) {
        this.closeIdle();
      }
    };
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return;
    this.connected = next;
    for (const listener of this.stateListeners) {
      listener();
    }
  }

  private ensureOpen(): void {
    if (this.socket && (this.socket.readyState === 0 || this.socket.readyState === 1)) {
      return;
    }
    if (this.reconnectTimer !== null) return;
    const url = this.urlFn();
    if (!url || typeof WebSocket === "undefined") return;

    let ws: WebSocket;
    try {
      ws = this.createSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws) return;
      this.reconnectAttempt = 0;
      this.setConnected(true);
      this.sendSubscriptions();
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws) return;
      if (typeof event.data !== "string") return;
      let frame: LiveFrame;
      try {
        frame = JSON.parse(event.data) as LiveFrame;
      } catch {
        return;
      }
      if (!frame || typeof frame.key !== "string") return;
      const entry = this.entries.get(frame.key);
      if (!entry) return;
      for (const listener of Array.from(entry.listeners)) {
        listener(frame);
      }
    };

    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.setConnected(false);
      if (this.entries.size > 0) {
        this.scheduleReconnect();
      }
    };

    ws.onerror = () => {
      if (this.socket !== ws) return;
      try {
        ws.close();
      } catch {
        // Ignore close errors during error teardown.
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.entries.size === 0) return;
    const delay = Math.min(5000, 500 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.entries.size > 0) {
        this.ensureOpen();
      }
    }, delay);
  }

  private scheduleSync(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      this.sendSubscriptions();
    });
  }

  private sendSubscriptions(): void {
    if (!this.socket || this.socket.readyState !== 1) return;
    const sub = Array.from(this.entries.values()).map(({ watch }) => ({
      method: watch.method,
      path: watch.path,
      ...(watch.body ? { body: watch.body } : {}),
    }));
    try {
      this.socket.send(JSON.stringify({ sub }));
    } catch {
      // Socket will close and reconnect automatically.
    }
  }

  private closeIdle(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.socket;
    this.socket = null;
    this.setConnected(false);
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore teardown errors.
      }
    }
  }
}

export const liveHub = new LiveSocketHub();

/** Whether the shared `/api/ws` live push socket is currently connected. */
export function useLiveConnected(): boolean {
  return useSyncExternalStore(liveHub.subscribeConnection, liveHub.isConnected, () => false);
}

/** The queries whose last live answer was a failure. */
const failedLive = new WeakSet<Query>();

function storeLiveAnswer(cache: QueryClient, queryKey: QueryKey, data: unknown): void {
  const query = cache.getQueryCache().find({ queryKey });
  // The read that a failure started can take longer to fail than the machine takes to come back.
  // Its error would then stay on the page, because the hub pushes nothing until the answer changes.
  if (query && failedLive.delete(query)) void query.cancel({ revert: true });
  cache.setQueryData(queryKey, data);
}

/**
 * Reads a query over HTTP once, because its live answer failed. The hub sends the same failure only
 * once, so dropped here it would leave old data looking current for as long as the machine is down.
 * The read puts the error where the page looks for one, as a failed poll does, and keeps the data
 * that is loaded.
 *
 * Once is enough: the hub goes on asking every few seconds and pushes the first good answer, which
 * clears the error. A page that polled meanwhile would mostly wait for requests that take up to
 * 30 s to fail.
 */
function readAfterFailedLive(cache: QueryClient, queryKey: QueryKey): void {
  const query = cache.getQueryCache().find({ queryKey });
  if (!query) return;
  failedLive.add(query);
  // A page with nothing loaded shows the failure already. Another read would take it down and show
  // the page as loading until that read failed too.
  if (query.state.status === "error" && query.state.data === undefined) return;
  void cache.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
}

/**
 * How often `useLiveGraphql` looks again at a node it found to have no GraphQL. A look only reads
 * the caches until `NODE_VERSION_TTL_MS` is over; the first one after that asks the node.
 *
 * It must not divide that TTL. `/api/ws` keeps the last answer of a dropped watch for the same ten
 * minutes (`LINGER` in `crates/adi-app/src/live.rs`) and replays it to the next subscriber, so a
 * look at the moment the mark lapses reads the old refusal back and marks the node again.
 */
const REMOTE_RECHECK_MS = 45_000;

/**
 * Subscribe a TanStack Query cache entry to live server-pushed updates over `/api/ws`
 * for a read-only GraphQL document. Returns `true` while the hub on the server owns the refresh, so
 * callers can disable HTTP `refetchInterval` polling and fall back automatically if disconnected.
 * It does not mean that the last answer was good: a failure is the query's `error`, as in a poll.
 */
export function useLiveGraphql<TResult, TVariables, TData>(options: {
  enabled?: boolean;
  source?: string;
  document: TypedDocumentString<TResult, TVariables>;
  /** Optional older-schema document to switch to when a remote node rejects an unknown field. */
  fallbackDocument?: TypedDocumentString<TResult, TVariables>;
  variables?: TVariables;
  queryKey: QueryKey;
  transform: (data: TResult) => TData;
}): boolean {
  const {
    enabled = true,
    source,
    document,
    fallbackDocument,
    variables,
    queryKey,
    transform,
  } = options;
  const cache = useQueryClient();
  const connected = useLiveConnected();
  const [useFallback, setUseFallback] = useState(false);
  const [remoteState, setRemoteState] = useState<"supported" | "unsupported" | "checking">(() => {
    if (source === undefined) return "supported";
    if (isCachedRemoteGraphqlUnavailable(source)) return "unsupported";
    const cached = isCachedNodeAtLeast(source, GRAPHQL_MIN_VERSION);
    if (cached === true) return "supported";
    if (cached === false) return "unsupported";
    return "checking";
  });
  const [recheck, setRecheck] = useState(0);

  const transformRef = useRef(transform);
  transformRef.current = transform;
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;

  useEffect(() => {
    if (source === undefined) {
      setRemoteState("supported");
      return;
    }
    if (isCachedRemoteGraphqlUnavailable(source)) {
      setRemoteState("unsupported");
      return;
    }
    const cached = isCachedNodeAtLeast(source, GRAPHQL_MIN_VERSION);
    if (cached === true) {
      setRemoteState("supported");
      return;
    }
    if (cached === false) {
      markRemoteGraphqlUnavailable(source);
      setRemoteState("unsupported");
      return;
    }
    setRemoteState("checking");
    let cancelled = false;
    void nodeSupportsMinVersion(source, GRAPHQL_MIN_VERSION).then((supported) => {
      if (cancelled) return;
      if (!supported) {
        markRemoteGraphqlUnavailable(source);
        setRemoteState("unsupported");
      } else {
        setRemoteState("supported");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [source, recheck]);

  useEffect(() => {
    if (remoteState !== "unsupported") return;
    const timer = setInterval(() => setRecheck((count) => count + 1), REMOTE_RECHECK_MS);
    return () => clearInterval(timer);
  }, [remoteState]);

  useEffect(() => {
    setUseFallback(false);
  }, [source, document]);

  const activeDocument = useFallback && fallbackDocument ? fallbackDocument : document;

  const body = useMemo(() => {
    const query = activeDocument.toString();
    return JSON.stringify(variables === undefined ? { query } : { query, variables });
  }, [activeDocument, variables]);

  const active =
    enabled && IS_PRIMARY_APP && typeof WebSocket !== "undefined" && remoteState === "supported";

  useEffect(() => {
    if (!active) return;
    const path = graphqlEndpoint(source);
    return liveHub.subscribe({ method: "POST", path, body }, (frame) => {
      if (frame.status === 200 && frame.data && typeof frame.data === "object") {
        const payload = frame.data as {
          data?: TResult | null;
          errors?: Array<{ message?: unknown }>;
        };
        if (
          payload.data != null &&
          (!Array.isArray(payload.errors) || payload.errors.length === 0)
        ) {
          storeLiveAnswer(cache, queryKeyRef.current, transformRef.current(payload.data));
          return;
        }
        if (
          source !== undefined &&
          fallbackDocument &&
          !useFallback &&
          Array.isArray(payload.errors) &&
          payload.errors.some(
            (e) => typeof e?.message === "string" && /unknown field/i.test(e.message),
          )
        ) {
          setUseFallback(true);
          return;
        }
      }
      if (
        source !== undefined &&
        isRemoteGraphqlUnavailableFrame(
          source,
          frame.status,
          (frame.data as { error?: unknown } | null)?.error,
        )
      ) {
        markRemoteGraphqlUnavailable(source);
        setRemoteState("unsupported");
        return;
      }
      readAfterFailedLive(cache, queryKeyRef.current);
    });
  }, [active, body, cache, source, fallbackDocument, useFallback]);

  return active && connected;
}

export type RemoteGraphqlState = "supported" | "unsupported" | "checking";

function cachedRemoteGraphqlState(source: string | undefined): RemoteGraphqlState {
  if (source === undefined) return "supported";
  if (isCachedRemoteGraphqlUnavailable(source)) return "unsupported";
  const cached = isCachedNodeAtLeast(source, GRAPHQL_MIN_VERSION);
  if (cached === true) return "supported";
  if (cached === false) return "unsupported";
  return "checking";
}

/**
 * Resolve GraphQL support for a list of sources (local `undefined` is always `"supported"`).
 * Returns a state per source plus a setter for marking a remote source unsupported on 404/502.
 */
export function useRemoteGraphqlStates(sources: readonly (string | undefined)[]): {
  states: RemoteGraphqlState[];
  markUnsupported: (source: string) => void;
} {
  const remoteKey = useMemo(() => {
    const unique = Array.from(
      new Set(sources.filter((source): source is string => source !== undefined)),
    ).sort();
    return JSON.stringify(unique);
  }, [sources]);

  const [overrides, setOverrides] = useState<Record<string, RemoteGraphqlState>>({});

  useEffect(() => {
    const remotes = JSON.parse(remoteKey) as string[];
    const toCheck: string[] = [];
    const immediate: Record<string, RemoteGraphqlState> = {};

    for (const source of remotes) {
      const cached = cachedRemoteGraphqlState(source);
      if (cached === "unsupported") {
        markRemoteGraphqlUnavailable(source);
        immediate[source] = "unsupported";
      } else if (cached === "supported") {
        immediate[source] = "supported";
      } else {
        toCheck.push(source);
      }
    }

    if (Object.keys(immediate).length > 0) {
      setOverrides((current) => {
        let changed = false;
        for (const [k, v] of Object.entries(immediate)) {
          if (current[k] !== v) {
            changed = true;
            break;
          }
        }
        return changed ? { ...current, ...immediate } : current;
      });
    }

    if (toCheck.length === 0) return;
    let cancelled = false;
    for (const source of toCheck) {
      void nodeSupportsMinVersion(source, GRAPHQL_MIN_VERSION).then((supported) => {
        if (cancelled) return;
        const next: RemoteGraphqlState = supported ? "supported" : "unsupported";
        if (!supported) markRemoteGraphqlUnavailable(source);
        setOverrides((current) =>
          current[source] === next ? current : { ...current, [source]: next },
        );
      });
    }
    return () => {
      cancelled = true;
    };
  }, [remoteKey]);

  const markUnsupported = useMemo(
    () => (source: string) => {
      markRemoteGraphqlUnavailable(source);
      setOverrides((current) =>
        current[source] === "unsupported" ? current : { ...current, [source]: "unsupported" },
      );
    },
    [],
  );

  const states = sources.map((source) => {
    if (source === undefined) return "supported";
    const cached = cachedRemoteGraphqlState(source);
    if (cached !== "checking") return cached;
    return overrides[source] ?? "checking";
  });

  return { states, markUnsupported };
}

export interface LiveGraphqlEntry<TResult, TVariables, TData> {
  enabled?: boolean;
  source?: string;
  variables?: TVariables;
  queryKey: QueryKey;
  transform: (data: TResult) => TData;
}

/**
 * Subscribe multiple read-only instances of a GraphQL document (e.g. one per machine in
 * `sourceList`) to live server-pushed updates over `/api/ws`. Returns a boolean array aligned
 * with `entries`, each meaning what the boolean of `useLiveGraphql` does.
 */
export function useLiveGraphqlMany<TResult, TVariables, TData>(
  document: TypedDocumentString<TResult, TVariables>,
  entries: readonly LiveGraphqlEntry<TResult, TVariables, TData>[],
): boolean[] {
  const cache = useQueryClient();
  const connected = useLiveConnected();
  const sources = entries.map((entry) => entry.source);
  const { states, markUnsupported } = useRemoteGraphqlStates(sources);

  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  const canSocket = IS_PRIMARY_APP && typeof WebSocket !== "undefined";
  const query = document.toString();
  const resolved = entries.map((entry, index) => {
    const active = (entry.enabled ?? true) && canSocket && states[index] === "supported";
    if (!active) return null;
    const body = JSON.stringify(
      entry.variables === undefined ? { query } : { query, variables: entry.variables },
    );
    return {
      index,
      source: entry.source,
      path: graphqlEndpoint(entry.source),
      body,
    };
  });

  const watchSignature = JSON.stringify(
    resolved.map((item) => (item ? [item.index, item.path, item.body] : null)),
  );

  useEffect(() => {
    const activeItems = (
      JSON.parse(watchSignature) as Array<[number, string, string] | null>
    ).filter((item): item is [number, string, string] => item !== null);
    if (activeItems.length === 0) return;

    const unsubs = activeItems.map(([index, path, body]) =>
      liveHub.subscribe({ method: "POST", path, body }, (frame) => {
        const entry = entriesRef.current[index];
        if (!entry) return;
        if (frame.status === 200 && frame.data && typeof frame.data === "object") {
          const payload = frame.data as { data?: TResult | null; errors?: unknown[] };
          if (
            payload.data != null &&
            (!Array.isArray(payload.errors) || payload.errors.length === 0)
          ) {
            storeLiveAnswer(cache, entry.queryKey, entry.transform(payload.data));
            return;
          }
        }
        if (
          entry.source !== undefined &&
          isRemoteGraphqlUnavailableFrame(
            entry.source,
            frame.status,
            (frame.data as { error?: unknown } | null)?.error,
          )
        ) {
          markUnsupported(entry.source);
          return;
        }
        readAfterFailedLive(cache, entry.queryKey);
      }),
    );

    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [watchSignature, cache, markUnsupported]);

  return resolved.map((item) => item !== null && connected);
}

export interface LiveEndpointEntry<TData> {
  enabled?: boolean;
  path: string;
  queryKey: QueryKey;
  transform: (data: unknown) => TData;
}

/**
 * Subscribe multiple read-only GET endpoints to live server-pushed updates over `/api/ws`.
 * Returns a boolean array aligned with `entries`, each meaning what the boolean of
 * `useLiveGraphql` does.
 */
export function useLiveEndpoints<TData>(entries: readonly LiveEndpointEntry<TData>[]): boolean[] {
  const cache = useQueryClient();
  const connected = useLiveConnected();
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  const canSocket = IS_PRIMARY_APP && typeof WebSocket !== "undefined";
  const resolved = entries.map((entry, index) =>
    (entry.enabled ?? true) && canSocket ? ([index, entry.path] as const) : null,
  );
  const watchSignature = JSON.stringify(resolved);

  useEffect(() => {
    const activeItems = (JSON.parse(watchSignature) as Array<[number, string] | null>).filter(
      (item): item is [number, string] => item !== null,
    );
    if (activeItems.length === 0) return;

    const unsubs = activeItems.map(([index, path]) =>
      liveHub.subscribe({ method: "GET", path }, (frame) => {
        const entry = entriesRef.current[index];
        if (!entry) return;
        if (frame.status === 200 && frame.data !== undefined) {
          storeLiveAnswer(cache, entry.queryKey, entry.transform(frame.data));
          return;
        }
        readAfterFailedLive(cache, entry.queryKey);
      }),
    );

    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [watchSignature, cache]);

  return resolved.map((item) => item !== null && connected);
}

/**
 * Subscribe a single read-only GET endpoint to live server-pushed updates over `/api/ws`.
 */
export function useLiveEndpoint<TData>(options: LiveEndpointEntry<TData>): boolean {
  return useLiveEndpoints([options])[0] ?? false;
}
