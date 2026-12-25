/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import { isChunkLoadError, loadChunk, reloadOnceForChunkError } from "./lazy-retry";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

test("isChunkLoadError recognizes browser dynamic import and Vite preload failures", () => {
  assert.equal(
    isChunkLoadError(
      new TypeError(
        "Failed to fetch dynamically imported module: https://app.adi/assets/Settings-old.js",
      ),
    ),
    true,
  );
  assert.equal(isChunkLoadError(new TypeError("Importing a module script failed.")), true);
  assert.equal(
    isChunkLoadError(
      new TypeError("error loading dynamically imported module: /assets/Settings.js"),
    ),
    true,
  );
  assert.equal(isChunkLoadError(new Error("Unable to preload CSS for /assets/Settings.css")), true);
  const named = new Error("something");
  named.name = "ChunkLoadError";
  assert.equal(isChunkLoadError(named), true);
});

test("isChunkLoadError ignores ordinary application errors", () => {
  assert.equal(isChunkLoadError(new Error("Cannot read properties of undefined")), false);
  assert.equal(isChunkLoadError(null), false);
  assert.equal(isChunkLoadError(undefined), false);
});

test("reloadOnceForChunkError reloads once and suppresses repeat reloads within the cooldown window", () => {
  const storage = memoryStorage();
  let reloads = 0;
  let time = 1_000_000;

  const first = reloadOnceForChunkError({
    storage,
    reload: () => {
      reloads += 1;
    },
    now: () => time,
    cooldownMs: 15_000,
  });
  assert.equal(first, true);
  assert.equal(reloads, 1);

  // Within cooldown: does not loop
  time += 5_000;
  const second = reloadOnceForChunkError({
    storage,
    reload: () => {
      reloads += 1;
    },
    now: () => time,
    cooldownMs: 15_000,
  });
  assert.equal(second, false);
  assert.equal(reloads, 1);

  // After cooldown expires: allowed to reload again
  time += 20_000;
  const third = reloadOnceForChunkError({
    storage,
    reload: () => {
      reloads += 1;
    },
    now: () => time,
    cooldownMs: 15_000,
  });
  assert.equal(third, true);
  assert.equal(reloads, 2);
});

test("a part of the page that is gone shows no error while the page reloads", async () => {
  const [storage, time] = [memoryStorage(), 9_000_000];
  let reloads = 0;
  const options = { storage, now: () => time, reload: () => void (reloads += 1) };
  const outcome = (loading: Promise<unknown>) =>
    Promise.race([
      loading.then(
        () => "loaded",
        () => "failed",
      ),
      new Promise((done) => setTimeout(done, 5, "pending")),
    ]);
  const missing = () => Promise.reject(new TypeError("Importing a module script failed."));
  const broken = () => Promise.reject(new Error("a bug in the page"));

  assert.equal(await outcome(loadChunk(async () => ({ default: "page" }), options)), "loaded");
  assert.equal(await outcome(loadChunk(broken, options)), "failed");
  assert.equal(await outcome(loadChunk(missing, options)), "pending");
  assert.equal(reloads, 1);

  // What an import comes to once Vite has been told that its error is taken care of.
  const nothing = async () => undefined as unknown as { Page: string };
  assert.equal(await outcome(loadChunk(nothing, options)), "pending");
  const picked = () => nothing().then((module) => ({ default: module.Page }));
  assert.equal(await outcome(loadChunk(picked, options)), "pending");

  // Nobody reloaded, for example because of unsaved edits: errors are errors again.
  const later = { ...options, now: () => time + 20_000 };
  assert.equal(await outcome(loadChunk(broken, later)), "failed");
  assert.equal(reloads, 1);
});
