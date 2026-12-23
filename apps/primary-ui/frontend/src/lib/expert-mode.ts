import { useSyncExternalStore } from "react";

/**
 * Global "Expert mode" toggle persisted in browser localStorage.
 * Off by default; gates advanced UI controls (starting with the chat Execution Timeline button).
 */
export const EXPERT_MODE_STORAGE_KEY = "adi.expert-mode.v1";

export type ExpertModeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const listeners = new Set<() => void>();
let storageListenerAttached = false;

function defaultStorage(): Storage | undefined {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {
    // Ignore restricted storage access.
  }
  return undefined;
}

function notifyListeners() {
  for (const listener of listeners) listener();
}

function handleStorageEvent(event: StorageEvent) {
  if (event.key === null || event.key === EXPERT_MODE_STORAGE_KEY) {
    notifyListeners();
  }
}

function syncWindowStorageListener() {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  if (listeners.size > 0 && !storageListenerAttached) {
    window.addEventListener("storage", handleStorageEvent);
    storageListenerAttached = true;
  } else if (listeners.size === 0 && storageListenerAttached) {
    window.removeEventListener("storage", handleStorageEvent);
    storageListenerAttached = false;
  }
}

export function parseExpertMode(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function isExpertMode(storage?: Pick<Storage, "getItem">): boolean {
  try {
    const store = storage ?? defaultStorage();
    return parseExpertMode(store?.getItem(EXPERT_MODE_STORAGE_KEY));
  } catch {
    return false;
  }
}

export function setExpertMode(
  enabled: boolean,
  storage?: Pick<Storage, "setItem" | "removeItem">,
): void {
  try {
    const store = storage ?? defaultStorage();
    if (enabled) store?.setItem(EXPERT_MODE_STORAGE_KEY, "1");
    else store?.removeItem(EXPERT_MODE_STORAGE_KEY);
  } catch {
    // Ignore storage quota or security errors.
  }
  notifyListeners();
}

export function toggleExpertMode(storage?: ExpertModeStorage): boolean {
  const next = !isExpertMode(storage);
  setExpertMode(next, storage);
  return next;
}

export function subscribeExpertMode(listener: () => void): () => void {
  listeners.add(listener);
  syncWindowStorageListener();
  return () => {
    listeners.delete(listener);
    syncWindowStorageListener();
  };
}

function setGlobalExpertMode(enabled: boolean) {
  setExpertMode(enabled);
}

function toggleGlobalExpertMode() {
  toggleExpertMode();
}

export function useExpertMode(): {
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
  toggle: () => void;
} {
  const enabled = useSyncExternalStore(
    subscribeExpertMode,
    () => isExpertMode(),
    () => isExpertMode(),
  );
  return {
    enabled,
    setEnabled: setGlobalExpertMode,
    toggle: toggleGlobalExpertMode,
  };
}
