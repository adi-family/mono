/**
 * Zero-dependency, strictly allowlisted HAST plugin for rendering GitHub-style safe HTML in
 * Markdown (`<details>`, `<summary>`, `<code>`, `<kbd>`, `<br>`, `<sub>`, `<sup>`, `<mark>`,
 * `<dl>/<dt>/<dd>`, `<ins>`, `<del>`, `<abbr>`, etc.).
 *
 * Unlike `rehype-raw`, this plugin operates directly on HAST `raw` nodes without re-serializing
 * existing HAST elements — preserving `code.data.meta` (used by `adi-ui`/`adi-snippet` fences),
 * custom `<adi-ref>` / `<adi-mention>` nodes, and GFM task checkboxes.
 *
 * Unknown non-HTML angle-bracket tokens (e.g. `Vec<String>`, `Promise<void>`, `<slug>`) are
 * preserved as escaped literal text rather than silently stripped.
 */

interface HastText {
  type: "text";
  value: string;
}

interface HastRaw {
  type: "raw";
  value: string;
}

interface HastElement {
  type: "element";
  tagName: string;
  properties: Record<string, unknown>;
  children: HastNode[];
}

interface HastRoot {
  type: "root";
  children: HastNode[];
}

type HastParent = HastRoot | HastElement;
type HastNode = HastParent | HastText | HastRaw | { type: string; [key: string]: unknown };

const ALLOWED_TAGS = new Set([
  // Disclosure & grouping
  "details",
  "summary",
  "div",
  "p",
  "blockquote",
  "pre",
  "hr",
  "figure",
  "figcaption",
  "center",
  "section",
  "article",
  "aside",
  "header",
  "footer",
  "nav",
  "main",
  "address",
  // Headings
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  // Lists & definition lists
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  // Tables
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "colgroup",
  "col",
  // Inline / phrasing
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "br",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "i",
  "ins",
  "kbd",
  "mark",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
  "wbr",
  // Media
  "img",
  "picture",
  "source",
]);

const VOID_TAGS = new Set(["br", "hr", "img", "wbr", "col", "source"]);

/** Disallowed HTML elements whose tags AND inner content are completely stripped. */
const DANGEROUS_DROP_CONTENT_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "applet",
  "svg",
  "math",
  "textarea",
  "title",
  "noscript",
  "template",
  "xmp",
  "noframes",
  "plaintext",
  "listing",
  "frame",
  "frameset",
  "head",
  "portal",
  "canvas",
  "audio",
  "video",
]);

/** Disallowed void HTML elements (stripped without waiting for a closing tag). */
const DANGEROUS_VOID_TAGS = new Set([
  "embed",
  "frame",
  "input",
  "meta",
  "link",
  "base",
  "param",
  "area",
  "track",
  "basefont",
  "isindex",
  "keygen",
  "command",
  "bgsound",
]);

/** Disallowed HTML container tags whose tags are stripped while keeping harmless inner text. */
const DANGEROUS_STRIP_TAG_ONLY = new Set([
  "form",
  "button",
  "select",
  "option",
  "optgroup",
  "fieldset",
  "legend",
  "label",
  "html",
  "body",
  "map",
  "dialog",
  "slot",
  "marquee",
  "blink",
  "menuitem",
  "font",
  "ilayer",
  "layer",
]);

/** Block-level elements that cannot legally nest inside `<p>`. */
const BLOCK_LEVEL_TAGS = new Set([
  "details",
  "summary",
  "div",
  "p",
  "blockquote",
  "pre",
  "hr",
  "figure",
  "figcaption",
  "center",
  "section",
  "article",
  "aside",
  "header",
  "footer",
  "nav",
  "main",
  "address",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "dl",
  "table",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  ndash: "\u2013",
  mdash: "\u2014",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  larr: "\u2190",
  uarr: "\u2191",
  rarr: "\u2192",
  darr: "\u2193",
  harr: "\u2194",
  times: "\u00d7",
  divide: "\u00f7",
  plusmn: "\u00b1",
  deg: "\u00b0",
  middot: "\u00b7",
  bull: "\u2022",
  laquo: "\u00ab",
  raquo: "\u00bb",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  check: "\u2713",
  cross: "\u2717",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  zwj: "\u200d",
  zwnj: "\u200c",
  shy: "\u00ad",
};

function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    /&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z][a-zA-Z0-9]{1,15}));/g,
    (match, hex, dec, named) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        return safeCodePoint(cp);
      }
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        return safeCodePoint(cp);
      }
      if (named) {
        const hit = NAMED_ENTITIES[named] ?? NAMED_ENTITIES[named.toLowerCase()];
        if (hit !== undefined) return hit;
      }
      return match;
    },
  );
}

