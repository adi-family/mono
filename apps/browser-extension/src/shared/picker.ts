import { iconSvg } from "./icons";
import { extractElementMeta } from "./selector";
import type { CaptureRect, ElementMeta, PickerMode } from "./types";

export const MIN_AREA_DRAG_PX = 6;

export interface ViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PickerResult {
  rect: CaptureRect;
  meta: ElementMeta;
  element: Element | null;
  mode: PickerMode;
}

export interface PickerOptions {
  initialMode?: PickerMode;
}

export interface PickerSession {
  cancel(): void;
  setMode(mode: PickerMode): void;
  getMode(): PickerMode;
}

export function clampRectToViewport(
  raw: { left: number; top: number; width: number; height: number },
  viewportWidth: number,
  viewportHeight: number,
): ViewportRect {
  const vw = Math.max(0, viewportWidth);
  const vh = Math.max(0, viewportHeight);
  const left = Math.max(0, Math.min(vw, raw.left));
  const top = Math.max(0, Math.min(vh, raw.top));
  const right = Math.max(left, Math.min(vw, raw.left + raw.width));
  const bottom = Math.max(top, Math.min(vh, raw.top + raw.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function computeDragRect(
  startX: number,
  startY: number,
  currentX: number,
  currentY: number,
  viewportWidth: number,
  viewportHeight: number,
): ViewportRect {
  return clampRectToViewport(
    {
      left: Math.min(startX, currentX),
      top: Math.min(startY, currentY),
      width: Math.abs(currentX - startX),
      height: Math.abs(currentY - startY),
    },
    viewportWidth,
    viewportHeight,
  );
}

export function buildAreaMeta(
  rect: { width: number; height: number },
  url: string,
  pageTitle: string,
): ElementMeta {
  return {
    url,
    pageTitle: pageTitle.trim(),
    selector: "area",
    tagLabel: "area",
    kind: "area",
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/**
 * Interactive element and area picker rendered inside an isolated ShadowRoot.
 *
 * Modes:
 * - **Element** (`"element"`): hover highlights the DOM element under the cursor; `↑`/`↓` steps
 *   to parent/child; click or Enter captures the element; dragging (> 6px, with or without Shift)
 *   seamlessly captures a freehand rectangular portion of the page.
 * - **Area** (`"area"`): full-viewport crosshair dim overlay; drag any rectangle to capture that
 *   portion of the webpage immediately.
 * - Press `Tab` (or click the segmented mode switcher in the bar) to switch between Element and
 *   Area at any time; `Esc` cancels cleanly with no leftover listeners or DOM nodes.
 */
export function startElementPicker(
  shadow: ShadowRoot,
  hostEl: HTMLElement,
  onPick: (result: PickerResult) => void,
  onCancel: () => void,
  options?: PickerOptions,
): PickerSession {
  const layer = document.createElement("div");
  layer.className = "picker-layer";

  const scrim = document.createElement("div");
  scrim.className = "picker-scrim";

  const guideX = document.createElement("div");
  guideX.className = "picker-guide-x";

  const guideY = document.createElement("div");
  guideY.className = "picker-guide-y";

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

  const modeSwitch = document.createElement("div");
  modeSwitch.className = "picker-mode";
  modeSwitch.setAttribute("role", "tablist");
  modeSwitch.setAttribute("aria-label", "Capture mode");

  const elementModeBtn = document.createElement("button");
  elementModeBtn.type = "button";
  elementModeBtn.className = "picker-mode-btn";
  elementModeBtn.setAttribute("role", "tab");
  elementModeBtn.setAttribute("data-mode", "element");
  elementModeBtn.innerHTML = `${iconSvg("square-dashed-mouse-pointer", 14)}<span>Element</span>`;

  const areaModeBtn = document.createElement("button");
  areaModeBtn.type = "button";
  areaModeBtn.className = "picker-mode-btn";
  areaModeBtn.setAttribute("role", "tab");
  areaModeBtn.setAttribute("data-mode", "area");
  areaModeBtn.innerHTML = `${iconSvg("crop", 14)}<span>Area</span>`;

  modeSwitch.append(elementModeBtn, areaModeBtn);

  const sep = document.createElement("span");
  sep.className = "picker-sep";

  const hints = document.createElement("span");
  hints.className = "picker-hints";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn quiet";
  cancelBtn.textContent = "Cancel";

  bar.append(modeSwitch, sep, hints, cancelBtn);
  layer.append(scrim, guideX, guideY, box, badge);
  shadow.append(layer, bar);

  let active = true;
  let mode: PickerMode = options?.initialMode === "area" ? "area" : "element";
  let hoveredEl: Element | null = null;
  const childHistory: Element[] = [];
  let lastPointerX: number | null = null;
  let lastPointerY: number | null = null;

  // Pointer drag state (works directly in Area mode, and via drag or Shift+Drag in Element mode).
  let pointerDown = false;
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragRect: ViewportRect | null = null;
  let suppressNextClick = false;

  function clampToViewport(raw: { left: number; top: number; width: number; height: number }) {
    return clampRectToViewport(raw, window.innerWidth, window.innerHeight);
  }

  function syncLayerInteractivity() {
    const capturePointer = mode === "area" || dragging;
    hostEl.style.pointerEvents = capturePointer ? "auto" : "none";
    layer.classList.toggle("area-mode", capturePointer);
  }

  function hideGuides() {
    guideX.style.display = "none";
    guideY.style.display = "none";
  }

  function showGuides(x: number, y: number) {
    guideX.style.top = `${y}px`;
    guideY.style.left = `${x}px`;
    guideX.style.display = "block";
    guideY.style.display = "block";
  }

  function renderHighlight(rect: ViewportRect, label: string, isArea = false) {
    if (rect.width < 2 || rect.height < 2) {
      box.style.display = "none";
      badge.style.display = "none";
      scrim.style.display = mode === "area" ? "block" : "none";
      return;
    }

    // Once the cutout box is visible, its 99999px box-shadow provides the viewport dim so we hide
    // the flat scrim to avoid double-darkening the page.
    scrim.style.display = "none";

    box.style.display = "block";
    box.style.left = `${rect.x}px`;
    box.style.top = `${rect.y}px`;
    box.style.width = `${rect.width}px`;
    box.style.height = `${rect.height}px`;

    badgeTag.textContent = label;
    badgeTag.classList.toggle("is-area", isArea);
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
    renderHighlight(clamped, meta.tagLabel, false);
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

  function renderModeBar() {
    const isArea = mode === "area";
    elementModeBtn.setAttribute("aria-selected", String(!isArea));
    areaModeBtn.setAttribute("aria-selected", String(isArea));
    hints.innerHTML = isArea
      ? `
        <span><kbd>Drag</kbd> select area</span>
        <span><kbd>Tab</kbd> switch</span>
        <span><kbd>Esc</kbd> cancel</span>
      `
      : `
        <span><kbd>Click</kbd> element</span>
        <span><kbd>Drag</kbd> area</span>
        <span><kbd>↑</kbd><kbd>↓</kbd> parent/child</span>
        <span><kbd>Tab</kbd> switch</span>
        <span><kbd>Esc</kbd> cancel</span>
      `;
  }

  function setMode(nextMode: PickerMode) {
    if (!active) return;
    mode = nextMode;
    pointerDown = false;
    dragging = false;
    dragRect = null;
    childHistory.length = 0;
    renderModeBar();
    syncLayerInteractivity();

    if (mode === "area") {
      hoveredEl = null;
      box.style.display = "none";
      badge.style.display = "none";
      scrim.style.display = "block";
      if (lastPointerX !== null && lastPointerY !== null) {
        showGuides(lastPointerX, lastPointerY);
      } else {
        hideGuides();
      }
    } else {
      scrim.style.display = "none";
      hideGuides();
      if (lastPointerX !== null && lastPointerY !== null) {
        highlightElement(elementAtPoint(lastPointerX, lastPointerY));
      } else {
        highlightElement(null);
      }
    }
  }

  // Swallow the single synthetic `click` event emitted right after a drag ends on the same element
  // so finishing an area capture inside a link or button never activates the host page.
  function swallowTrailingClick() {
    const handler = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      window.removeEventListener("click", handler, true);
    };
    window.addEventListener("click", handler, true);
    setTimeout(() => {
      window.removeEventListener("click", handler, true);
    }, 150);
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
    window.removeEventListener("blur", onWindowBlur, true);
    document.documentElement.removeEventListener("mouseleave", onMouseLeave);
    hostEl.style.pointerEvents = "none";
    layer.remove();
    bar.remove();
  }

  function confirmCapture(
    rect: ViewportRect,
    meta: ElementMeta,
    element: Element | null,
    capturedMode: PickerMode,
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
          mode: capturedMode,
        });
      });
    });
  }

  function resetAbandonedDrag(clientX?: number, clientY?: number) {
    pointerDown = false;
    dragging = false;
    dragRect = null;
    syncLayerInteractivity();
    if (mode === "area") {
      box.style.display = "none";
      badge.style.display = "none";
      scrim.style.display = "block";
      if (typeof clientX === "number" && typeof clientY === "number") {
        showGuides(clientX, clientY);
      }
    } else if (typeof clientX === "number" && typeof clientY === "number") {
      highlightElement(elementAtPoint(clientX, clientY));
    } else {
      highlightElement(hoveredEl);
    }
  }

  function onMouseMove(event: MouseEvent) {
    if (!active) return;
    lastPointerX = event.clientX;
    lastPointerY = event.clientY;

    if (pointerDown && !dragging) {
      const distance = Math.hypot(event.clientX - dragStartX, event.clientY - dragStartY);
      if ((mode === "area" && distance >= 2) || distance >= MIN_AREA_DRAG_PX) {
        dragging = true;
        hideGuides();
        syncLayerInteractivity();
      }
    }

    if (dragging) {
      event.preventDefault();
      event.stopPropagation();
      dragRect = computeDragRect(
        dragStartX,
        dragStartY,
        event.clientX,
        event.clientY,
        window.innerWidth,
        window.innerHeight,
      );
      renderHighlight(dragRect, "Selected area", true);
      return;
    }

    if (isInBar(event)) {
      hideGuides();
      return;
    }

    if (mode === "area") {
      showGuides(event.clientX, event.clientY);
      return;
    }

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

    pointerDown = true;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    dragRect = { x: dragStartX, y: dragStartY, width: 0, height: 0 };

    if (mode === "area" || event.shiftKey) {
      dragging = true;
      hideGuides();
      syncLayerInteractivity();
      renderHighlight(dragRect, "Selected area", true);
    }
  }

  function onMouseUp(event: MouseEvent) {
    if (!active || !pointerDown) return;
    pointerDown = false;

    if (dragging) {
      event.preventDefault();
      event.stopPropagation();
      dragging = false;
      const finalRect = dragRect;
      dragRect = null;
      suppressNextClick = true;
      setTimeout(() => {
        suppressNextClick = false;
      }, 100);

      if (
        finalRect &&
        finalRect.width >= MIN_AREA_DRAG_PX &&
        finalRect.height >= MIN_AREA_DRAG_PX
      ) {
        swallowTrailingClick();
        confirmCapture(
          finalRect,
          buildAreaMeta(finalRect, window.location.href, document.title),
          null,
          "area",
        );
      } else {
        resetAbandonedDrag(event.clientX, event.clientY);
      }
      return;
    }

    if (mode === "area") {
      event.preventDefault();
      event.stopPropagation();
      suppressNextClick = true;
      setTimeout(() => {
        suppressNextClick = false;
      }, 100);
      resetAbandonedDrag(event.clientX, event.clientY);
    }
  }

  function onClick(event: MouseEvent) {
    if (!active || isInBar(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (dragging || suppressNextClick || mode === "area") return;
    const target = hoveredEl ?? elementAtPoint(event.clientX, event.clientY);
    if (!target) return;
    const clamped = clampToViewport(target.getBoundingClientRect());
    const meta = extractElementMeta(target, clamped.width, clamped.height);
    confirmCapture(clamped, meta, target, "element");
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
    if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      if (!dragging) {
        setMode(mode === "element" ? "area" : "element");
      }
      return;
    }
    if (mode !== "element") return;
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
      confirmCapture(clamped, meta, hoveredEl, "element");
    }
  }

  function onViewportChange() {
    if (!active || dragging || mode !== "element" || !hoveredEl) return;
    highlightElement(hoveredEl);
  }

  function onWindowBlur() {
    if (!active || (!pointerDown && !dragging)) return;
    resetAbandonedDrag();
  }

  function onMouseLeave() {
    if (!active || dragging) return;
    hideGuides();
  }

  elementModeBtn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    setMode("element");
  });

  areaModeBtn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    setMode("area");
  });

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
  window.addEventListener("blur", onWindowBlur, true);
  document.documentElement.addEventListener("mouseleave", onMouseLeave);

  setMode(mode);

  return {
    cancel() {
      cleanup();
    },
    setMode(nextMode: PickerMode) {
      setMode(nextMode);
    },
    getMode() {
      return mode;
    },
  };
}
