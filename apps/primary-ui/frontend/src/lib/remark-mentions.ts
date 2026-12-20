import type { MdastNode } from "./remark-adi-refs";

const SKIP_CONTAINER_TYPES = new Set([
  "code",
  "inlineCode",
  "link",
  "definition",
  "html",
  "adiRef",
  "adiMention",
]);

export interface MentionMatch {
  start: number;
  end: number;
  handle: string;
}

/**
 * Find `@handle` (including `@node:agent`) mentions in a plain markdown text node.
 * Ignores emails (`foo@bar.com`), npm scopes (`@tanstack/react-query`), and trailing punctuation.
 */
export function findMentionMatches(text: string): MentionMatch[] {
  if (!text || !text.includes("@")) return [];
  const matches: MentionMatch[] = [];
  const pattern = /(^|[^a-zA-Z0-9._:@-])@([a-zA-Z0-9][a-zA-Z0-9._:-]*)/g;
  for (const match of text.matchAll(pattern)) {
    if (match.index === undefined) continue;
    const prefix = match[1] ?? "";
    const rawHandle = match[2] ?? "";
    const atIndex = match.index + prefix.length;
    const rawEnd = atIndex + 1 + rawHandle.length;
    // Skip npm-style scopes like `@tanstack/react-query` or path segments.
    if (text[rawEnd] === "/") continue;

    const handle = rawHandle.replace(/[.:]+$/, "");
    if (!handle) continue;
    const end = atIndex + 1 + handle.length;
    matches.push({ start: atIndex, end, handle });
  }
  return matches;
}

function splitMentions(node: MdastNode): MdastNode[] | null {
  const value = node.value;
  if (!value || !value.includes("@")) return null;
  const matches = findMentionMatches(value);
  if (matches.length === 0) return null;

  const out: MdastNode[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      out.push({ type: "text", value: value.slice(cursor, match.start) });
    }
    out.push({
      type: "adiMention",
      data: {
        hName: "adi-mention",
        hProperties: {
          "data-handle": match.handle,
        },
      },
    });
    cursor = match.end;
  }
  if (cursor < value.length) {
    out.push({ type: "text", value: value.slice(cursor) });
  }
  return out;
}

function walk(parent: MdastNode): void {
  if (!parent.children || SKIP_CONTAINER_TYPES.has(parent.type)) return;
  const nextChildren: MdastNode[] = [];
  for (const child of parent.children) {
    if (child.type === "text") {
      const split = splitMentions(child);
      if (split) {
        nextChildren.push(...split);
      } else {
        nextChildren.push(child);
      }
      continue;
    }
    walk(child);
    nextChildren.push(child);
  }
  parent.children = nextChildren;
}

/** Remark plugin that promotes `@handle` and `@node:agent` tokens into `<adi-mention>` nodes. */
export function remarkMentions() {
  return (tree: MdastNode) => {
    walk(tree);
  };
}
