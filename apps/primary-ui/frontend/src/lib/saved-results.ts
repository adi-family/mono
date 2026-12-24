/*
 * The last result of a read, kept in this browser's localStorage so a page opens with what it
 * showed last time and then refreshes, instead of filling in as each read answers.
 *
 * Whatever is stored is parsed again on the way back in, by the same parser that reads the
 * server's answer. A stored value in an older shape, or one somebody edited, is therefore
 * either understood exactly as a live answer would be or dropped; it is never trusted as it is.
 */

/** A result as it was last read, and when: a query starts from it and still refreshes. */
export interface Saved<T> {
  data: T;
  savedAt: number;
}
/** Saved results of one kind, one per id, of which only the most recently saved are kept. */
export interface SavedFamily {
  prefix: string;
  keep: number;
}

/** One result larger than this is not worth the quota: it is left out, and so is its old copy. */
const maxEntryChars = 400_000;
/**
 * How long a member of a family that changed again is held before it is stored. Live lists change
 * every few seconds while an agent works, and WebKit appends every write, whole, to a log that
 * shrinks only when the app restarts. In a replay of one busy machine's writes, holding for a
 * minute still left two fifths of the volume, and five minutes left a sixth.
 */
const holdMs = 5 * 60_000;
/**
 * What this page last stored under each key, so a poll that changed nothing writes nothing. It is
 * "" for a member that was dropped since: gone from the store, but not new to this page.
 */
const written = new WeakMap<Storage, Map<string, string>>();

interface Held extends Saved<unknown> {
  family: SavedFamily;
}

/** The newest result of each member this page has yet to store, and the timer that will. */
const held = new WeakMap<
  Storage,
  { results: Map<string, Held>; timer: ReturnType<typeof setTimeout> }
>();

export function browserStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function fingerprint(body: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < body.length; index++)
    hash = Math.imul(hash ^ body.charCodeAt(index), 0x01000193);
  return `${body.length}:${hash >>> 0}`;
}

function seenBy(storage: Storage): Map<string, string> {
  let seen = written.get(storage);
  if (!seen) written.set(storage, (seen = new Map()));
  return seen;
}

export function readSaved<T>(
  key: string,
  parse: (payload: unknown) => T,
  storage = browserStorage(),
): Saved<T> | undefined {
  try {
    const saved: unknown = JSON.parse(storage?.getItem(key) ?? "null");
    if (typeof saved !== "object" || saved === null) return undefined;
    const { savedAt, payload } = saved as { savedAt?: unknown; payload?: unknown };
    if (typeof savedAt !== "number" || !Number.isFinite(savedAt)) return undefined;
    return { data: parse(payload), savedAt };
  } catch {
    return undefined;
  }
}

/** Stores `payload` under `key`. Answers whether anything was written. */
export function writeSaved(
  key: string,
  payload: unknown,
  storage = browserStorage(),
  now = Date.now(),
): boolean {
  if (!storage) return false;
  try {
    const body = JSON.stringify(payload);
    if (body === undefined) return false;
    const seen = seenBy(storage);
    const mark = fingerprint(body);
    if (seen.get(key) === mark) return false;
    if (body.length > maxEntryChars) {
      storage.removeItem(key);
      seen.delete(key);
      return false;
    }
    // `savedAt` leads so that `storedAt` can read an entry's age without parsing the entry.
    storage.setItem(key, `{"savedAt":${Math.floor(now)},"payload":${body}}`);
    seen.set(key, mark);
    return true;
  } catch {
    return false; /* Private mode or a full store: the next visit starts without it. */
  }
}