function safeCodePoint(cp: number): string {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return "\uFFFD";
  }
  return String.fromCodePoint(cp);
}

const SAFE_URL_PROTOCOLS = new Set(["http", "https", "mailto"]);

/**
 * Validate a URL attribute value (`href`, `src`, `cite`).
 * Strips control characters and ASCII whitespace before inspecting protocol schemes so obfuscated
 * `java\tscript:` or `&#106;avascript:` payloads are rejected.
 */
export function sanitizeHtmlUrl(rawValue: string): string | null {
  // Remove ASCII control characters (0x00-0x1F, 0x7F) and trim whitespace.
  const cleaned = rawValue.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
  if (!cleaned) return null;

  // For scheme detection, also strip internal spaces (some browsers normalize tabs/newlines/spaces).
  const schemeProbe = cleaned.replace(/\s+/g, "");
  const colon = schemeProbe.indexOf(":");
  const slash = schemeProbe.indexOf("/");
  const query = schemeProbe.indexOf("?");
  const hash = schemeProbe.indexOf("#");

  const hasScheme =
    colon !== -1 &&
    (slash === -1 || colon < slash) &&
    (query === -1 || colon < query) &&
    (hash === -1 || colon < hash);

  if (!hasScheme) {
    return cleaned;
  }

  const protocol = schemeProbe.slice(0, colon).toLowerCase();
  if (SAFE_URL_PROTOCOLS.has(protocol)) {
    return cleaned;
  }
  return null;
}

function sanitizeSrcSet(rawValue: string): string | null {
  const candidates = rawValue
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (candidates.length === 0) return null;

  const safe: string[] = [];
  for (const candidate of candidates) {
    const pieces = candidate.split(/\s+/);
    const url = sanitizeHtmlUrl(pieces[0] ?? "");
    if (!url) continue;
    const descriptor = pieces[1];
    if (descriptor && /^(?:\d+w|\d+(?:\.\d+)?x)$/.test(descriptor)) {
      safe.push(`${url} ${descriptor}`);
    } else {
      safe.push(url);
    }
  }
  return safe.length > 0 ? safe.join(", ") : null;
}

const ALIGN_VALUES = new Set(["left", "center", "right"]);
const DIR_VALUES = new Set(["ltr", "rtl", "auto"]);
const SCOPE_VALUES = new Set(["col", "row", "colgroup", "rowgroup"]);
const OL_TYPE_VALUES = new Set(["1", "a", "A", "i", "I"]);
const LOADING_VALUES = new Set(["lazy", "eager"]);
const DECODING_VALUES = new Set(["async", "sync", "auto"]);
const SAFE_MEDIA_RE = /^\(\s*prefers-color-scheme\s*:\s*(?:dark|light)\s*\)$/i;
const SAFE_LANG_RE = /^[a-zA-Z0-9-]{1,35}$/;
const SAFE_DIMENSION_RE = /^\d{1,5}(?:px|%)?$/;
const SAFE_CODE_LANG_RE = /^language-[a-z0-9_+-]+$/i;

function parsePositiveInt(value: string, max: number): number | null {
  if (!/^\d{1,5}$/.test(value.trim())) return null;
  const n = Number.parseInt(value.trim(), 10);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) return null;
  return n;
}

