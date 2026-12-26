import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "audio[controls]",
  "video[controls]",
  "[contenteditable]:not([contenteditable='false'])",
  "details > summary:first-of-type",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function isElementHidden(el: HTMLElement): boolean {
  if (el.hidden) return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (el.closest?.("[hidden], [inert], [aria-hidden='true']")) return true;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return true;
    } catch {
      // Ignore synthetic test DOMs where getComputedStyle is unavailable.
    }
  }
  return false;
}

/** Return all keyboard-focusable elements within `container` in DOM tab order. */
export function getFocusableElements(container: ParentNode | null | undefined): HTMLElement[] {
  if (!container || typeof container.querySelectorAll !== "function") return [];
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => {
    if (el.tabIndex < 0) return false;
    if ("disabled" in el && (el as HTMLButtonElement).disabled) return false;
    return !isElementHidden(el);
  });
}

/** Whether the active primary pointer is touch/coarse (where auto-focusing inputs pops a keyboard). */
export function isLikelyTouchDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
}

/** Call `.focus()` if supported by the target element (safe in lightweight test DOMs). */
function safeFocus(el: HTMLElement | null | undefined, preventScroll = true): void {
  if (el && typeof el.focus === "function") {
    el.focus({ preventScroll });
  }
}

/** Safely narrow an unknown value to an `HTMLElement` (tolerates minimal test DOMs). */
export function isHtmlElement(node: unknown): node is HTMLElement {
  if (!node || typeof node !== "object") return false;
  if (typeof HTMLElement !== "undefined") return node instanceof HTMLElement;
  return "focus" in node && typeof (node as HTMLElement).focus === "function";
}

/** Schedule a focus update on the next animation frame, falling back to immediate execution in test DOMs. */
export function scheduleFocusFrame(callback: () => void): () => void {
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    const id = window.requestAnimationFrame(callback);
    return () => {
      if (typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(id);
      }
    };
  }
  callback();
  return () => {};
}

