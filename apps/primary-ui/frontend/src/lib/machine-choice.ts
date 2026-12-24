import { useSyncExternalStore } from "react";

import {
  jsonStorageCodec,
  type LocalStorageCodec,
  readLocalStorage,
  writeLocalStorage,
} from "@design-system/ui";

import { routeNode } from "./app-chat-sources";

/** A paired node's petname, or `undefined` for this machine. */
export function normalizeMachine(value: unknown): string | undefined {
  return typeof value === "string" ? routeNode(value) : undefined;
}

const machineCodec: LocalStorageCodec<string | undefined> = {
  parse: (stored) => normalizeMachine(jsonStorageCodec.parse(stored)),
  serialize: (value) => JSON.stringify(normalizeMachine(value) ?? ""),
};

/**
 * A page's single machine choice — whose marketplace, whose settings. Unlike the chat list these
 * pages show one machine at a time, so the choice is one petname or this machine.
 *
 * The choice belongs to the tab. A pick is stored under the page's own key for the next tab to
 * start from, but a tab that is already open keeps its own: following another tab would move the
 * form or the file open in this one to a machine nobody chose here, and save it there. For the
 * same reason storage is read once for the whole tab and not by each hook as it mounts, or a
 * section opened later could be on another machine than the picker above it.
 */
export function createMachineChoice(storageKey: string) {
  // Boxed because `undefined` is a choice too: this machine.
  let chosen: { source: string | undefined } | undefined;
  const listeners = new Set<() => void>();

  const read = (): string | undefined => {
    chosen ??= { source: readLocalStorage(storageKey, undefined, machineCodec) };
    return chosen.source;
  };

  const set = (source?: string) => {
    chosen = { source: normalizeMachine(source) };
    // Stored even when this tab's choice stays the same: another tab may have stored its own since,
    // and a link that opens a new tab sets the machine here first, for that tab to start on.
    writeLocalStorage(storageKey, chosen.source, machineCodec);
    for (const listener of listeners) listener();
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  function use(): [string | undefined, (source?: string) => void] {
    return [useSyncExternalStore(subscribe, read, read), set];
  }

  return { read, set, use };
}