function sanitizeAttributes(
  tagName: string,
  rawAttrs: ReadonlyArray<[string, string | null]>,
): Record<string, unknown> {
  const props: Record<string, unknown> = {};

  for (const [rawName, rawVal] of rawAttrs) {
    const name = rawName.toLowerCase();
    // Explicitly refuse event handlers, inline styles, data-*, DOM-clobbering ids/names.
    if (
      name.startsWith("on") ||
      name.startsWith("data-") ||
      name === "style" ||
      name === "id" ||
      name === "name" ||
      name === "srcdoc" ||
      name === "formaction"
    ) {
      continue;
    }

    const val = rawVal ?? "";

    // Global safe attributes
    if (name === "title") {
      props.title = val;
      continue;
    }
    if (name === "dir") {
      const lower = val.trim().toLowerCase();
      if (DIR_VALUES.has(lower)) props.dir = lower;
      continue;
    }
    if (name === "lang") {
      const trimmed = val.trim();
      if (SAFE_LANG_RE.test(trimmed)) props.lang = trimmed;
      continue;
    }

    switch (tagName) {
      case "details":
        if (name === "open") props.open = true;
        break;
      case "a":
        if (name === "href") {
          const safe = sanitizeHtmlUrl(val);
          if (safe) props.href = safe;
        }
        break;
      case "img":
        if (name === "src") {
          const safe = sanitizeHtmlUrl(val);
          if (safe) props.src = safe;
        } else if (name === "alt") {
          props.alt = val;
        } else if (name === "width" || name === "height") {
          const trimmed = val.trim();
          if (SAFE_DIMENSION_RE.test(trimmed)) props[name] = trimmed;
        } else if (name === "loading") {
          const lower = val.trim().toLowerCase();
          if (LOADING_VALUES.has(lower)) props.loading = lower;
        } else if (name === "decoding") {
          const lower = val.trim().toLowerCase();
          if (DECODING_VALUES.has(lower)) props.decoding = lower;
        }
        break;
      case "source":
        if (name === "srcset") {
          const safe = sanitizeSrcSet(val);
          if (safe) props.srcSet = safe;
        } else if (name === "media") {
          const trimmed = val.trim();
          if (SAFE_MEDIA_RE.test(trimmed)) props.media = trimmed;
        }
        break;
      case "code":
        if (name === "class") {
          const safeClasses = val.split(/\s+/).filter((token) => SAFE_CODE_LANG_RE.test(token));
          if (safeClasses.length > 0) props.className = safeClasses;
        }
        break;
      case "ol":
        if (name === "start") {
          const n = Number.parseInt(val.trim(), 10);
          if (Number.isSafeInteger(n) && n >= -10000 && n <= 10000) props.start = n;
        } else if (name === "type" && OL_TYPE_VALUES.has(val.trim())) {
          props.type = val.trim();
        } else if (name === "reversed") {
          props.reversed = true;
        }
        break;
      case "li":
        if (name === "value") {
          const n = Number.parseInt(val.trim(), 10);
          if (Number.isSafeInteger(n) && n >= -10000 && n <= 10000) props.value = n;
        }
        break;
      case "td":
      case "th":
        if (name === "colspan") {
          const n = parsePositiveInt(val, 100);
          if (n !== null) props.colSpan = n;
        } else if (name === "rowspan") {
          const n = parsePositiveInt(val, 100);
          if (n !== null) props.rowSpan = n;
        } else if (name === "align") {
          const lower = val.trim().toLowerCase();
          if (ALIGN_VALUES.has(lower)) props.align = lower;
        } else if (name === "scope") {
          const lower = val.trim().toLowerCase();
          if (SCOPE_VALUES.has(lower)) props.scope = lower;
        }
        break;
      case "col":
      case "colgroup":
        if (name === "span") {
          const n = parsePositiveInt(val, 100);
          if (n !== null) props.span = n;
        }
        break;
      case "p":
      case "div":
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        if (name === "align") {
          const lower = val.trim().toLowerCase();
          if (ALIGN_VALUES.has(lower)) props.align = lower;
        }
        break;
      case "blockquote":
      case "q":
        if (name === "cite") {
          const safe = sanitizeHtmlUrl(val);
          if (safe) props.cite = safe;
        }
        break;
      case "del":
      case "ins":
        if (name === "cite") {
          const safe = sanitizeHtmlUrl(val);
          if (safe) props.cite = safe;
        } else if (name === "datetime") {
          props.dateTime = val.trim();
        }
        break;
      case "time":
        if (name === "datetime") {
          props.dateTime = val.trim();
        }
        break;
      default:
        break;
    }
  }

  return props;
}

