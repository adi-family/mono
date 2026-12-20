import { findAdiRefMatches } from "./adi-refs";

export interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, string>;
  };
}

const SKIP_CONTAINER_TYPES = new Set(["code", "inlineCode", "link", "definition", "html"]);

function makeAdiRefNode(token: string, display: "inline" | "block"): MdastNode {
  return {
    type: "adiRef",
    data: {
      hName: "adi-ref",
      hProperties: {
        "data-token": token,
        "data-display": display,
      },
    },
  };
}

function splitTextNode(node: MdastNode): MdastNode[] | null {
  const value = node.value;
  if (!value || !value.includes("[[")) return null;
  const matches = findAdiRefMatches(value);
  if (matches.length === 0) return null;

  const out: MdastNode[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      out.push({ type: "text", value: value.slice(cursor, match.start) });
    }
    out.push(makeAdiRefNode(match.raw, match.ref.embed ? "block" : "inline"));
    cursor = match.end;
  }
  if (cursor < value.length) {
    out.push({ type: "text", value: value.slice(cursor) });
  }
  return out;
}

function isWhitespaceOnly(node: MdastNode): boolean {
  if (node.type === "break") return true;
  if (node.type === "text") return !node.value || /^\s*$/.test(node.value);
  return false;
}

function isBlockAdiRef(node: MdastNode): boolean {
  return node.type === "adiRef" && node.data?.hProperties?.["data-display"] === "block";
}

function transformParagraph(paragraph: MdastNode): MdastNode[] {
  const children = paragraph.children;
  if (!children || children.length === 0) return [paragraph];

  const hasAdiRef = children.some((child) => child.type === "adiRef");
  if (!hasAdiRef) return [paragraph];

  // Standalone paragraph containing only ADI reference tokens (and whitespace/linebreaks):
  // promote every token to a rich block card and unwrap the <p>.
  const onlyRefsAndSpace = children.every(
    (child) => child.type === "adiRef" || isWhitespaceOnly(child),
  );
  if (onlyRefsAndSpace) {
    return children
      .filter((child) => child.type === "adiRef")
      .map((child) => ({
        ...child,
        data: {
          ...child.data,
          hName: "adi-ref",
          hProperties: {
            ...child.data?.hProperties,
            "data-display": "block",
          },
        },
      }));
  }

  // If explicit `![[...]]` block embeds appear mixed with prose inside a paragraph,
  // split the paragraph around them so block cards never nest inside `<p>`.
  if (!children.some(isBlockAdiRef)) return [paragraph];

  const blocks: MdastNode[] = [];
  let inlineBuf: MdastNode[] = [];

  const flushInline = () => {
    while (inlineBuf.length > 0 && isWhitespaceOnly(inlineBuf[0])) inlineBuf.shift();
    while (inlineBuf.length > 0 && isWhitespaceOnly(inlineBuf[inlineBuf.length - 1])) {
      inlineBuf.pop();
    }
    if (inlineBuf.length > 0) {
      blocks.push({ type: "paragraph", children: inlineBuf });
      inlineBuf = [];
    }
  };

  for (const child of children) {
    if (isBlockAdiRef(child)) {
      flushInline();
      blocks.push(child);
    } else {
      inlineBuf.push(child);
    }
  }
  flushInline();

  return blocks.length > 0 ? blocks : [paragraph];
}

function walk(parent: MdastNode): void {
  if (!parent.children || SKIP_CONTAINER_TYPES.has(parent.type)) return;

  const nextChildren: MdastNode[] = [];
  for (const child of parent.children) {
    if (child.type === "text") {
      const split = splitTextNode(child);
      if (split) {
        nextChildren.push(...split);
      } else {
        nextChildren.push(child);
      }
      continue;
    }

    walk(child);

    if (child.type === "paragraph") {
      nextChildren.push(...transformParagraph(child));
    } else {
      nextChildren.push(child);
    }
  }
  parent.children = nextChildren;
}

/**
 * Remark plugin that turns `[[kind:target|Label]]` into inline `adi-ref` nodes and
 * standalone `[[...]]` lines or explicit `![[...]]` embeds into block `adi-ref` cards,
 * while ignoring code spans, fenced code blocks, and existing markdown links.
 */
export function remarkAdiRefs() {
  return (tree: MdastNode) => {
    walk(tree);
  };
}
