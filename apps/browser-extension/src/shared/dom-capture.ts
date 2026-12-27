import type { CaptureRect } from "./types";

/**
 * In-page DOM-to-PNG capture used inside `app.adi` when neither the native `ADI.app`
 * `WKWebView.takeSnapshot` bridge nor the browser extension's `captureVisibleTab` is present
 * (for example, an older installed `ADI.app` bundle or a regular browser tab without the
 * extension).
 *
 * Strategy:
 * 1. Try SVG `<foreignObject>` with inlined computed styles and data-URI images -> `<canvas>`.
 * 2. If WebKit/Safari taints the canvas (`SecurityError`) or produces an empty frame, fall back
 *    to a pure Canvas 2D DOM painter using `Range.getClientRects()`, which never taints the canvas.
 */

const INLINED_STYLE_PROPS = [
  "display",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "margin",
  "padding",
  "box-sizing",
  "overflow",
  "overflow-x",
  "overflow-y",
  "flex",
  "flex-direction",
  "flex-wrap",
  "align-items",
  "align-content",
  "align-self",
  "justify-content",
  "justify-items",
  "justify-self",
  "gap",
  "row-gap",
  "column-gap",
  "grid-template-columns",
  "grid-template-rows",
  "grid-column",
  "grid-row",
  "color",
  "background-color",
  "background-image",
  "background-size",
  "background-position",
  "background-repeat",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-radius",
  "outline",
  "box-shadow",
  "opacity",
  "visibility",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant-numeric",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-decoration",
  "text-transform",
  "text-overflow",
  "white-space",
  "word-break",
  "vertical-align",
  "list-style",
  "fill",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "transform",
  "object-fit",
] as const;

function parseCssColor(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase();
  return trimmed !== "" && trimmed !== "transparent" && trimmed !== "rgba(0, 0, 0, 0)";
}

/** Walk up ancestors to find the nearest opaque/visible background color so captures have context. */
export function resolveBackdropColor(el: Element | null): string {
  let cur: Element | null = el;
  while (cur) {
    const bg = getComputedStyle(cur).backgroundColor;
    if (parseCssColor(bg)) return bg;
    cur = cur.parentElement;
  }
  const htmlBg = getComputedStyle(document.documentElement).backgroundColor;
  if (parseCssColor(htmlBg)) return htmlBg;
  return "#161616";
}

function inlineImageToDataUrl(img: HTMLImageElement): string | null {
  try {
    if (!img.complete || img.naturalWidth === 0 || img.naturalHeight === 0) return null;
    if (img.src.startsWith("data:")) return img.src;
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    return c.toDataURL("image/png");
  } catch {
    return null;
  }
}

function cloneWithInlineStyles(source: Element): Element {
  const isRootDoc = source.tagName === "BODY" || source.tagName === "HTML";
  const clone = isRootDoc ? document.createElement("div") : (source.cloneNode(false) as Element);
  const computed = getComputedStyle(source);

  if (clone instanceof HTMLElement || clone instanceof SVGElement) {
    const cssParts: string[] = [];
    for (const prop of INLINED_STYLE_PROPS) {
      let val = computed.getPropertyValue(prop);
      if (!val) continue;
      // Strip external url(...) references in background-image so SVG foreignObject won't taint.
      if (prop === "background-image" && /url\(/i.test(val) && !/url\(["']?data:/i.test(val)) {
        continue;
      }
      cssParts.push(`${prop}:${val}`);
    }
    clone.setAttribute("style", cssParts.join(";"));
  }

  if (source instanceof HTMLInputElement && clone instanceof HTMLInputElement) {
    clone.setAttribute("value", source.value);
    if (source.checked) clone.setAttribute("checked", "checked");
  } else if (source instanceof HTMLTextAreaElement && clone instanceof HTMLTextAreaElement) {
    clone.textContent = source.value;
  } else if (source instanceof HTMLImageElement && clone instanceof HTMLImageElement) {
    const inlined = inlineImageToDataUrl(source);
    if (inlined) {
      clone.setAttribute("src", inlined);
      clone.removeAttribute("srcset");
    } else {
      clone.removeAttribute("src");
      clone.removeAttribute("srcset");
    }
  } else if (source instanceof HTMLCanvasElement) {
    try {
      const replacement = document.createElement("img");
      replacement.src = source.toDataURL("image/png");
      replacement.setAttribute("style", clone.getAttribute("style") ?? "");
      return replacement;
    } catch {
      // Tainted canvas — leave empty box.
    }
  }

  for (const child of Array.from(source.childNodes)) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element;
      if (el.id === "adi-capture-overlay-host" || el.tagName === "SCRIPT") continue;
      clone.appendChild(cloneWithInlineStyles(el));
    } else if (child.nodeType === Node.TEXT_NODE) {
      clone.appendChild(document.createTextNode(child.textContent ?? ""));
    }
  }

  return clone;
}

function loadSvgImage(svgMarkup: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("SVG foreignObject failed to load"));
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
  });
}