interface ParsedOpenTag {
  tagName: string;
  attrs: [string, string | null][];
  selfClosing: boolean;
  endIndex: number;
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isTagNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    ch === "-"
  );
}

function isAttrNameChar(ch: string): boolean {
  return (
    !isAsciiWhitespace(ch) && ch !== "=" && ch !== ">" && ch !== "/" && ch !== '"' && ch !== "'"
  );
}

/**
 * Parse an HTML opening/self-closing tag starting at `start` (where `src[start] === '<'`).
 * Returns `null` if the sequence is not a well-formed tag.
 */
function parseOpenTag(src: string, start: number): ParsedOpenTag | null {
  const len = src.length;
  let i = start + 1;
  if (i >= len) return null;

  const first = src[i];
  const firstCode = first.charCodeAt(0);
  const isLetter = (firstCode >= 65 && firstCode <= 90) || (firstCode >= 97 && firstCode <= 122);
  if (!isLetter) return null;

  const nameStart = i;
  while (i < len && isTagNameChar(src[i])) i += 1;
  const tagName = src.slice(nameStart, i).toLowerCase();

  // Must be followed by whitespace, '/', or '>'.
  if (i >= len || (!isAsciiWhitespace(src[i]) && src[i] !== "/" && src[i] !== ">")) {
    return null;
  }

  const attrs: [string, string | null][] = [];
  let selfClosing = false;

  while (i < len) {
    while (i < len && isAsciiWhitespace(src[i])) i += 1;
    if (i >= len) return null;

    if (src[i] === ">") {
      return { tagName, attrs, selfClosing, endIndex: i + 1 };
    }
    if (src[i] === "/") {
      if (i + 1 < len && src[i + 1] === ">") {
        selfClosing = true;
        return { tagName, attrs, selfClosing, endIndex: i + 2 };
      }
      // Stray slash inside tag — advance past it.
      i += 1;
      continue;
    }

    const attrStart = i;
    while (i < len && isAttrNameChar(src[i])) i += 1;
    if (i === attrStart) {
      // Unexpected character (e.g. stray quote); not a valid tag.
      return null;
    }
    const attrName = src.slice(attrStart, i);

    while (i < len && isAsciiWhitespace(src[i])) i += 1;
    let attrVal: string | null = null;
    if (i < len && src[i] === "=") {
      i += 1;
      while (i < len && isAsciiWhitespace(src[i])) i += 1;
      if (i >= len) return null;
      const quote = src[i];
      if (quote === '"' || quote === "'") {
        i += 1;
        const valStart = i;
        const closeQuote = src.indexOf(quote, i);
        if (closeQuote === -1) return null;
        attrVal = decodeHtmlEntities(src.slice(valStart, closeQuote));
        i = closeQuote + 1;
      } else {
        const valStart = i;
        while (i < len && !isAsciiWhitespace(src[i]) && src[i] !== ">") {
          if (src[i] === "/" && i + 1 < len && src[i + 1] === ">") break;
          i += 1;
        }
        attrVal = decodeHtmlEntities(src.slice(valStart, i));
      }
    }
    attrs.push([attrName, attrVal]);
  }

  return null;
}

function parseCloseTag(src: string, start: number): { tagName: string; endIndex: number } | null {
  const len = src.length;
  let i = start + 2; // skip '</'
  if (i >= len) return null;

  const firstCode = src.charCodeAt(i);
  const isLetter = (firstCode >= 65 && firstCode <= 90) || (firstCode >= 97 && firstCode <= 122);
  if (!isLetter) return null;

  const nameStart = i;
  while (i < len && isTagNameChar(src[i])) i += 1;
  const tagName = src.slice(nameStart, i).toLowerCase();

  while (i < len && isAsciiWhitespace(src[i])) i += 1;
  if (i >= len || src[i] !== ">") return null;

  return { tagName, endIndex: i + 1 };
}

function appendText(parent: HastParent, value: string): void {
  if (!value) return;
  const last = parent.children[parent.children.length - 1];
  if (last && last.type === "text") {
    (last as HastText).value += value;
  } else {
    parent.children.push({ type: "text", value });
  }
}

