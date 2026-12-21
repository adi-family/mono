import assert from "node:assert/strict";
import test from "node:test";

import {
  buildStopNotification,
  isNotificationsArmed,
  NOTIFY_STORAGE_KEY,
  setNotificationsArmed,
} from "./notifications";

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

test("persists armed state under adi-notify-on-stop", () => {
  const store = makeMemoryStorage();
  assert.equal(isNotificationsArmed(store), false);
  setNotificationsArmed(true, store);
  assert.equal(store.getItem(NOTIFY_STORAGE_KEY), "1");
  assert.equal(isNotificationsArmed(store), true);
  setNotificationsArmed(false, store);
  assert.equal(isNotificationsArmed(store), false);
});

test("formats question, waiting, and stopped notifications", () => {
  assert.deepEqual(buildStopNotification({ agent: "adi-agent", questionHeadline: "Deploy now?" }), {
    title: "adi-agent needs your answer",
    body: "Deploy now?",
  });
  assert.deepEqual(buildStopNotification({ agent: "builder", waiting: true }), {
    title: "builder is waiting",
    body: "Paused until a wake fires.",
  });
  assert.deepEqual(buildStopNotification({ agent: "" }), {
    title: "The agent stopped",
    body: "The run has finished.",
  });
});