async function tryForeignObjectCapture(
  element: Element,
  rect: CaptureRect,
  backdrop: string,
): Promise<string | null> {
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const dpr = Math.min(2, Math.max(1, rect.devicePixelRatio || window.devicePixelRatio || 1));

  const elRect = element.getBoundingClientRect();
  const offsetX = elRect.left - rect.x;
  const offsetY = elRect.top - rect.y;

  const cloned = cloneWithInlineStyles(element);
  if (cloned instanceof HTMLElement) {
    cloned.style.margin = "0";
    cloned.style.position = "relative";
    cloned.style.left = `${offsetX}px`;
    cloned.style.top = `${offsetY}px`;
    cloned.style.width = `${elRect.width}px`;
    cloned.style.height = `${elRect.height}px`;
  }

  const wrapper = document.createElement("div");
  wrapper.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
  wrapper.setAttribute(
    "style",
    `width:${width}px;height:${height}px;overflow:hidden;background:${backdrop};margin:0;padding:0;box-sizing:border-box;`,
  );
  wrapper.appendChild(cloned);

  const serialized = new XMLSerializer().serializeToString(wrapper);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<foreignObject x="0" y="0" width="100%" height="100%">${serialized}</foreignObject>` +
    `</svg>`;

  const img = await loadSvgImage(svg);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.scale(dpr, dpr);
  ctx.fillStyle = backdrop;
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);

  // This call throws SecurityError in WebKit if foreignObject tainted the canvas.
  return canvas.toDataURL("image/png");
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawSvgElement(
  ctx: CanvasRenderingContext2D,
  svgEl: SVGSVGElement,
  x: number,
  y: number,
  w: number,
  h: number,
): Promise<void> {
  return new Promise((resolve) => {
    try {
      const clone = svgEl.cloneNode(true) as SVGSVGElement;
      const computed = getComputedStyle(svgEl);
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      clone.setAttribute("width", String(w));
      clone.setAttribute("height", String(h));
      clone.style.color = computed.color;
      if (!clone.getAttribute("stroke") && computed.stroke && computed.stroke !== "none") {
        clone.setAttribute("stroke", computed.stroke);
      }
      if (!clone.getAttribute("fill") && computed.fill) {
        clone.setAttribute("fill", computed.fill);
      }
      // Resolve `currentColor` inside the cloned SVG so standalone rendering keeps exact ink color.
      const markup = new XMLSerializer()
        .serializeToString(clone)
        .replace(/currentColor/gi, computed.color || "#ECEAE6");
      const img = new Image();
      img.onload = () => {
        try {
          ctx.drawImage(img, x, y, w, h);
        } catch {
          // Ignore individual icon draw failures.
        }
        resolve();
      };
      img.onerror = () => resolve();
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
    } catch {
      resolve();
    }
  });
}

function paintTextNode(
  ctx: CanvasRenderingContext2D,
  textNode: Text,
  parentStyle: CSSStyleDeclaration,
  originX: number,
  originY: number,
): void {
  const raw = textNode.nodeValue ?? "";
  if (!raw.trim()) return;

  const fontSize = parseFloat(parentStyle.fontSize) || 14;
  const fontWeight = parentStyle.fontWeight || "400";
  const fontStyle = parentStyle.fontStyle === "italic" ? "italic " : "";
  const fontFamily = parentStyle.fontFamily || "system-ui, sans-serif";
  ctx.font = `${fontStyle}${fontWeight} ${fontSize}px ${fontFamily}`;
  ctx.fillStyle = parentStyle.color || "#ECEAE6";
  ctx.textBaseline = "top";

  // Walk character runs to split wrapped lines using browser-computed Range rects.
  const range = document.createRange();
  let start = 0;
  while (start < raw.length) {
    while (start < raw.length && /\s/.test(raw[start]) && parentStyle.whiteSpace === "normal") {
      start++;
    }
    if (start >= raw.length) break;

    range.setStart(textNode, start);
    range.setEnd(textNode, start + 1);
    const firstRect = range.getBoundingClientRect();
    if (firstRect.width === 0 && firstRect.height === 0) {
      start++;
      continue;
    }

    // Grow the slice while staying on the same visual line.
    let end = start + 1;
    let lineRect = firstRect;
    while (end < raw.length) {
      if (raw[end] === "\n") break;
      range.setStart(textNode, end);
      range.setEnd(textNode, end + 1);
      const nextRect = range.getBoundingClientRect();
      if (nextRect.height > 0 && Math.abs(nextRect.top - firstRect.top) > fontSize * 0.6) {
        break;
      }
      if (nextRect.width > 0) lineRect = nextRect;
      end++;
    }

    const lineText = raw.slice(start, end).replace(/\s+/g, " ").trim();
    if (lineText) {
      const yOffset = Math.max(0, (lineRect.height - fontSize) * 0.35);
      ctx.fillText(lineText, firstRect.left - originX, firstRect.top - originY + yOffset);
    }
    start = raw[end] === "\n" ? end + 1 : end;
  }
}

/**
 * Pure Canvas 2D DOM painter that never triggers WebKit's `<foreignObject>` SecurityError.
 * Renders backgrounds, borders, rounded corners, images, inline SVGs, and wrapped text lines.
 */
async function paintDomToCanvas(
  root: Element,
  rect: CaptureRect,
  backdrop: string,
): Promise<string> {
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const dpr = Math.min(2, Math.max(1, rect.devicePixelRatio || window.devicePixelRatio || 1));

  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const rawCtx = canvas.getContext("2d");
  if (!rawCtx) {
    throw new Error("Could not create 2D canvas context");
  }
  const ctx: CanvasRenderingContext2D = rawCtx;

  ctx.scale(dpr, dpr);
  ctx.fillStyle = backdrop;
  ctx.fillRect(0, 0, width, height);

  const originX = rect.x;
  const originY = rect.y;
  const clipRight = rect.x + rect.width;
  const clipBottom = rect.y + rect.height;
  const svgTasks: Array<() => Promise<void>> = [];

  function intersects(r: DOMRect): boolean {
    return (
      r.width > 0 &&
      r.height > 0 &&
      r.right > originX &&
      r.left < clipRight &&
      r.bottom > originY &&
      r.top < clipBottom
    );
  }

  function walk(el: Element) {
    if (el.id === "adi-capture-overlay-host" || el.tagName === "SCRIPT" || el.tagName === "STYLE") {
      return;
    }
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return;
    const opacity = parseFloat(style.opacity);
    if (Number.isFinite(opacity) && opacity <= 0) return;

    const r = el.getBoundingClientRect();
    if (!intersects(r)) {
      // Children of overflow:visible containers can still intersect; only prune clipped subtrees.
      if (style.overflow !== "visible") return;
    }

    const x = r.left - originX;
    const y = r.top - originY;
    const w = r.width;
    const h = r.height;
    const radius = parseFloat(style.borderTopLeftRadius) || 0;

    ctx.save();
    if (Number.isFinite(opacity) && opacity < 1) {
      ctx.globalAlpha *= opacity;
    }

    if (w > 0 && h > 0) {
      if (parseCssColor(style.backgroundColor)) {
        roundedRectPath(ctx, x, y, w, h, radius);
        ctx.fillStyle = style.backgroundColor;
        ctx.fill();
      }

      const bw = parseFloat(style.borderTopWidth) || 0;
      if (bw > 0 && parseCssColor(style.borderTopColor)) {
        roundedRectPath(
          ctx,
          x + bw / 2,
          y + bw / 2,
          Math.max(0, w - bw),
          Math.max(0, h - bw),
          radius,
        );
        ctx.strokeStyle = style.borderTopColor;
        ctx.lineWidth = bw;
        ctx.stroke();
      }
    }

    if (el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0 && w > 0 && h > 0) {
      try {
        ctx.drawImage(el, x, y, w, h);
      } catch {
        // Skip cross-origin images to keep canvas untainted.
      }
    } else if (el instanceof HTMLCanvasElement && w > 0 && h > 0) {
      try {
        ctx.drawImage(el, x, y, w, h);
      } catch {
        // Ignore tainted nested canvas.
      }
    } else if (el instanceof SVGSVGElement && w > 0 && h > 0) {
      svgTasks.push(() => drawSvgElement(ctx, el, x, y, w, h));
      ctx.restore();
      return;
    } else if (
      (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
      el.value.trim()
    ) {
      const padL = parseFloat(style.paddingLeft) || 8;
      const padT = parseFloat(style.paddingTop) || 6;
      const fontSize = parseFloat(style.fontSize) || 14;
      ctx.font = `${style.fontWeight || "400"} ${fontSize}px ${style.fontFamily || "system-ui"}`;
      ctx.fillStyle = style.color || "#ECEAE6";
      ctx.textBaseline = "top";
      ctx.fillText(el.value, x + padL, y + padT, Math.max(10, w - padL * 2));
    }

    if (
      style.overflow === "hidden" ||
      style.overflow === "clip" ||
      style.overflow === "auto" ||
      style.overflow === "scroll"
    ) {
      roundedRectPath(ctx, x, y, Math.max(0, w), Math.max(0, h), radius);
      ctx.clip();
    }

    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        walk(child as Element);
      } else if (child.nodeType === Node.TEXT_NODE) {
        paintTextNode(ctx, child as Text, style, originX, originY);
      }
    }

    ctx.restore();
  }

  walk(root);

  for (const task of svgTasks) {
    await task();
  }

  return canvas.toDataURL("image/png");
}

/**
 * Capture a DOM element (or viewport rectangle on `document.body`) into a crisp PNG data URL
 * completely in-page without requiring `getDisplayMedia` or a native bridge.
 */
export async function captureElementInPage(
  element: Element | null,
  rect: CaptureRect,
): Promise<string> {
  const root = element ?? document.body;
  const backdrop = resolveBackdropColor(root);

  try {
    const dataUrl = await tryForeignObjectCapture(root, rect, backdrop);
    if (dataUrl && dataUrl.startsWith("data:image/png;base64,") && dataUrl.length > 100) {
      return dataUrl;
    }
  } catch {
    // WebKit SecurityError or unsupported foreignObject — fall through to pure Canvas 2D painter.
  }

  return paintDomToCanvas(root, rect, backdrop);
}