/** Whether `element` is an interactive text-entry control. */
export function isEditableElement(element: Element | null | undefined): boolean {
  if (!isHtmlElement(element)) return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/**
 * Whether it is safe to auto-focus a chat composer without interrupting an open dialog/menu
 * or another active text-entry input (such as sidebar search or inline rename).
 */
export function shouldAutoFocusComposer(composerContainer: ParentNode | null | undefined): boolean {
  if (typeof document === "undefined") return false;
  const current = document.activeElement;
  if (!isHtmlElement(current)) return true;
  if (current.closest?.('[role="dialog"], [role="menu"]')) return false;
  if (isEditableElement(current) && !composerContainer?.contains?.(current)) return false;
  return true;
}

/**
 * Focus the chat composer input inside `container` (supports both `<textarea>` and
 * `contentEditable` `RichComposerInput`), optionally placing the caret at the end.
 */
export function focusComposerInput(
  container: ParentNode | null | undefined,
  opts?: { toEnd?: boolean; force?: boolean; preventScroll?: boolean },
): boolean {
  if (!container) return false;
  if (!opts?.force && isLikelyTouchDevice()) return false;
  const input = container.querySelector<HTMLElement>("[data-slot=chat-composer-input]");
  if (!input) return false;
  if ("disabled" in input && (input as HTMLTextAreaElement).disabled) return false;
  if (input.getAttribute("aria-disabled") === "true") return false;
  if (input.tabIndex < 0) return false;

  safeFocus(input, opts?.preventScroll ?? true);

  if (opts?.toEnd) {
    const isTextControl =
      (typeof HTMLTextAreaElement !== "undefined" && input instanceof HTMLTextAreaElement) ||
      (typeof HTMLInputElement !== "undefined" && input instanceof HTMLInputElement) ||
      input.tagName === "TEXTAREA" ||
      input.tagName === "INPUT";
    if (isTextControl && typeof (input as HTMLTextAreaElement).setSelectionRange === "function") {
      const textEl = input as HTMLTextAreaElement;
      const len = textEl.value.length;
      textEl.setSelectionRange(len, len);
    } else if (input.isContentEditable && typeof window !== "undefined") {
      const selection = window.getSelection?.();
      if (selection && input.ownerDocument?.createRange) {
        const range = input.ownerDocument.createRange();
        range.selectNodeContents(input);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
  }
  return true;
}

export interface UseFocusTrapOptions {
  /** Element to focus first when activated (falls back to first focusable element). */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Whether to restore focus to the previously focused element on close (default `true`). */
  restoreFocus?: boolean;
  /** Optional explicit element to restore focus to instead of the previously active element. */
  restoreFocusTo?: RefObject<HTMLElement | null>;
  /** Optional callback to decide whether focus should be restored when closing. */
  shouldRestoreFocus?: () => boolean;
}

/**
 * Trap keyboard `Tab` / `Shift+Tab` focus inside `containerRef` while `active` is true, move
 * focus into the container on open, and restore focus to the trigger element on close.
 */
export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  active: boolean,
  options?: UseFocusTrapOptions,
): void {
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    if (!active) return;

    const prev =
      typeof document !== "undefined" && isHtmlElement(document.activeElement)
        ? document.activeElement
        : null;
    previousFocusRef.current = prev;

    const focusInitial = () => {
      const container = containerRef.current;
      if (!container) return;
      const explicit = optionsRef.current?.initialFocusRef?.current;
      if (explicit && container.contains?.(explicit) && !isElementHidden(explicit)) {
        safeFocus(explicit);
        return;
      }
      // If focus is already inside the container (e.g. via autoFocus), keep it there.
      if (
        typeof document !== "undefined" &&
        document.activeElement &&
        container.contains?.(document.activeElement)
      ) {
        return;
      }
      const focusables = getFocusableElements(container);
      if (focusables.length > 0) {
        safeFocus(focusables[0]);
      } else {
        if (container.tabIndex < 0 && !container.hasAttribute?.("tabindex")) {
          container.tabIndex = -1;
        }
        safeFocus(container);
      }
    };

    const cancelFrame = scheduleFocusFrame(focusInitial);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.defaultPrevented) return;
      const container = containerRef.current;
      if (!container) return;
      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        event.preventDefault();
        safeFocus(container);
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const current = isHtmlElement(document.activeElement) ? document.activeElement : null;
      const inside = Boolean(current && container.contains?.(current));

      if (!inside) {
        event.preventDefault();
        safeFocus(event.shiftKey ? last : first);
      } else if (event.shiftKey && (current === first || current === container)) {
        event.preventDefault();
        safeFocus(last);
      } else if (!event.shiftKey && current === last) {
        event.preventDefault();
        safeFocus(first);
      }
    };

    const doc = typeof document !== "undefined" ? document : null;
    doc?.addEventListener?.("keydown", onKeyDown);
    return () => {
      cancelFrame();
      doc?.removeEventListener?.("keydown", onKeyDown);

      const opts = optionsRef.current;
      const allowRestore = (opts?.restoreFocus ?? true) && (opts?.shouldRestoreFocus?.() ?? true);
      if (!allowRestore) return;

      const target = opts?.restoreFocusTo?.current ?? previousFocusRef.current;
      if (target && target.isConnected) {
        // Don't rip focus away if another dialog/modal is already active and holds focus.
        const activeNow =
          typeof document !== "undefined" && isHtmlElement(document.activeElement)
            ? document.activeElement
            : null;
        const container = containerRef.current;
        const focusInsideAnotherDialog = Boolean(
          activeNow &&
          activeNow !== document.body &&
          (!container || !container.contains?.(activeNow)) &&
          activeNow.closest?.('[role="dialog"], [role="menu"]'),
        );
        if (!focusInsideAnotherDialog) {
          safeFocus(target);
        }
      }
    };
  }, [active, containerRef]);
}

/**
 * Handle WAI-ARIA roving focus navigation (`ArrowLeft`/`ArrowRight` or `ArrowUp`/`ArrowDown`
 * plus `Home`/`End`) across a list of focusable elements.
 */
export function handleRovingFocusKeyDown(
  event: KeyboardEvent | ReactKeyboardEvent,
  items: readonly HTMLElement[],
  opts?: {
    orientation?: "horizontal" | "vertical" | "both";
    loop?: boolean;
    onSelectIndex?: (index: number) => void;
  },
): boolean {
  if (items.length === 0) return false;
  const orientation = opts?.orientation ?? "horizontal";
  const loop = opts?.loop ?? true;
  const prevKeys =
    orientation === "vertical"
      ? ["ArrowUp"]
      : orientation === "both"
        ? ["ArrowLeft", "ArrowUp"]
        : ["ArrowLeft"];
  const nextKeys =
    orientation === "vertical"
      ? ["ArrowDown"]
      : orientation === "both"
        ? ["ArrowRight", "ArrowDown"]
        : ["ArrowRight"];

  let nextIndex: number | null = null;
  const current =
    typeof document !== "undefined" && isHtmlElement(document.activeElement)
      ? items.indexOf(document.activeElement)
      : -1;

  if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = items.length - 1;
  } else if (prevKeys.includes(event.key)) {
    if (current < 0) nextIndex = items.length - 1;
    else if (current > 0) nextIndex = current - 1;
    else if (loop) nextIndex = items.length - 1;
  } else if (nextKeys.includes(event.key)) {
    if (current < 0) nextIndex = 0;
    else if (current < items.length - 1) nextIndex = current + 1;
    else if (loop) nextIndex = 0;
  }

  if (nextIndex === null) return false;
  event.preventDefault();
  const target = items[nextIndex];
  if (target) {
    safeFocus(target);
    opts?.onSelectIndex?.(nextIndex);
  }
  return true;
}
