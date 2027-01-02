import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { QueryClientContext, useQuery } from "@tanstack/react-query";

import { cn } from "@design-system/ui";

import {
  ADI_REF_MIME,
  buildAdiRefClipboardHtml,
  describeAdiRef,
  extractPastedAdiText,
  findAdiRefMatches,
  formatAdiRef,
  parseAdiRefToken,
  type AdiRef,
  type AdiRefKind,
} from "../lib/adi-refs";
import {
  getAgents,
  getConversationIndex,
  savedAgents,
  savedConversationIndex,
} from "../lib/app-chat";
import { chatQueryKeys } from "../lib/app-chat-queries";
import {
  getFleetMachines,
  getLocalApps,
  savedFleetMachines,
  savedLocalApps,
} from "../lib/home-apps";
import { knowledgeKey, loadKnowledge } from "../lib/knowledge";
import {
  detectCompletedEmojiShortcode,
  detectEmojiShortcodeTrigger,
  loadRecentEmojis,
  recordRecentEmoji,
  suggestEmojisForShortcode,
  type EmojiItem,
} from "../lib/messenger-stickers";
import { loadTasksWorkspace, tasksWorkspaceKey } from "../lib/tasks";
import { ResourceIcon, type ResourceKind } from "./ResourceLabel";

const ICON_SVG_BY_KIND: Record<AdiRefKind, string> = {
  chat: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" class="size-2.75" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  "custom-chat":
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" class="size-2.75" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  task: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" class="size-2.75" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>',
  knowledge:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" class="size-2.75" aria-hidden="true"><path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/></svg>',
  agent:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" class="size-2.75" aria-hidden="true"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>',
  file: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" class="size-2.75" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="m10 13-2 2 2 2"/><path d="m14 17 2-2-2-2"/></svg>',
  app: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" class="size-2.75" aria-hidden="true"><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></svg>',
};

const REMOVE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" class="size-2.5" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

function toVisualKind(kind: AdiRefKind): ResourceKind {
  return kind === "custom-chat" ? "chat" : kind;
}

function createChipElement(doc: Document, ref: AdiRef, rawToken: string): HTMLSpanElement {
  const display = describeAdiRef(ref);
  const visualKind = toVisualKind(display.kind);
  const chip = doc.createElement("span");
  chip.contentEditable = "false";
  chip.dataset.adiChip = "true";
  chip.dataset.adiToken = rawToken;
  chip.dataset.resourceKind = visualKind;
  chip.className = `resource-label resource-label--${visualKind} composer-chip`;
  chip.title = `${display.title}\n${rawToken}`;

  const icon = doc.createElement("span");
  icon.className = "resource-label__icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = ICON_SVG_BY_KIND[display.kind];
  chip.append(icon);

  const text = doc.createElement("span");
  text.className = "resource-label__text";
  if (display.prefix) {
    const prefix = doc.createElement("span");
    prefix.className = "resource-label__prefix";
    prefix.textContent = display.prefix;
    text.append(prefix);
  }
  const name = doc.createElement("span");
  name.className = "resource-label__name";
  name.textContent = display.name;
  text.append(name);
  chip.append(text);

  if (display.badgeId) {
    const badgeId = doc.createElement("span");
    badgeId.className = "resource-label__id";
    badgeId.textContent = display.badgeId;
    chip.append(badgeId);
  }

  if (ref.source) {
    const node = doc.createElement("span");
    node.className = "resource-label__node";
    node.textContent = `@${ref.source}`;
    chip.append(node);
  }

  const remove = doc.createElement("button");
  remove.type = "button";
  remove.tabIndex = -1;
  remove.className = "composer-chip__remove";
  remove.dataset.adiRemove = "true";
  remove.setAttribute("aria-label", `Remove ${display.name}`);
  remove.innerHTML = REMOVE_SVG;
  chip.append(remove);

  return chip;
}

function appendPlainWithBreaks(doc: Document, parent: Node, text: string) {
  const parts = text.split("\n");
  parts.forEach((part, index) => {
    if (index > 0) {
      parent.appendChild(doc.createElement("br"));
    }
    if (part.length > 0) {
      parent.appendChild(doc.createTextNode(part));
    }
  });
}

function buildFragmentFromValue(doc: Document, value: string): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  if (!value) return fragment;

  const matches = findAdiRefMatches(value);
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      appendPlainWithBreaks(doc, fragment, value.slice(cursor, match.start));
    }
    fragment.appendChild(createChipElement(doc, match.ref, match.raw));
    cursor = match.end;
  }
  if (cursor < value.length) {
    appendPlainWithBreaks(doc, fragment, value.slice(cursor));
  }
  if (value.endsWith("\n")) {
    const sentinel = doc.createElement("br");
    sentinel.dataset.adiSentinel = "true";
    fragment.appendChild(sentinel);
  }
  return fragment;
}

/**
 * Serialize a `RichComposerInput` DOM subtree back into its canonical plain-text string
 * (preserving `[[kind:target|Label]]` tokens and line breaks).
 */