function autoCloseOnOpen(stack: HastParent[], baseDepth: number, tagName: string): void {
  if (stack.length <= baseDepth) return;
  const top = stack[stack.length - 1];
  if (top.type !== "element") return;

  if (
    (tagName === "summary" && top.tagName === "summary") ||
    (tagName === "li" && top.tagName === "li") ||
    ((tagName === "dt" || tagName === "dd") && (top.tagName === "dt" || top.tagName === "dd")) ||
    (tagName === "tr" && top.tagName === "tr") ||
    ((tagName === "td" || tagName === "th") && (top.tagName === "td" || top.tagName === "th")) ||
    (BLOCK_LEVEL_TAGS.has(tagName) && top.tagName === "p")
  ) {
    stack.pop();
  }
}

function consumeRawHtml(
  raw: string,
  stack: HastParent[],
  baseDepth: number,
  suppressedStack: string[],
): void {
  const len = raw.length;
  let pos = 0;

  while (pos < len) {
    const nextLt = raw.indexOf("<", pos);
    if (nextLt === -1) {
      if (suppressedStack.length === 0) {
        appendText(stack[stack.length - 1], decodeHtmlEntities(raw.slice(pos)));
      }
      break;
    }

    if (nextLt > pos && suppressedStack.length === 0) {
      appendText(stack[stack.length - 1], decodeHtmlEntities(raw.slice(pos, nextLt)));
    }

    // HTML comment: <!-- ... -->
    if (raw.startsWith("<!--", nextLt)) {
      const endComment = raw.indexOf("-->", nextLt + 4);
      pos = endComment === -1 ? len : endComment + 3;
      continue;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (raw.startsWith("<![CDATA[", nextLt)) {
      const endCdata = raw.indexOf("]]>", nextLt + 9);
      pos = endCdata === -1 ? len : endCdata + 3;
      continue;
    }

    // DOCTYPE / declaration / processing instruction: <! ... > or <? ... >
    if (raw.startsWith("<!", nextLt) || raw.startsWith("<?", nextLt)) {
      const endDecl = raw.indexOf(">", nextLt + 2);
      pos = endDecl === -1 ? len : endDecl + 1;
      continue;
    }

    // Closing tag: </tag>
    if (raw.startsWith("</", nextLt)) {
      const closed = parseCloseTag(raw, nextLt);
      if (closed) {
        const { tagName, endIndex } = closed;
        if (suppressedStack.length > 0) {
          if (suppressedStack[suppressedStack.length - 1] === tagName) {
            suppressedStack.pop();
          }
          pos = endIndex;
          continue;
        }
        if (ALLOWED_TAGS.has(tagName)) {
          // Find matching open element in current frame (above baseDepth - 1).
          for (let idx = stack.length - 1; idx >= baseDepth; idx -= 1) {
            const candidate = stack[idx];
            if (candidate.type === "element" && candidate.tagName === tagName) {
              stack.length = idx;
              break;
            }
          }
          pos = endIndex;
          continue;
        }
        if (
          DANGEROUS_DROP_CONTENT_TAGS.has(tagName) ||
          DANGEROUS_VOID_TAGS.has(tagName) ||
          DANGEROUS_STRIP_TAG_ONLY.has(tagName)
        ) {
          pos = endIndex;
          continue;
        }
        // Unknown closing tag (e.g. `</MyComponent>`): preserve literally as escaped text.
        appendText(stack[stack.length - 1], raw.slice(nextLt, endIndex));
        pos = endIndex;
        continue;
      }
    }

    // Opening / self-closing tag: <tag ...>
    const opened = parseOpenTag(raw, nextLt);
    if (opened) {
      const { tagName, attrs, selfClosing, endIndex } = opened;

      if (suppressedStack.length > 0) {
        if (!selfClosing && suppressedStack[suppressedStack.length - 1] === tagName) {
          suppressedStack.push(tagName);
        }
        pos = endIndex;
        continue;
      }

      if (DANGEROUS_DROP_CONTENT_TAGS.has(tagName)) {
        if (!selfClosing && !DANGEROUS_VOID_TAGS.has(tagName)) {
          suppressedStack.push(tagName);
        }
        pos = endIndex;
        continue;
      }

      if (DANGEROUS_VOID_TAGS.has(tagName) || DANGEROUS_STRIP_TAG_ONLY.has(tagName)) {
        pos = endIndex;
        continue;
      }

      if (ALLOWED_TAGS.has(tagName)) {
        autoCloseOnOpen(stack, baseDepth, tagName);
        const element: HastElement = {
          type: "element",
          tagName,
          properties: sanitizeAttributes(tagName, attrs),
          children: [],
        };
        stack[stack.length - 1].children.push(element);
        if (!selfClosing && !VOID_TAGS.has(tagName)) {
          stack.push(element);
        }
        pos = endIndex;
        continue;
      }

      // Unknown non-HTML tag (e.g. `Vec<String>`, `<slug>`): preserve literally as escaped text.
      appendText(stack[stack.length - 1], raw.slice(nextLt, endIndex));
      pos = endIndex;
      continue;
    }

    // Not a tag — emit literal '<' and move forward.
    if (suppressedStack.length === 0) {
      appendText(stack[stack.length - 1], "<");
    }
    pos = nextLt + 1;
  }
}

function isWhitespaceTextNode(node: HastNode): boolean {
  return (
    node.type === "text" &&
    typeof (node as HastText).value === "string" &&
    !(node as HastText).value.trim()
  );
}

function isBlockElement(node: HastNode): node is HastElement {
  return node.type === "element" && BLOCK_LEVEL_TAGS.has((node as HastElement).tagName);
}

/**
 * Split a `<p>` element that contains block-level HTML elements (e.g. `<details>`, `<summary>`,
 * `<div>`) so we never emit invalid DOM nesting like `<p><details>...</details></p>`.
 */
function splitParagraphAroundBlocks(paragraph: HastElement): HastNode[] {
  if (!paragraph.children.some(isBlockElement)) return [paragraph];

  const result: HastNode[] = [];
  let inlineBuf: HastNode[] = [];

  const flushInline = () => {
    while (inlineBuf.length > 0 && isWhitespaceTextNode(inlineBuf[0])) inlineBuf.shift();
    while (inlineBuf.length > 0 && isWhitespaceTextNode(inlineBuf[inlineBuf.length - 1])) {
      inlineBuf.pop();
    }
    if (inlineBuf.length > 0) {
      result.push({
        type: "element",
        tagName: "p",
        properties: { ...paragraph.properties },
        children: inlineBuf,
      });
      inlineBuf = [];
    }
  };

  for (const child of paragraph.children) {
    if (isBlockElement(child)) {
      flushInline();
      result.push(child);
    } else {
      inlineBuf.push(child);
    }
  }
  flushInline();

  return result;
}

function processParent(parent: HastParent): void {
  const originalChildren = parent.children;
  if (!Array.isArray(originalChildren) || originalChildren.length === 0) return;

  parent.children = [];
  const stack: HastParent[] = [parent];
  const baseDepth = 1;
  const suppressedStack: string[] = [];

  for (const child of originalChildren) {
    if (child.type === "raw") {
      const value = typeof (child as HastRaw).value === "string" ? (child as HastRaw).value : "";
      if (value) {
        consumeRawHtml(value, stack, baseDepth, suppressedStack);
      }
      continue;
    }

    if (suppressedStack.length > 0) {
      // Discard markdown nodes nested between `<script>` / `<style>` / `<iframe>` tags.
      continue;
    }

    if (child.type === "element") {
      const el = child as HastElement;
      processParent(el);
      if (el.tagName === "p") {
        stack[stack.length - 1].children.push(...splitParagraphAroundBlocks(el));
      } else {
        stack[stack.length - 1].children.push(el);
      }
      continue;
    }

    stack[stack.length - 1].children.push(child);
  }
}

/**
 * Rehype plugin that parses HAST `raw` nodes into strictly allowlisted, sanitized HAST elements.
 */
export function rehypeSafeHtml() {
  return (tree: HastRoot) => {
    processParent(tree);
  };
}
