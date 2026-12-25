import { extractElementMeta } from "./selector";
import type { CaptureRect, ElementMeta } from "./types";

export interface PickerResult {
  rect: CaptureRect;
  meta: ElementMeta;
  element: Element | null;
}

export interface PickerSession {
  cancel(): void;
}

/**
 * Interactive element and region picker rendered inside an isolated ShadowRoot.
 *
 * Interactions:
 * - Move mouse: highlights the element under the cursor (clipped to the visible viewport).
 * - ArrowUp / ArrowDown: step up to the parent element or back down the previous child chain.
 * - Shift + Drag: draw a freehand capture rectangle across multiple elements.
 * - Click or Enter: confirm selection, hide the overlay for two animation frames so the capture
 *   contains only the real page pixels, then resolve with viewport coordinates and element meta.
 * - Escape: cancel cleanly with no leftover listeners or DOM nodes.
 */
export function startElementPicker(
  shadow: ShadowRoot,
  hostEl: HTMLElement,
  onPick: (result: PickerResult) => void,
  onCancel: () => void,
): PickerSession {
  const layer = document.createElement("div");
  layer.className = "picker-layer";

  const box = document.createElement("div");
  box.className = "picker-box";

  const badge = document.createElement("div");
  badge.className = "picker-badge";
  const badgeTag = document.createElement("span");
  badgeTag.className = "tag";
  const badgeDims = document.createElement("span");
  badgeDims.className = "dims";
  badge.append(badgeTag, badgeDims);

  const bar = document.createElement("div");
  bar.className = "picker-bar";
  bar.innerHTML = `
    <strong>Select element</strong>
    <span class="picker-sep"></span>
    <span><kbd>Click</kbd> capture</span>
    <span><kbd>↑</kbd><kbd>↓</kbd> parent/child</span>
    <span><kbd>Shift+Drag</kbd> area</span>
    <span><kbd>Esc</kbd> cancel</span>
  `;
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn quiet";
  cancelBtn.textContent = "Cancel";
  bar.appendChild(cancelBtn);

  layer.append(box, badge);
  shadow.append(layer, bar);

  let active = true;
  let hoveredEl: Element | null = null;
  const childHistory: Element[] = [];

  // Freehand region drag state (active when Shift is held on mousedown).
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragRect: { x: number; y: number; width: number; height: number } | null = null;

  function clampToViewport(raw: { left: number; top: number; width: number; height: number }) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(0, Math.min(vw, raw.left));
    const top = Math.max(0, Math.min(vh, raw.top));
    const right = Math.max(left, Math.min(vw, raw.left + raw.width));
    const bottom = Math.max(top, Math.min(vh, raw.top + raw.height));
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  function renderHighlight(
    rect: { x: number; y: number; width: number; height: number },
    label: string,
  ) {
    if (rect.width < 2 || rect.height < 2) {
      box.style.display = "none";
      badge.style.display = "none";
      return;
    }

    box.style.display = "block";
    box.style.left = `${rect.x}px`;
    box.style.top = `${rect.y}px`;
    box.style.width = `${rect.width}px`;
    box.style.height = `${rect.height}px`;

    badgeTag.textContent = label;
    badgeDims.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
    badge.style.display = "flex";

    const badgeHeight = 28;
    const preferTop = rect.y - badgeHeight - 8;
    const top =
      preferTop >= 8
        ? preferTop
        : Math.min(window.innerHeight - badgeHeight - 64, rect.y + rect.height + 8);
    const left = Math.max(8, Math.min(window.innerWidth - 280, rect.x));
    badge.style.left = `${left}px`;
    badge.style.top = `${Math.max(8, top)}px`;
  }

  function highlightElement(el: Element | null) {
    hoveredEl = el;
    if (!el) {
      box.style.display = "none";
      badge.style.display = "none";
      return;
    }
    const domRect = el.getBoundingClientRect();
    const clamped = clampToViewport(domRect);
    const meta = extractElementMeta(el, clamped.width, clamped.height);
    renderHighlight(clamped, meta.tagLabel);
  }

  function elementAtPoint(x: number, y: number): Element | null {
    const prev = hostEl.style.pointerEvents;
    hostEl.style.pointerEvents = "none";
    const candidates = document.elementsFromPoint(x, y);
    hostEl.style.pointerEvents = prev;
    for (const el of candidates) {
      if (el === hostEl || hostEl.contains(el)) continue;
      return el;
    }
    return null;
  }

  function isInBar(event: Event): boolean {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    return path.includes(bar);
  }

  function cleanup() {
    if (!active) return;
    active = false;
    window.removeEventListener("mousemove", onMouseMove, true);
    window.removeEventListener("mousedown", onMouseDown, true);
    window.removeEventListener("mouseup", onMouseUp, true);
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("scroll", onViewportChange, true);
    window.removeEventListener("resize", onViewportChange, true);
    layer.remove();
    bar.remove();
  }

  function confirmCapture(
    rect: { x: number; y: number; width: number; height: number },
    meta: ElementMeta,
    element: Element | null,
  ) {
    if (rect.width < 2 || rect.height < 2) return;
    cleanup();
    // Wait two animation frames so the highlight box and dim mask fully repaint away before
    // `captureVisibleTab` / `WKWebView.takeSnapshot` grabs the pixels.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        onPick({
          rect: {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            devicePixelRatio: window.devicePixelRatio || 1,
          },
          meta,
          element,
        });
      });
    });
  }

  function onMouseMove(event: MouseEvent) {
    if (!active) return;
    if (dragging) {
      event.preventDefault();
      event.stopPropagation();
      const x = Math.min(dragStartX, event.clientX);
      const y = Math.min(dragStartY, event.clientY);
      const width = Math.abs(event.clientX - dragStartX);
      const height = Math.abs(event.clientY - dragStartY);
      dragRect = clampToViewport({ left: x, top: y, width, height });
      renderHighlight(dragRect, "Selected area");
      return;
    }
    if (isInBar(event)) return;
    const el = elementAtPoint(event.clientX, event.clientY);
    if (el && el !== hoveredEl) {
      childHistory.length = 0;
      highlightElement(el);
    }
  }

  function onMouseDown(event: MouseEvent) {
    if (!active || isInBar(event)) return;
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.shiftKey) {
      dragging = true;
      dragStartX = event.clientX;
      dragStartY = event.clientY;
      dragRect = { x: dragStartX, y: dragStartY, width: 0, height: 0 };
      renderHighlight(dragRect, "Selected area");
    }
  }

  function onMouseUp(event: MouseEvent) {
    if (!active || !dragging) return;
    event.preventDefault();
    event.stopPropagation();
    dragging = false;
    const finalRect = dragRect;
    dragRect = null;
    if (finalRect && finalRect.width >= 6 && finalRect.height >= 6) {
      confirmCapture(
        finalRect,
        {
          url: window.location.href,
          pageTitle: document.title.trim(),
          selector: "region",
          tagLabel: "area",
          width: Math.round(finalRect.width),
          height: Math.round(finalRect.height),
        },
        null,
      );
    }
  }

  function onClick(event: MouseEvent) {
    if (!active || isInBar(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (dragging) return;
    const target = hoveredEl ?? elementAtPoint(event.clientX, event.clientY);
    if (!target) return;
    const clamped = clampToViewport(target.getBoundingClientRect());
    const meta = extractElementMeta(target, clamped.width, clamped.height);
    confirmCapture(clamped, meta, target);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (!active) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cleanup();
      onCancel();
      return;
    }
    if (event.key === "ArrowUp" && hoveredEl?.parentElement) {
      event.preventDefault();
      event.stopPropagation();
      if (hoveredEl.parentElement.tagName.toLowerCase() !== "html") {
        childHistory.push(hoveredEl);
        highlightElement(hoveredEl.parentElement);
      }
      return;
    }
    if (event.key === "ArrowDown" && childHistory.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      const child = childHistory.pop() ?? null;
      if (child) highlightElement(child);
      return;
    }
    if (event.key === "Enter" && hoveredEl) {
      event.preventDefault();
      event.stopPropagation();
      const clamped = clampToViewport(hoveredEl.getBoundingClientRect());
      const meta = extractElementMeta(hoveredEl, clamped.width, clamped.height);
      confirmCapture(clamped, meta, hoveredEl);
    }
  }

  function onViewportChange() {
    if (!active || dragging || !hoveredEl) return;
    highlightElement(hoveredEl);
  }

  cancelBtn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    cleanup();
    onCancel();
  });

  window.addEventListener("mousemove", onMouseMove, true);
  window.addEventListener("mousedown", onMouseDown, true);
  window.addEventListener("mouseup", onMouseUp, true);
  window.addEventListener("click", onClick, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("scroll", onViewportChange, true);
  window.addEventListener("resize", onViewportChange, true);

  return {
    cancel() {
      cleanup();
    },
  };
}
