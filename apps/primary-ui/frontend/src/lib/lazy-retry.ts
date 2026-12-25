import { lazy, type ComponentType, type LazyExoticComponent } from "react";

const CHUNK_RELOAD_KEY = "adi.chunk-reload-at.v1";
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

/** When this page last asked to be reloaded. Unlike the stored time, it ends with the page. */
let reloadAskedAt = -Infinity;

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

  reloadAskedAt = currentTime;
  reload();
  return true;
}

/**
 * What `factory` loads. It never settles once the page is being reloaded, which keeps Suspense
 * pending, so the user never sees an error flash before the fresh bundle paints.
 */
export async function loadChunk<M>(
  factory: () => Promise<M>,
  options: ReloadOnceOptions = {},
): Promise<M> {
  try {
    const module = await factory();
    // Vite hands over nothing where `installChunkErrorRecovery` has taken care of the error.
    if (module) return module;
  } catch (error) {
    // For the same reason a factory that picks an export out of its module fails on `undefined`.
    const reloading = (options.now ?? Date.now)() - reloadAskedAt < CHUNK_RELOAD_COOLDOWN_MS;
    if (!reloading && !(isChunkLoadError(error) && reloadOnceForChunkError(options))) throw error;
  }
  return new Promise<M>(() => {});
}

/**
 * Drop-in replacement for `React.lazy` that reloads the page once when a lazy route chunk
 * fails to load (most commonly because `adi-app` was rebuilt while the tab stayed open).
 */
export function lazyWithRetry<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
  options?: ReloadOnceOptions,
): LazyExoticComponent<T> {
  return lazy(() => loadChunk(factory, options));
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
