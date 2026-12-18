import { lazy, type ComponentType, type LazyExoticComponent } from "react";

const CHUNK_RELOAD_KEY = "adi.chunk-reload-at.v1";
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

const CHUNK_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /loading chunk [\w-]+ failed/i,
  /loading css chunk [\w-]+ failed/i,
  /unable to preload css/i,
  /expected a javascript(?:-or-wasm)? module script/i,
  /chunkloaderror/i,
];

/** True when an error looks like a stale/missing dynamic import chunk after an app update. */
export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const name =
    typeof error === "object" && "name" in error && typeof error.name === "string"
      ? error.name
      : "";
  if (name === "ChunkLoadError") return true;
  const message =
    typeof error === "string"
      ? error
      : typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message
        : "";
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

export interface ReloadOnceOptions {
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  reload?: () => void;
  now?: () => number;
  cooldownMs?: number;
}

/**
 * Reload the page once to pick up fresh HTML & asset hashes after a rebuild/deploy.
 * Returns `true` if a reload was triggered, or `false` if we already reloaded within the
 * cooldown window (preventing infinite reload loops when the server is genuinely down).
 */
export function reloadOnceForChunkError(options: ReloadOnceOptions = {}): boolean {
  const storage =
    options.storage !== undefined
      ? options.storage
      : typeof window !== "undefined"
        ? window.sessionStorage
        : null;
  const reload =
    options.reload ?? (typeof window !== "undefined" ? () => window.location.reload() : undefined);
  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? CHUNK_RELOAD_COOLDOWN_MS;

  if (!reload) return false;

  const currentTime = now();
  try {
    const raw = storage?.getItem(CHUNK_RELOAD_KEY);
    const lastReloadAt = raw ? Number(raw) : NaN;
    if (Number.isFinite(lastReloadAt) && currentTime - lastReloadAt < cooldownMs) {
      return false;
    }
    storage?.setItem(CHUNK_RELOAD_KEY, String(currentTime));
  } catch {
    // Storage may be unavailable (e.g. privacy mode); still avoid silently swallowing.
    return false;
  }

  reload();
  return true;
}

/**
 * Drop-in replacement for `React.lazy` that reloads the page once when a lazy route chunk
 * fails to load (most commonly because `adi-app` was rebuilt while the tab stayed open).
 */
export function lazyWithRetry<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
  options?: ReloadOnceOptions,
): LazyExoticComponent<T> {
  return lazy(() =>
    factory().catch((error: unknown) => {
      if (isChunkLoadError(error) && reloadOnceForChunkError(options)) {
        // Keep Suspense pending while the browser navigates to the reloaded page so the user
        // never sees an error flash before the fresh bundle paints.
        return new Promise<{ default: T }>(() => {});
      }
      throw error;
    }),
  );
}

/** Register Vite's `vite:preloadError` listener to recover from stale CSS/preload chunks too. */
export function installChunkErrorRecovery(options?: ReloadOnceOptions): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    if (reloadOnceForChunkError(options)) {
      event.preventDefault();
    }
  };
  window.addEventListener("vite:preloadError", handler);
  return () => window.removeEventListener("vite:preloadError", handler);
}