/** When the entry under `key` was saved, or 0 if that is not known. */
function storedAt(key: string, storage: Storage): number {
  const stamp = /^\{"savedAt":(\d+),/.exec(storage.getItem(key)?.slice(0, 40) ?? "");
  const savedAt = stamp ? Number(stamp[1]) : 0;
  // A time still to come is from before the clock was set back, and would pass for the newest.
  return savedAt <= Date.now() ? savedAt : 0;
}

/** Whether another tab has stored something newer than `result` under its key. */
function isOvertaken(key: string, result: Saved<unknown>, storage: Storage): boolean {
  try {
    return storedAt(key, storage) > result.savedAt;
  } catch {
    return false;
  }
}

function hold(key: string, result: Held, storage: Storage) {
  const waiting = held.get(storage);
  if (waiting) {
    waiting.results.set(key, result);
    return;
  }
  const timer = setTimeout(() => storeHeld(storage), holdMs);
  // Bun and Node would keep a test run alive for this timer; a browser's has no `unref`.
  (timer as { unref?: () => void }).unref?.();
  held.set(storage, { results: new Map([[key, result]]), timer });
  // A page that is left or hidden may never run again. Adding a listener again does nothing.
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", storeOnLeaving);
    window.addEventListener("visibilitychange", storeOnLeaving);
  }
}

/** Stores everything held that its family has room for, each result under the time it was read. */
function storeHeld(storage: Storage) {
  const waiting = held.get(storage);
  if (!waiting) return;
  clearTimeout(waiting.timer);
  // Room is made first, or a member there is none for would be written only to be dropped.
  for (const family of new Set([...waiting.results.values()].map((result) => result.family)))
    prune(family, storage);
  held.delete(storage);
  for (const [key, result] of waiting.results)
    if (!isOvertaken(key, result, storage)) writeSaved(key, result.data, storage, result.savedAt);
}

function storeOnLeaving(event: Event) {
  if (event.type === "visibilitychange" && document.visibilityState !== "hidden") return;
  const storage = browserStorage();
  if (storage) storeHeld(storage);
}

/** Drops the members of a family beyond its newest `keep`, counting those held but not stored. */
function prune({ prefix, keep }: SavedFamily, storage: Storage) {
  const results = held.get(storage)?.results;
  const seen = seenBy(storage);
  const keys = new Set(results?.keys());
  const entries: { key: string; savedAt: number }[] = [];
  try {
    for (let index = 0; index < storage.length; index++) keys.add(storage.key(index) ?? "");
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue;
      // The stored copy of a member that is held looks older than the member is.
      const savedAt = Math.max(storedAt(key, storage), results?.get(key)?.savedAt ?? 0);
      entries.push({ key, savedAt });
    }
    entries.sort((a, b) => b.savedAt - a.savedAt);
    for (const { key } of entries.slice(keep)) {
      storage.removeItem(key);
      if (seen.has(key)) seen.set(key, "");
      results?.delete(key);
    }
  } catch {
    /* A store that cannot be listed keeps what it has. */
  }
}

/** One member of a family as this page or another last saved it, stored yet or not. */
export function readSavedIn<T>(
  family: SavedFamily,
  id: string,
  parse: (payload: unknown) => T,
  storage = browserStorage(),
): Saved<T> | undefined {
  const key = family.prefix + id;
  const result = storage && held.get(storage)?.results.get(key);
  if (!storage || !result || isOvertaken(key, result, storage))
    return readSaved(key, parse, storage);
  try {
    return { data: parse(JSON.parse(JSON.stringify(result.data))), savedAt: result.savedAt };
  } catch {
    return undefined;
  }
}

/**
 * Saves one member of a family. The first time this page does, it is stored at once and the
 * family's oldest beyond `keep` are dropped. Every later result is held in place of the one before,
 * and stored after `holdMs` or when the page is left or hidden, so `payload` must not be changed
 * once it is passed. A member that was dropped is held too when it comes back: stored at once, it
 * would drop the next one, and a family with more live members than it keeps would write a whole
 * list on every poll. Answers whether this call stored anything.
 */
export function writeSavedIn(
  family: SavedFamily,
  id: string,
  payload: unknown,
  storage = browserStorage(),
  now = Date.now(),
): boolean {
  if (!storage) return false;
  const key = family.prefix + id;
  if (seenBy(storage).has(key)) {
    hold(key, { data: payload, savedAt: Math.floor(now), family }, storage);
    return false;
  }
  const stored = writeSaved(key, payload, storage, now);
  if (stored) prune(family, storage);
  return stored;
}