export function serializeRichComposer(root: Node): string {
  let out = "";
  const children = Array.from(root.childNodes);

  children.forEach((child, index) => {
    if (child.nodeType === 3 /* TEXT_NODE */) {
      out += (child.nodeValue ?? "").replace(/\u200B/g, "");
      return;
    }
    if (child.nodeType !== 1 /* ELEMENT_NODE */) return;
    const el = child as HTMLElement;
    if (el.dataset.adiToken) {
      out += el.dataset.adiToken;
      return;
    }
    if (el.tagName === "BR") {
      if (el.dataset.adiSentinel === "true") return;
      // Ignore a lone browser placeholder <br> when the editor is otherwise empty.
      if (
        children.length === 1 &&
        root instanceof HTMLElement &&
        root.dataset.slot === "chat-composer-input"
      ) {
        return;
      }
      out += "\n";
      return;
    }
    if (el.tagName === "DIV" || el.tagName === "P") {
      if (index > 0 && !out.endsWith("\n")) {
        out += "\n";
      }
      const inner = serializeRichComposer(el);
      // Browsers represent an empty line inside contenteditable as `<div><br></div>`.
      if (
        inner === "" &&
        el.childNodes.length === 1 &&
        (el.firstChild as HTMLElement)?.tagName === "BR"
      ) {
        out += "\n";
      } else {
        out += inner;
      }
      return;
    }
    out += serializeRichComposer(el);
  });

  return out;
}

function getSerializedCaretOffset(root: HTMLElement): number {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return serializeRichComposer(root).length;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer)) return serializeRichComposer(root).length;
  if (
    root.childNodes.length === 1 &&
    root.firstChild?.nodeType === 3 &&
    range.startContainer === root.firstChild
  ) {
    const raw = (root.firstChild.nodeValue ?? "").slice(0, range.startOffset);
    return raw.includes("\u200B") ? raw.replace(/\u200B/g, "").length : raw.length;
  }
  try {
    const prefix = root.ownerDocument.createRange();
    prefix.selectNodeContents(root);
    prefix.setEnd(range.startContainer, range.startOffset);
    const temp = root.ownerDocument.createElement("div");
    temp.appendChild(prefix.cloneContents());
    return serializeRichComposer(temp).length;
  } catch {
    return serializeRichComposer(root).length;
  }
}

function isChipNode(node: Node | null): node is HTMLSpanElement {
  return Boolean(node && node.nodeType === 1 && (node as HTMLElement).dataset.adiChip === "true");
}

function placeCaretAfter(node: Node) {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function placeCaretAtEnd(root: HTMLElement) {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(root);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}

function findAdjacentChip(
  root: HTMLElement,
  direction: "backward" | "forward",
): HTMLSpanElement | null {
  const selection = window.getSelection();
  if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer)) return null;

  const { startContainer, startOffset } = range;

  if (direction === "backward") {
    if (startContainer === root) {
      const prev = root.childNodes[startOffset - 1] ?? null;
      return isChipNode(prev) ? prev : null;
    }
    if (startContainer.nodeType === 3 && startOffset === 0) {
      let cur: Node | null = startContainer;
      while (cur && cur !== root && !cur.previousSibling) {
        cur = cur.parentNode;
      }
      const prev = cur && cur !== root ? cur.previousSibling : null;
      return isChipNode(prev) ? prev : null;
    }
    if (startContainer.nodeType === 1 && startOffset > 0) {
      const prev = startContainer.childNodes[startOffset - 1] ?? null;
      return isChipNode(prev) ? prev : null;
    }
    return null;
  }

  // Forward delete
  if (startContainer === root) {
    const next = root.childNodes[startOffset] ?? null;
    return isChipNode(next) ? next : null;
  }
  if (startContainer.nodeType === 3 && startOffset === (startContainer.nodeValue?.length ?? 0)) {
    let cur: Node | null = startContainer;
    while (cur && cur !== root && !cur.nextSibling) {
      cur = cur.parentNode;
    }
    const next = cur && cur !== root ? cur.nextSibling : null;
    return isChipNode(next) ? next : null;
  }
  if (startContainer.nodeType === 1) {
    const next = startContainer.childNodes[startOffset] ?? null;
    return isChipNode(next) ? next : null;
  }
  return null;
}

/**
 * If the user finishes typing a `[[kind:target|Label]]` token directly inside a text node,
 * upgrade that exact span into a live highlighted chip without disturbing surrounding content.
 */
function upgradeCompletedTokenBeforeCaret(root: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return false;
  const range = selection.getRangeAt(0);
  const { startContainer, startOffset } = range;
  if (startContainer.nodeType !== 3 || !root.contains(startContainer)) return false;

  const text = startContainer.nodeValue ?? "";
  const before = text.slice(0, startOffset);
  if (!before.endsWith("]]")) return false;

  const matches = findAdiRefMatches(before);
  if (matches.length === 0) return false;
  const last = matches[matches.length - 1];
  if (last.end !== before.length) return false;

  const prefixText = text.slice(0, last.start);
  const suffixText = text.slice(last.end);
  const parent = startContainer.parentNode;
  if (!parent) return false;

  const chip = createChipElement(root.ownerDocument, last.ref, last.raw);
  const needsTrailingSpace = !suffixText || !/^\s/.test(suffixText);
  const afterNode = root.ownerDocument.createTextNode(
    needsTrailingSpace ? ` ${suffixText}` : suffixText,
  );

  if (prefixText) {
    parent.insertBefore(root.ownerDocument.createTextNode(prefixText), startContainer);
  }
  parent.insertBefore(chip, startContainer);
  parent.insertBefore(afterNode, startContainer);
  parent.removeChild(startContainer);

  const nextRange = root.ownerDocument.createRange();
  nextRange.setStart(afterNode, needsTrailingSpace ? 1 : 0);
  nextRange.collapse(true);
  selection.removeAllRanges();
  selection.addRange(nextRange);
  return true;
}

