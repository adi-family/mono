import { useCallback, useLayoutEffect, useRef } from "react";

import { cn } from "@design-system/ui";

import {
  ADI_REF_MIME,
  buildAdiRefClipboardHtml,
  describeAdiRef,
  extractPastedAdiText,
  findAdiRefMatches,
  parseAdiRefToken,
  type AdiRef,
  type AdiRefKind,
} from "../lib/adi-refs";

const ICON_SVG_BY_KIND: Record<AdiRefKind, string> = {
  chat: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" class="size-2.75" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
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

function createChipElement(doc: Document, ref: AdiRef, rawToken: string): HTMLSpanElement {
  const display = describeAdiRef(ref);
  const chip = doc.createElement("span");
  chip.contentEditable = "false";
  chip.dataset.adiChip = "true";
  chip.dataset.adiToken = rawToken;
  chip.dataset.resourceKind = display.kind;
  chip.className = `resource-label resource-label--${display.kind} composer-chip`;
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
  /** Return `true` to handle a key event before RichComposerInput's own shortcuts (e.g. @mention menu). */
  onKeyDownIntercept?: (event: React.KeyboardEvent<HTMLDivElement>) => boolean;
}

/**
 * Controlled inline-chip rich text input backed by canonical `[[kind:target|Label]]` strings.
 * Pasting ADI references (or typing a complete `[[...]]` token) renders live highlighted pills
 * inline while keeping the underlying draft and sent message plain canonical text.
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
  onKeyDownIntercept,
}: RichComposerInputProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const lastSerializedRef = useRef<string | null>(null);

  const syncDomFromValue = useCallback((el: HTMLDivElement, nextValue: string) => {
    const current = serializeRichComposer(el);
    if (current === nextValue && lastSerializedRef.current !== null) {
      el.dataset.empty = nextValue.length === 0 ? "true" : "false";
      return;
    }
    const wasFocused = document.activeElement === el;
    el.replaceChildren(buildFragmentFromValue(el.ownerDocument, nextValue));
    el.dataset.empty = nextValue.length === 0 ? "true" : "false";
    lastSerializedRef.current = nextValue;
    if (wasFocused && nextValue.length > 0) {
      placeCaretAtEnd(el);
    }
  }, []);

  useLayoutEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    syncDomFromValue(el, value);
  }, [value, syncDomFromValue]);

  const emitChange = useCallback(
    (el: HTMLDivElement) => {
      const serialized = serializeRichComposer(el);
      lastSerializedRef.current = serialized;
      el.dataset.empty = serialized.length === 0 ? "true" : "false";
      onChange(serialized);
    },
    [onChange],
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
        emitChange(el);
      }}
      onInput={(event) => {
        const el = event.currentTarget;
        if (!composingRef.current) {
          upgradeCompletedTokenBeforeCaret(el);
        }
        emitChange(el);
      }}
      onClick={(event) => {
        if (disabled) return;
        const target = event.target as HTMLElement | null;
        const removeBtn = target?.closest<HTMLElement>("[data-adi-remove='true']");
        if (!removeBtn) return;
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
          event.clipboardData.setData("text/html", buildAdiRefClipboardHtml(singleRef, serialized));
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
          event.clipboardData.setData("text/html", buildAdiRefClipboardHtml(singleRef, serialized));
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
          const isPlainEnter = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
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
  );
}
