import { useSyncExternalStore, type MouseEvent } from "react";

import { jsonStorageCodec, readLocalStorage, writeLocalStorage } from "@design-system/ui";

import {
  defaultSources,
  normalizeSources,
  sourcesStorageCodec,
  toggledSource,
  withSource,
  type ChatSources,
} from "./app-chat-sources";
import { normalizeMachine } from "./machine-choice";

function sameSources(a: ChatSources, b: ChatSources): boolean {
  return (
    a.local === b.local &&
    a.nodes.length === b.nodes.length &&
    a.nodes.every((node, index) => node === b.nodes[index])
  );
}

/** What this tab selected before its page was loaded again. A new tab has nothing here. */
function readTab(key: string): ChatSources | undefined {
  try {
    const stored = window.sessionStorage.getItem(key);
    return stored === null ? undefined : sourcesStorageCodec.parse(stored);
  } catch {
    return undefined;
  }
}

function writeTab(key: string, sources: ChatSources) {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(sources));
  } catch {
    /* Without storage the choice still holds until the page is loaded again. */
  }
}

function readLegacySingle(key?: string): ChatSources | undefined {
  if (!key) return undefined;
  try {
    const raw = window.sessionStorage.getItem(key) ?? window.localStorage.getItem(key);
    if (raw === null) return undefined;
    const node = normalizeMachine(jsonStorageCodec.parse(raw));
    return node ? { local: false, nodes: [node] } : undefined;
  } catch {
    return undefined;
  }
}

/** A link that was opened in another tab, and the machine it leads to. */
type OpenedLink = { href: string; source?: string; at: number };

const openedLinkLifetimeMs = 60_000;

function readOpenedLinks(key: string): OpenedLink[] {
  const stored = readLocalStorage<unknown>(key, undefined);
  if (!Array.isArray(stored)) return [];
  return stored.filter((link) => Date.now() - link?.at < openedLinkLifetimeMs);
}

function isFollowedHere(click: MouseEvent<HTMLAnchorElement>): boolean {
  const { target } = click.currentTarget;
  return (
    click.button === 0 &&
    !(click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) &&
    (!target || target === "_self")
  );
}

export interface MachineSourcesActions {
  set: (next: ChatSources) => void;
  toggle: (source?: string) => void;
  include: (source?: string) => void;
  selectOnly: (source?: string) => void;
}

/**
 * A page's multi-machine selection (e.g. Tasks or Knowledge), matching the multi-source model
 * used in Chats (`{ local: boolean, nodes: string[] }`, always keeping at least one machine).
 *
 * Each tab keeps its own selection across reloads via `sessionStorage`, while `localStorage`
 * passes the active tab's selection to newly opened tabs. Links opened in another tab add their
 * target machine to the new tab without disturbing the current tab.
 */
export function createMachineSources(storageKey: string, legacySingleKey?: string) {
  const linksKey = `${storageKey}-links`;
  let chosen: ChatSources | undefined;
  const listeners = new Set<() => void>();

  const offerToNewTabs = () => {
    if (!chosen) return;
    const stored = readLocalStorage(storageKey, defaultSources, sourcesStorageCodec);
    if (!sameSources(chosen, stored)) {
      writeLocalStorage(storageKey, chosen, sourcesStorageCodec);
    }
  };

  const startOfNewTab = (): ChatSources => {
    const base =
      readLocalStorage<ChatSources | undefined>(storageKey, undefined, {
        serialize: (value) => (value ? JSON.stringify(value) : undefined),
        parse: (raw) => normalizeSources(jsonStorageCodec.parse(raw)),
      }) ??
      readLegacySingle(legacySingleKey) ??
      defaultSources;
    const link = readOpenedLinks(linksKey).find(({ href }) => href === window.location.href);
    return link ? withSource(base, normalizeMachine(link.source)) : base;
  };

  const read = (): ChatSources => {
    if (!chosen) {
      chosen = readTab(storageKey) ?? startOfNewTab();
      writeTab(storageKey, chosen);
      if (typeof document !== "undefined" && document.hasFocus?.()) offerToNewTabs();
    }
    return chosen;
  };

  const set = (next: ChatSources) => {
    const normalized = normalizeSources(next);
    const current = read();
    if (sameSources(current, normalized)) {
      writeTab(storageKey, current);
      if (typeof document === "undefined" || document.visibilityState !== "hidden") {
        offerToNewTabs();
      }
      return;
    }
    chosen = normalized;
    writeTab(storageKey, chosen);
    if (typeof document === "undefined" || document.visibilityState !== "hidden") offerToNewTabs();
    for (const listener of listeners) listener();
  };

  const toggle = (source?: string) => {
    set(toggledSource(read(), normalizeMachine(source)));
  };

  const include = (source?: string) => {
    set(withSource(read(), normalizeMachine(source)));
  };

  const selectOnly = (source?: string) => {
    const normalized = normalizeMachine(source);
    set(normalized ? { local: false, nodes: [normalized] } : { local: true, nodes: [] });
  };

  /**
   * Handlers for a link pointing to an entity on `source`. Following it in the current tab ensures
   * `source` is included in the page's selected machines; opening it in another tab leaves this
   * tab's selection untouched and includes `source` in the newly opened tab.
   */
  const linkHandlers = (source?: string) => {
    const follow = (click: MouseEvent<HTMLAnchorElement>) => {
      if (isFollowedHere(click)) {
        include(source);
      } else if (click.button < 2) {
        const link = { href: click.currentTarget.href, source, at: Date.now() };
        writeLocalStorage(linksKey, [link, ...readOpenedLinks(linksKey)]);
      }
    };
    return { onClick: follow, onAuxClick: follow };
  };

  selectOnly.linkHandlers = linkHandlers;

  const actions: MachineSourcesActions = { set, toggle, include, selectOnly };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  function use(): [ChatSources, MachineSourcesActions] {
    return [useSyncExternalStore(subscribe, read, read), actions];
  }

  if (typeof window !== "undefined") window.addEventListener?.("focus", offerToNewTabs);

  return { read, set, toggle, include, selectOnly, linkHandlers, use };
}