interface ActiveRefTrigger {
  node: Text;
  startOffset: number;
  endOffset: number;
  embed: boolean;
  query: string;
  rect: { left: number; top: number; bottom: number };
}

function detectActiveRefTrigger(root: HTMLElement): ActiveRefTrigger | null {
  const selection = window.getSelection();
  if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const { startContainer, startOffset } = range;
  if (startContainer.nodeType !== 3 || !root.contains(startContainer)) return null;

  const text = startContainer.nodeValue ?? "";
  const before = text.slice(0, startOffset);
  const match = before.match(/(!?)\[\[([^\[\]\r\n]*)$/);
  if (!match || match.index === undefined) return null;

  const caretRect = range.getBoundingClientRect();
  const fallbackRect = root.getBoundingClientRect();
  const rect =
    caretRect.width > 0 || caretRect.height > 0
      ? { left: caretRect.left, top: caretRect.top, bottom: caretRect.bottom }
      : { left: fallbackRect.left, top: fallbackRect.top, bottom: fallbackRect.bottom };

  return {
    node: startContainer as Text,
    startOffset: match.index,
    endOffset: startOffset,
    embed: match[1] === "!",
    query: match[2] ?? "",
    rect,
  };
}

interface RefPickerCandidate {
  key: string;
  ref: AdiRef;
  kindLabel: string;
  title: string;
  subtitle: string;
  searchText: string;
}

function RefAutocompletePopover({
  trigger,
  source,
  activeIndex,
  onActiveIndexChange,
  onCandidatesChange,
  onPick,
}: {
  trigger: ActiveRefTrigger;
  source?: string;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onCandidatesChange: (candidates: RefPickerCandidate[]) => void;
  onPick: (ref: AdiRef) => void;
}) {
  const tasksQuery = useQuery({
    queryKey: tasksWorkspaceKey(source),
    queryFn: loadTasksWorkspace(source),
    staleTime: 30_000,
    retry: false,
  });

  const agentsQuery = useQuery({
    queryKey: chatQueryKeys.agents(source),
    queryFn: ({ signal }) => getAgents(signal, source),
    staleTime: 30_000,
    retry: false,
    initialData: () => savedAgents(source)?.data,
    initialDataUpdatedAt: () => savedAgents(source)?.savedAt,
  });

  const localAppsQuery = useQuery({
    queryKey: ["home-apps", "local"],
    queryFn: ({ signal }) => getLocalApps(signal),
    enabled: !source,
    staleTime: 30_000,
    retry: false,
    initialData: () => savedLocalApps()?.data,
    initialDataUpdatedAt: () => savedLocalApps()?.savedAt,
  });

  const fleetAppsQuery = useQuery({
    queryKey: ["home-apps", "fleet"],
    queryFn: ({ signal }) => getFleetMachines(signal),
    enabled: Boolean(source),
    staleTime: 30_000,
    retry: false,
    initialData: () => savedFleetMachines()?.data,
    initialDataUpdatedAt: () => savedFleetMachines()?.savedAt,
  });

  const knowledgeQuery = useQuery({
    queryKey: knowledgeKey(source),
    queryFn: loadKnowledge(source),
    staleTime: 30_000,
    retry: false,
  });

  const chatsQuery = useQuery({
    queryKey: ["resource-block-conversations", source ?? ""],
    queryFn: ({ signal }) => getConversationIndex(signal, source, { limit: 60 }),
    staleTime: 30_000,
    retry: false,
    initialData: () => savedConversationIndex(source, {})?.data,
    initialDataUpdatedAt: () => savedConversationIndex(source, {})?.savedAt,
  });

  const allCandidates = useMemo<RefPickerCandidate[]>(() => {
    const out: RefPickerCandidate[] = [];
    const nodeProp = source ? { source } : {};

    for (const task of tasksQuery.data?.tasks ?? []) {
      const ref: AdiRef = { kind: "task", id: task.id, label: task.title, ...nodeProp };
      out.push({
        key: `task:${task.id}`,
        ref,
        kindLabel: "Task",
        title: task.title,
        subtitle: task.id,
        searchText: `task ${task.id} ${task.title} ${task.project ?? ""}`.toLowerCase(),
      });
    }

    const appsList = source
      ? (fleetAppsQuery.data?.find((m) => m.id === source)?.apps ?? [])
      : (localAppsQuery.data ?? []);
    for (const app of appsList) {
      const ref: AdiRef = { kind: "app", id: app.id, label: app.name, ...nodeProp };
      out.push({
        key: `app:${app.id}`,
        ref,
        kindLabel: "App",
        title: app.name,
        subtitle: app.host || app.id,
        searchText: `app dashboard ${app.id} ${app.name} ${app.host ?? ""}`.toLowerCase(),
      });
    }

    for (const agent of agentsQuery.data ?? []) {
      const ref: AdiRef = {
        kind: "agent",
        name: agent.name,
        ...(agent.displayName ? { label: agent.displayName } : {}),
        ...nodeProp,
      };
      out.push({
        key: `agent:${agent.name}`,
        ref,
        kindLabel: "Agent",
        title: agent.displayName || agent.name,
        subtitle: `@${agent.name}`,
        searchText: `agent ${agent.name} ${agent.displayName ?? ""}`.toLowerCase(),
      });
    }

    for (const base of knowledgeQuery.data?.bases ?? []) {
      const ref: AdiRef = { kind: "knowledge", base: base.id, label: base.name, ...nodeProp };
      out.push({
        key: `kb:${base.id}`,
        ref,
        kindLabel: "Knowledge",
        title: base.name,
        subtitle: base.id,
        searchText: `knowledge kb note ${base.id} ${base.name}`.toLowerCase(),
      });
    }

    for (const conv of (chatsQuery.data?.conversations ?? []).slice(0, 30)) {
      const ref: AdiRef = {
        kind: "chat",
        agent: conv.agent,
        runId: conv.runId,
        label: conv.title,
        ...nodeProp,
      };
      out.push({
        key: `chat:${conv.runId}`,
        ref,
        kindLabel: "Chat",
        title: conv.title || conv.runId,
        subtitle: `${conv.agent} · ${conv.runId}`,
        searchText: `chat conversation ${conv.agent} ${conv.runId} ${conv.title}`.toLowerCase(),
      });
    }

    return out;
  }, [
    source,
    tasksQuery.data,
    agentsQuery.data,
    localAppsQuery.data,
    fleetAppsQuery.data,
    knowledgeQuery.data,
    chatsQuery.data,
  ]);

  const filtered = useMemo(() => {
    let raw = trigger.query.trim().toLowerCase();
    if (raw.startsWith("adi:")) raw = raw.slice(4);
    let kindFilter: AdiRefKind | null = null;
    const colon = raw.indexOf(":");
    if (colon > 0) {
      const prefix = raw.slice(0, colon);
      if (prefix === "task") kindFilter = "task";
      else if (prefix === "app" || prefix === "dashboard") kindFilter = "app";
      else if (prefix === "agent") kindFilter = "agent";
      else if (prefix === "knowledge" || prefix === "kb" || prefix === "note")
        kindFilter = "knowledge";
      else if (prefix === "chat" || prefix === "conversation") kindFilter = "chat";
      if (kindFilter) raw = raw.slice(colon + 1);
    }

    const matches = allCandidates.filter((item) => {
      if (kindFilter && item.ref.kind !== kindFilter) return false;
      if (!raw) return true;
      return item.searchText.includes(raw);
    });
    return matches.slice(0, 12);
  }, [allCandidates, trigger.query]);

  useEffect(() => {
    onCandidatesChange(filtered);
  }, [filtered, onCandidatesChange]);

  const clamped = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;

  if (filtered.length === 0) return null;

  const menuWidth = 300;
  const maxMenuHeight = 250;
  const left =
    typeof window !== "undefined"
      ? Math.max(8, Math.min(trigger.rect.left, window.innerWidth - menuWidth - 8))
      : trigger.rect.left;
  const openAbove =
    typeof window !== "undefined" &&
    trigger.rect.bottom + maxMenuHeight + 12 > window.innerHeight &&
    trigger.rect.top > maxMenuHeight;
  const top = openAbove
    ? Math.max(8, trigger.rect.top - maxMenuHeight - 6)
    : trigger.rect.bottom + 6;

  return createPortal(
    <div
      role="listbox"
      aria-label="Insert ADI reference"
      data-slot="adi-ref-autocomplete"
      className="bg-popover text-popover-foreground border-border fixed z-50 max-h-60 w-[300px] overflow-y-auto rounded-lg border p-1 shadow-lg"
      style={{ left, top }}
    >
      <div className="text-muted-foreground flex items-center justify-between px-2 py-1 text-[10px] font-medium">
        <span>{trigger.embed ? "Embed ADI block" : "Link ADI resource"}</span>
        <span className="font-mono opacity-75">Enter / Tab</span>
      </div>
      {filtered.map((item, index) => {
        const active = index === clamped;
        return (
          <button
            key={item.key}
            type="button"
            role="option"
            aria-selected={active}
            onMouseDown={(event) => {
              event.preventDefault();
              onPick(item.ref);
            }}
            onMouseEnter={() => onActiveIndexChange(index)}
            className={cn(
              "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
              active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
            )}
          >
            <span className="text-muted-foreground shrink-0">
              <ResourceIcon kind={toVisualKind(item.ref.kind)} className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{item.title}</span>
              <span className="text-muted-foreground block truncate font-mono text-[10px]">
                {item.subtitle}
              </span>
            </span>
            <span className="bg-muted text-muted-foreground shrink-0 rounded px-1.5 py-0.5 text-[10px]">
              {item.kindLabel}
            </span>
          </button>
        );
      })}
    </div>,
    document.body,
  );
}

interface ActiveEmojiTrigger {
  node: Text;
  startOffset: number;
  endOffset: number;
  query: string;
  rect: { left: number; top: number; bottom: number };
}

function upgradeCompletedEmojiShortcodeBeforeCaret(root: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return false;
  const range = selection.getRangeAt(0);
  const { startContainer, startOffset } = range;
  if (startContainer.nodeType !== 3 || !root.contains(startContainer)) return false;

  const text = startContainer.nodeValue ?? "";
  const completed = detectCompletedEmojiShortcode(text, startOffset);
  if (!completed) return false;

  const prefixText = text.slice(0, completed.start);
  const suffixText = text.slice(completed.end);
  const emoji = completed.item.emoji;
  startContainer.nodeValue = `${prefixText}${emoji}${suffixText}`;

  const nextRange = root.ownerDocument.createRange();
  nextRange.setStart(startContainer, prefixText.length + emoji.length);
  nextRange.collapse(true);
  selection.removeAllRanges();
  selection.addRange(nextRange);

  recordRecentEmoji(emoji);
  return true;
}

function detectActiveEmojiTrigger(root: HTMLElement): ActiveEmojiTrigger | null {
  const selection = window.getSelection();
  if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const { startContainer, startOffset } = range;
  if (startContainer.nodeType !== 3 || !root.contains(startContainer)) return null;

  const text = startContainer.nodeValue ?? "";
  const match = detectEmojiShortcodeTrigger(text, startOffset);
  if (!match) return null;

  const anchorRange = root.ownerDocument.createRange();
  anchorRange.setStart(startContainer, match.start);
  anchorRange.setEnd(startContainer, match.end);
  const anchorRect = anchorRange.getBoundingClientRect();
  const caretRect = range.getBoundingClientRect();
  const fallbackRect = root.getBoundingClientRect();
  const composerEl = root.closest<HTMLElement>("[data-slot='chat-composer']") ?? root;
  const composerRect = composerEl.getBoundingClientRect();
  const rawRect =
    anchorRect.width > 0 || anchorRect.height > 0
      ? { left: anchorRect.left, top: anchorRect.top, bottom: anchorRect.bottom }
      : caretRect.width > 0 || caretRect.height > 0
        ? { left: caretRect.left, top: caretRect.top, bottom: caretRect.bottom }
        : { left: fallbackRect.left, top: fallbackRect.top, bottom: fallbackRect.bottom };
  const rect =
    composerRect.height > 0
      ? {
          left: rawRect.left,
          top: Math.min(rawRect.top, composerRect.top),
          bottom: Math.max(rawRect.bottom, composerRect.bottom),
        }
      : rawRect;

  return {
    node: startContainer as Text,
    startOffset: match.start,
    endOffset: match.end,
    query: match.query,
    rect,
  };
}

function EmojiAutocompletePopover({
  trigger,
  candidates,
  activeIndex,
  onActiveIndexChange,
  onPick,
}: {
  trigger: ActiveEmojiTrigger;
  candidates: readonly EmojiItem[];
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onPick: (item: EmojiItem) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const clamped = candidates.length > 0 ? Math.min(activeIndex, candidates.length - 1) : 0;

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [clamped]);

  if (candidates.length === 0) return null;

  const menuWidth =
    typeof window !== "undefined" ? Math.min(280, Math.max(200, window.innerWidth - 16)) : 280;
  const left =
    typeof window !== "undefined"
      ? Math.max(8, Math.min(trigger.rect.left, window.innerWidth - menuWidth - 8))
      : trigger.rect.left;
  const openAbove = typeof window !== "undefined" && trigger.rect.top > 180;
  const positionStyle: React.CSSProperties = openAbove
    ? {
        left,
        bottom: Math.max(8, window.innerHeight - trigger.rect.top + 6),
        width: menuWidth,
        maxHeight: Math.min(248, Math.max(120, trigger.rect.top - 14)),
      }
    : {
        left,
        top: trigger.rect.bottom + 6,
        width: menuWidth,
        maxHeight: 248,
      };

  return createPortal(
    <div
      ref={listRef}
      role="listbox"
      aria-label="Emoji suggestions"
      data-slot="emoji-autocomplete"
      className="bg-popover text-popover-foreground border-border fixed z-50 overflow-y-auto rounded-lg border p-1 shadow-lg"
      style={positionStyle}
    >
      <div className="text-muted-foreground flex items-center justify-between px-2 py-1 text-[11px] font-medium">
        <span>Emoji</span>
        <span className="font-mono text-[10px] opacity-75">Enter / Tab</span>
      </div>
      {candidates.map((item, index) => {
        const active = index === clamped;
        return (
          <button
            key={item.emoji}
            type="button"
            role="option"
            aria-selected={active}
            data-slot="emoji-autocomplete-option"
            data-emoji-shortcode={item.shortcode}
            onMouseDown={(event) => {
              event.preventDefault();
              onPick(item);
            }}
            onMouseEnter={() => onActiveIndexChange(index)}
            className={cn(
              "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
              active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
            )}
          >
            <span aria-hidden="true" className="w-6 shrink-0 text-center text-lg leading-none">
              {item.emoji}
            </span>
            <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
            <span className="text-muted-foreground shrink-0 font-mono text-[11px]">
              :{item.shortcode}:
            </span>
          </button>
        );
      })}
    </div>,
    document.body,
  );
}

export interface RichComposerInputProps {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  inputLabel: string;
  placeholder: string;
  ariaDescribedBy: string;
  className: string;
  sendOnEnter: boolean;
  onSubmitShortcut: () => void;
  /** Optional paired node petname used when suggesting `[[` references. */
  source?: string;
  /** Notifies callers whenever the serialized caret offset moves (for mid-text `@mention` menus). */
  onCaretChange?: (caretOffset: number) => void;
  /** Return `true` to handle a key event before RichComposerInput's own shortcuts (e.g. @mention menu). */
  onKeyDownIntercept?: (event: React.KeyboardEvent<HTMLDivElement>) => boolean;
}

/**
 * Controlled inline-chip rich text input backed by canonical `[[kind:target|Label]]` strings.
 * Pasting ADI references (or typing a complete `[[...]]` token or choosing from the `[[` picker)
 * renders live highlighted pills inline while keeping the underlying draft and sent message plain canonical text.
 */
export function RichComposerInput({
  value,
  onChange,
  disabled,
  inputLabel,
  placeholder,
  ariaDescribedBy,
  className,
  sendOnEnter,
  onSubmitShortcut,
  source,
  onCaretChange,
  onKeyDownIntercept,
}: RichComposerInputProps) {
  const queryClient = useContext(QueryClientContext);
  const editorRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const lastSerializedRef = useRef<string | null>(null);
  const [refTrigger, setRefTrigger] = useState<ActiveRefTrigger | null>(null);
  const [refIndex, setRefIndex] = useState(0);
  const refCandidatesRef = useRef<RefPickerCandidate[]>([]);
  const [emojiTrigger, setEmojiTrigger] = useState<ActiveEmojiTrigger | null>(null);
  const [emojiIndex, setEmojiIndex] = useState(0);
  const [recentEmojiVersion, setRecentEmojiVersion] = useState(0);
  const dismissedEmojiKeyRef = useRef<string | null>(null);

  const emojiCandidates = useMemo(() => {
    if (!emojiTrigger) return [];
    const recentEmojis = loadRecentEmojis();
    return suggestEmojisForShortcode(emojiTrigger.query, { recentEmojis, limit: 10 });
  }, [emojiTrigger, recentEmojiVersion]);

  const handleCandidatesChange = useCallback((candidates: RefPickerCandidate[]) => {
    refCandidatesRef.current = candidates;
  }, []);

  const syncDomFromValue = useCallback((el: HTMLDivElement, nextValue: string) => {
    if (lastSerializedRef.current === nextValue) {
      el.dataset.empty = nextValue.length === 0 ? "true" : "false";
      return;
    }
    const current = serializeRichComposer(el);
    if (current === nextValue && lastSerializedRef.current !== null) {
      lastSerializedRef.current = nextValue;
      el.dataset.empty = nextValue.length === 0 ? "true" : "false";
      return;
    }
    const wasFocused = document.activeElement === el;
    el.replaceChildren(buildFragmentFromValue(el.ownerDocument, nextValue));
    el.dataset.empty = nextValue.length === 0 ? "true" : "false";
    lastSerializedRef.current = nextValue;
    setRefTrigger(null);
    setEmojiTrigger(null);
    if (wasFocused) {
      placeCaretAtEnd(el);
    }
  }, []);

  useLayoutEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    syncDomFromValue(el, value);
  }, [value, syncDomFromValue]);

  const refreshTriggers = useCallback(
    (el: HTMLDivElement) => {
      if (onCaretChange) {
        onCaretChange(getSerializedCaretOffset(el));
      }
      const nextRef = queryClient ? detectActiveRefTrigger(el) : null;
      setRefTrigger(nextRef);
      setRefIndex(0);

      if (nextRef) {
        setEmojiTrigger(null);
        dismissedEmojiKeyRef.current = null;
        return;
      }

      const nextEmoji = detectActiveEmojiTrigger(el);
      if (!nextEmoji) {
        dismissedEmojiKeyRef.current = null;
        setEmojiTrigger(null);
        return;
      }
      const nextKey = `${nextEmoji.startOffset}:${nextEmoji.query}`;
      if (dismissedEmojiKeyRef.current === nextKey) {
        setEmojiTrigger(null);
        return;
      }
      dismissedEmojiKeyRef.current = null;
      setEmojiTrigger((prev) => {
        if (!prev || prev.startOffset !== nextEmoji.startOffset || prev.query !== nextEmoji.query) {
          setEmojiIndex(0);
        }
        return nextEmoji;
      });
    },
    [onCaretChange, queryClient],
  );

  const emitChange = useCallback(
    (el: HTMLDivElement) => {
      const serialized = serializeRichComposer(el);
      lastSerializedRef.current = serialized;
      el.dataset.empty = serialized.length === 0 ? "true" : "false";
      onChange(serialized);
      refreshTriggers(el);
    },
    [onChange, refreshTriggers],
  );

  const applyRefCandidate = useCallback(
    (ref: AdiRef) => {
      const el = editorRef.current;
      const trigger = refTrigger;
      if (!el || !trigger || !el.contains(trigger.node)) {
        setRefTrigger(null);
        return;
      }
      const fullRef: AdiRef = trigger.embed ? { ...ref, embed: true } : ref;
      const rawToken = formatAdiRef(fullRef, { embed: trigger.embed });
      const text = trigger.node.nodeValue ?? "";
      const prefixText = text.slice(0, trigger.startOffset);
      const suffixText = text.slice(trigger.endOffset);
      const parent = trigger.node.parentNode;
      if (!parent) return;

      const chip = createChipElement(el.ownerDocument, fullRef, rawToken);
      const needsTrailingSpace = !suffixText || !/^\s/.test(suffixText);
      const afterNode = el.ownerDocument.createTextNode(
        needsTrailingSpace ? ` ${suffixText}` : suffixText,
      );

      if (prefixText) {
        parent.insertBefore(el.ownerDocument.createTextNode(prefixText), trigger.node);
      }
      parent.insertBefore(chip, trigger.node);
      parent.insertBefore(afterNode, trigger.node);
      parent.removeChild(trigger.node);

      const selection = window.getSelection();
      const nextRange = el.ownerDocument.createRange();
      nextRange.setStart(afterNode, needsTrailingSpace ? 1 : 0);
      nextRange.collapse(true);
      selection?.removeAllRanges();
      selection?.addRange(nextRange);

      setRefTrigger(null);
      setRefIndex(0);
      refCandidatesRef.current = [];
      el.focus({ preventScroll: true });
      emitChange(el);
    },
    [emitChange, refTrigger],
  );

  const applyEmojiCandidate = useCallback(
    (item: EmojiItem) => {
      const el = editorRef.current;
      const trigger = emojiTrigger;
      if (!el || !trigger || !el.contains(trigger.node)) {
        setEmojiTrigger(null);
        return;
      }
      const text = trigger.node.nodeValue ?? "";
      const prefixText = text.slice(0, trigger.startOffset);
      const suffixText = text.slice(trigger.endOffset);
      const needsTrailingSpace = !suffixText || !/^[\s.,!?;:)\]}]/.test(suffixText);
      const insertion = needsTrailingSpace ? `${item.emoji} ` : item.emoji;

      trigger.node.nodeValue = `${prefixText}${insertion}${suffixText}`;
      const caretPos = prefixText.length + insertion.length;
      const selection = window.getSelection();
      const nextRange = el.ownerDocument.createRange();
      nextRange.setStart(trigger.node, caretPos);
      nextRange.collapse(true);
      selection?.removeAllRanges();
      selection?.addRange(nextRange);

      recordRecentEmoji(item.emoji);
      setRecentEmojiVersion((v) => v + 1);
      dismissedEmojiKeyRef.current = null;
      setEmojiTrigger(null);
      setEmojiIndex(0);
      el.focus({ preventScroll: true });
      emitChange(el);
    },
    [emitChange, emojiTrigger],
  );

  const insertPlainOrRichText = useCallback(
    (el: HTMLDivElement, text: string, appendSpaceAfterSingleRef: boolean) => {
      const selection = window.getSelection();
      let range: Range;
      if (selection && selection.rangeCount > 0 && el.contains(selection.anchorNode)) {
        range = selection.getRangeAt(0);
      } else {
        range = el.ownerDocument.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
      }
      range.deleteContents();

      const matches = findAdiRefMatches(text);
      const fragment = buildFragmentFromValue(el.ownerDocument, text);
      let caretTarget: Node | null = fragment.lastChild;

      if (appendSpaceAfterSingleRef && matches.length === 1 && matches[0].raw === text.trim()) {
        const space = el.ownerDocument.createTextNode(" ");
        fragment.appendChild(space);
        caretTarget = space;
      }

      range.insertNode(fragment);
      if (caretTarget) {
        if (caretTarget.nodeType === 3) {
          const nextRange = el.ownerDocument.createRange();
          nextRange.setStart(caretTarget, caretTarget.nodeValue?.length ?? 0);
          nextRange.collapse(true);
          selection?.removeAllRanges();
          selection?.addRange(nextRange);
        } else {
          placeCaretAfter(caretTarget);
        }
      }
      emitChange(el);
    },
    [emitChange],
  );

  return (
    <>
      <div
        ref={editorRef}
        data-slot="chat-composer-input"
        data-rich-composer="true"
        data-empty={value.length === 0 ? "true" : "false"}
        data-placeholder={placeholder}
        role="textbox"
        aria-multiline="true"
        aria-label={inputLabel}
        aria-describedby={ariaDescribedBy || undefined}
        aria-disabled={disabled || undefined}
        contentEditable={!disabled}
        suppressContentEditableWarning
        tabIndex={disabled ? -1 : 0}
        className={cn(
          "composer-rich-input overflow-y-auto",
          className,
          disabled && "pointer-events-none cursor-not-allowed opacity-50",
        )}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false;
          const el = event.currentTarget;
          upgradeCompletedTokenBeforeCaret(el);
          if (upgradeCompletedEmojiShortcodeBeforeCaret(el)) {
            setRecentEmojiVersion((v) => v + 1);
          }
          emitChange(el);
        }}
        onInput={(event) => {
          const el = event.currentTarget;
          if (!composingRef.current) {
            upgradeCompletedTokenBeforeCaret(el);
            if (upgradeCompletedEmojiShortcodeBeforeCaret(el)) {
              setRecentEmojiVersion((v) => v + 1);
            }
          }
          emitChange(el);
        }}
        onKeyUp={(event) => {
          if (
            event.key === "ArrowLeft" ||
            event.key === "ArrowRight" ||
            event.key === "Home" ||
            event.key === "End"
          ) {
            refreshTriggers(event.currentTarget);
          }
        }}
        onBlur={() => {
          setRefTrigger(null);
          setEmojiTrigger(null);
        }}
        onClick={(event) => {
          if (disabled) return;
          const target = event.target as HTMLElement | null;
          const removeBtn = target?.closest<HTMLElement>("[data-adi-remove='true']");
          if (!removeBtn) {
            refreshTriggers(event.currentTarget);
            return;
          }
          const chip = removeBtn.closest<HTMLSpanElement>("[data-adi-chip='true']");
          if (!chip || !event.currentTarget.contains(chip)) return;
          event.preventDefault();
          event.stopPropagation();
          const el = event.currentTarget;
          const nextSibling = chip.nextSibling;
          const prevSibling = chip.previousSibling;
          chip.remove();
          el.focus({ preventScroll: true });
          if (nextSibling && nextSibling.nodeType === 3) {
            const range = el.ownerDocument.createRange();
            range.setStart(nextSibling, 0);
            range.collapse(true);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
          } else if (prevSibling) {
            placeCaretAfter(prevSibling);
          }
          emitChange(el);
        }}
        onPaste={(event) => {
          if (disabled) return;
          // Let ChatComposer's form-level handler attach pasted image/file binaries.
          if (event.clipboardData.files.length > 0) return;

          const extracted = extractPastedAdiText(event.clipboardData);
          if (!extracted) return;
          event.preventDefault();
          insertPlainOrRichText(event.currentTarget, extracted.text, extracted.hasSingleRef);
        }}
        onCopy={(event) => {
          const selection = window.getSelection();
          if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
          const range = selection.getRangeAt(0);
          if (!event.currentTarget.contains(range.commonAncestorContainer)) return;

          const temp = event.currentTarget.ownerDocument.createElement("div");
          temp.appendChild(range.cloneContents());
          const serialized = serializeRichComposer(temp);
          if (!serialized) return;

          event.preventDefault();
          event.clipboardData.setData("text/plain", serialized);
          const singleRef = parseAdiRefToken(serialized);
          if (singleRef) {
            event.clipboardData.setData(
              "text/html",
              buildAdiRefClipboardHtml(singleRef, serialized),
            );
            try {
              event.clipboardData.setData(ADI_REF_MIME, JSON.stringify(singleRef));
            } catch {
              /* Ignore custom MIME restrictions. */
            }
          }
        }}
        onCut={(event) => {
          if (disabled) return;
          const selection = window.getSelection();
          if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
          const range = selection.getRangeAt(0);
          if (!event.currentTarget.contains(range.commonAncestorContainer)) return;

          const temp = event.currentTarget.ownerDocument.createElement("div");
          temp.appendChild(range.cloneContents());
          const serialized = serializeRichComposer(temp);
          if (!serialized) return;

          event.preventDefault();
          event.clipboardData.setData("text/plain", serialized);
          const singleRef = parseAdiRefToken(serialized);
          if (singleRef) {
            event.clipboardData.setData(
              "text/html",
              buildAdiRefClipboardHtml(singleRef, serialized),
            );
            try {
              event.clipboardData.setData(ADI_REF_MIME, JSON.stringify(singleRef));
            } catch {
              /* Ignore custom MIME restrictions. */
            }
          }
          range.deleteContents();
          emitChange(event.currentTarget);
        }}
        onKeyDown={(event) => {
          if (disabled) return;
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;

          if (refTrigger && refCandidatesRef.current.length > 0) {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setRefIndex((idx) => (idx + 1) % refCandidatesRef.current.length);
              return;
            }
            if (event.key === "ArrowUp") {
              event.preventDefault();
              setRefIndex(
                (idx) =>
                  (idx - 1 + refCandidatesRef.current.length) % refCandidatesRef.current.length,
              );
              return;
            }
            if (event.key === "Enter" || event.key === "Tab") {
              event.preventDefault();
              const chosen =
                refCandidatesRef.current[Math.min(refIndex, refCandidatesRef.current.length - 1)];
              if (chosen) applyRefCandidate(chosen.ref);
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              setRefTrigger(null);
              return;
            }
          }

          if (emojiTrigger && emojiCandidates.length > 0) {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setEmojiIndex((idx) => (idx + 1) % emojiCandidates.length);
              return;
            }
            if (event.key === "ArrowUp") {
              event.preventDefault();
              setEmojiIndex((idx) => (idx - 1 + emojiCandidates.length) % emojiCandidates.length);
              return;
            }
            if (event.key === "Enter" || event.key === "Tab") {
              event.preventDefault();
              const chosen = emojiCandidates[Math.min(emojiIndex, emojiCandidates.length - 1)];
              if (chosen) applyEmojiCandidate(chosen);
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              dismissedEmojiKeyRef.current = `${emojiTrigger.startOffset}:${emojiTrigger.query}`;
              setEmojiTrigger(null);
              return;
            }
          }

          if (onKeyDownIntercept?.(event)) return;

          if (event.key === "Backspace" || event.key === "Delete") {
            const chip = findAdjacentChip(
              event.currentTarget,
              event.key === "Backspace" ? "backward" : "forward",
            );
            if (chip) {
              event.preventDefault();
              chip.remove();
              emitChange(event.currentTarget);
              return;
            }
          }

          if (event.key === "Enter") {
            const isPlainEnter =
              !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
            if (sendOnEnter && isPlainEnter) {
              event.preventDefault();
              onSubmitShortcut();
              return;
            }
            event.preventDefault();
            const el = event.currentTarget;
            const selection = window.getSelection();
            if (selection && selection.rangeCount > 0 && el.contains(selection.anchorNode)) {
              const range = selection.getRangeAt(0);
              range.deleteContents();
              const br = el.ownerDocument.createElement("br");
              range.insertNode(br);
              // If inserting a trailing break at the end of the editor, ensure a sentinel <br>
              // exists so the caret visibly advances onto the new empty line.
              if (!br.nextSibling) {
                const sentinel = el.ownerDocument.createElement("br");
                sentinel.dataset.adiSentinel = "true";
                br.after(sentinel);
              }
              placeCaretAfter(br);
              emitChange(el);
            }
          }
        }}
      />
      {refTrigger && queryClient ? (
        <RefAutocompletePopover
          trigger={refTrigger}
          source={source}
          activeIndex={refIndex}
          onActiveIndexChange={setRefIndex}
          onCandidatesChange={handleCandidatesChange}
          onPick={applyRefCandidate}
        />
      ) : null}
      {!refTrigger && emojiTrigger && emojiCandidates.length > 0 ? (
        <EmojiAutocompletePopover
          trigger={emojiTrigger}
          candidates={emojiCandidates}
          activeIndex={emojiIndex}
          onActiveIndexChange={setEmojiIndex}
          onPick={applyEmojiCandidate}
        />
      ) : null}
    </>
  );
}
