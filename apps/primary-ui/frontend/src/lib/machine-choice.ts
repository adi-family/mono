import { useSyncExternalStore, type MouseEvent } from "react";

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

const machineCodec = {
  parse: (stored: string) => normalizeMachine(jsonStorageCodec.parse(stored)),
  serialize: (value: string | undefined) => JSON.stringify(normalizeMachine(value) ?? ""),
} satisfies LocalStorageCodec<string | undefined>;

/** What this tab chose before its page was loaded again. A new tab has nothing here. */
function readTab(key: string): { source: string | undefined } | undefined {
  try {
    const stored = window.sessionStorage.getItem(key);
    return stored === null ? undefined : { source: machineCodec.parse(stored) };
  } catch {
    return undefined;
  }
}

function writeTab(key: string, source: string | undefined) {
  try {
    window.sessionStorage.setItem(key, machineCodec.serialize(source));
  } catch {
    /* Without storage the choice still holds until the page is loaded again. */
  }
}

/** A link that was opened in another tab, and the machine it leads to. */
type OpenedLink = { href: string; source?: string; at: number };

/**
 * Time for that tab to load. Later the same address can come from a link that leaves the machine
 * out and means the one its page shows.
 */
const openedLinkLifetimeMs = 60_000;

/** The links that were opened just now, the latest first. */
function readOpenedLinks(key: string): OpenedLink[] {
  const stored = readLocalStorage<unknown>(key, undefined);
  if (!Array.isArray(stored)) return [];
  return stored.filter((link) => Date.now() - link?.at < openedLinkLifetimeMs);
}

/** React Router's own rule for the clicks it follows. It leaves the others to the browser. */
function isFollowedHere(click: MouseEvent<HTMLAnchorElement>): boolean {
  const { target } = click.currentTarget;
  return (
    click.button === 0 &&
    !(click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) &&
    (!target || target === "_self")
  );
}

/**
 * A page's single machine choice — whose marketplace, whose settings. Unlike the chat list these
 * pages show one machine at a time, so the choice is one petname or this machine.
 *
 * The choice belongs to the tab, and `sessionStorage` keeps it there through a reload: following
 * another tab would move the form or the file open in this one to a machine nobody chose here, and
 * save it there. For the same reason storage is read once for the whole tab and not by each hook as
 * it mounts, or a section opened later could be on another machine than the picker above it.
 *
 * `localStorage` holds the choice of the tab in use, for a new tab to start on: most links leave
 * the machine out of their address and mean the one their page shows. A link that means another
 * machine tells only the tab it opens.
 */
export function createMachineChoice(storageKey: string) {
  const linksKey = `${storageKey}-links`;
  // Boxed because `undefined` is a choice too: this machine.
  let chosen: { source: string | undefined } | undefined;
  const listeners = new Set<() => void>();

  const offerToNewTabs = () => {
    // Compared first, so that a machine nobody chose is not stored as a choice.
    if (chosen && chosen.source !== readLocalStorage(storageKey, undefined, machineCodec))
      writeLocalStorage(storageKey, chosen.source, machineCodec);
  };

  const startOfNewTab = () => {
    const link = readOpenedLinks(linksKey).find(({ href }) => href === window.location.href);
    return link
      ? normalizeMachine(link.source)
      : readLocalStorage(storageKey, undefined, machineCodec);
  };

  const read = (): string | undefined => {
    if (!chosen) {
      chosen = readTab(storageKey) ?? { source: startOfNewTab() };
      writeTab(storageKey, chosen.source);
      // A tab can have the focus before its page is loaded again, and no event says so then.
      if (typeof document !== "undefined" && document.hasFocus?.()) offerToNewTabs();
    }
    return chosen.source;
  };

  const set = (source?: string) => {
    chosen = { source: normalizeMachine(source) };
    writeTab(storageKey, chosen.source);
    // A page that a link opens in the background takes up the link's machine while the tab with the
    // link is still the one in use.
    if (typeof document === "undefined" || document.visibilityState !== "hidden") offerToNewTabs();
    for (const listener of listeners) listener();
  };

  /**
   * The handlers of a link to a page that is to show `source`. A click that opens it in another tab
   * leaves this one on its machine, or the page here would start over, without the form open in it.
   */
  set.linkHandlers = (source?: string) => {
    const follow = (click: MouseEvent<HTMLAnchorElement>) => {
      if (isFollowedHere(click)) set(source);
      else if (click.button < 2) {
        const link = { href: click.currentTarget.href, source, at: Date.now() };
        // Not under `storageKey`, where this tab puts its own machine again when it gets the focus
        // back, perhaps before the other tab has loaded.
        writeLocalStorage(linksKey, [link, ...readOpenedLinks(linksKey)]);
      }
    };
    return { onClick: follow, onAuxClick: follow };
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

  // Not `visibilitychange`: two windows side by side become visible together, and one is in use.
  if (typeof window !== "undefined") window.addEventListener?.("focus", offerToNewTabs);

  return { read, set, use };
}
