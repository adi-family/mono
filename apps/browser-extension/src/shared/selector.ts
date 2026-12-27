import type { ElementMeta } from "./types";

const MAX_CLASS_NAMES = 2;
const MAX_SELECTOR_DEPTH = 4;

/** Escape a CSS identifier safely even in test environments without `CSS.escape`. */
export function escapeCssIdent(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/([^a-zA-Z0-9_-])/g, "\\$1");
}

function significantClasses(el: Element): string[] {
  const raw = typeof el.className === "string" ? el.className : (el.getAttribute("class") ?? "");
  return raw
    .trim()
    .split(/\s+/)
    .filter((c) => c.length > 0 && c.length <= 36 && !/^(hover|focus|active|js-|ng-|css-)/.test(c))
    .slice(0, MAX_CLASS_NAMES);
}

/** Short label shown in the hover badge (e.g. `button#submit.primary`). */
export function describeElementTag(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const id = el.id?.trim();
  if (id && id.length <= 32) {
    return `${tag}#${id}`;
  }
  const classes = significantClasses(el);
  if (classes.length > 0) {
    return `${tag}.${classes.join(".")}`;
  }
  const role = el.getAttribute("role")?.trim();
  if (role) {
    return `${tag}[role="${role}"]`;
  }
  return tag;
}

/** Build a compact, readable CSS selector path for an element. */
export function buildCssSelector(el: Element): string {
  const segments: string[] = [];
  let current: Element | null = el;

  while (current && current.nodeType === 1 && segments.length < MAX_SELECTOR_DEPTH) {
    const tag = current.tagName.toLowerCase();
    if (tag === "html" || tag === "body") {
      segments.unshift(tag);
      break;
    }

    const id = current.id?.trim();
    if (id && id.length <= 48) {
      segments.unshift(`#${escapeCssIdent(id)}`);
      break;
    }

    const testId =
      current.getAttribute("data-testid")?.trim() || current.getAttribute("data-test-id")?.trim();
    if (testId && testId.length <= 48) {
      segments.unshift(`${tag}[data-testid="${testId.replace(/"/g, '\\"')}"]`);
      break;
    }

    const classes = significantClasses(current);
    let piece = tag;
    if (classes.length > 0) {
      piece += "." + classes.map(escapeCssIdent).join(".");
    } else if (current.parentElement) {
      const sameTagSiblings = Array.from(current.parentElement.children).filter(
        (child) => child.tagName === current!.tagName,
      );
      if (sameTagSiblings.length > 1) {
        const index = sameTagSiblings.indexOf(current) + 1;
        piece += `:nth-of-type(${index})`;
      }
    }

    segments.unshift(piece);
    current = current.parentElement;
  }

  return segments.join(" > ") || el.tagName.toLowerCase();
}

/** Generate a clean filename for a captured element screenshot. */
export function buildCaptureFilename(meta: Pick<ElementMeta, "url" | "tagLabel">): string {
  let host = "page";
  try {
    host = new URL(meta.url).hostname.replace(/^www\./, "") || "page";
  } catch {
    // Non-HTTP or synthetic URL.
  }
  const slug = `${host}-${meta.tagLabel}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `capture-${slug || "element"}-${stamp}.png`;
}

export function extractElementMeta(el: Element, width: number, height: number): ElementMeta {
  return {
    url: typeof window !== "undefined" ? window.location.href : "",
    pageTitle: typeof document !== "undefined" ? document.title.trim() : "",
    selector: buildCssSelector(el),
    tagLabel: describeElementTag(el),
    kind: "element",
    width: Math.round(width),
    height: Math.round(height),
  };
}
