const FENCED_CODE_RE =
  /(^|\n)[ \t]*(`{3,}|~{3,})([^\n]*)(?:\n([\s\S]*?))?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g;
const INLINE_CODE_RE = /(?<!`)(`+)(?!`)((?:(?!\n\n)[\s\S])+?)(?<!`)\1(?!`)/g;

const HORIZONTAL_RULE_RE = /^[ \t]*(?:[-*_][ \t]*){3,}$/gm;
const TABLE_SEPARATOR_RE =
  /^[ \t]*\|?(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*:?-{1,}:?[ \t]*\|?[ \t]*$/gm;
const TABLE_ROW_RE = /^[ \t]*\|(.+)\|[ \t]*$/gm;
const BLOCKQUOTE_RE = /^[ \t]*(?:>[ \t]?)+/gm;
const HEADING_RE = /^[ \t]*#{1,6}[ \t]+/gm;
const HEADING_TRAILING_RE = /[ \t]+#+[ \t]*$/gm;
const LIST_BULLET_RE = /^[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?/gm;

const IMAGE_RE = /!\[([^\]]*)\]\((?:[^()\s]+|\([^()\s]*\))+(?:\s+(?:"[^"]*"|'[^']*'))?\)/g;
const LINK_RE = /\[([^\]]+)\]\((?:[^()\s]+|\([^()\s]*\))+(?:\s+(?:"[^"]*"|'[^']*'))?\)/g;
const AUTOLINK_URL_RE = /<(https?:\/\/[^\s<>]+)>/g;
const AUTOLINK_MAILTO_RE = /<mailto:([^\s<>]+)>/gi;

const STRIKETHROUGH_RE = /~~(?=\S)((?:(?!\n\n)[\s\S])*?\S)~~/g;
const BOLD_ITALIC_STAR_RE = /\*\*\*(?=\S)((?:(?!\n\n)[\s\S])*?\S)\*\*\*/g;
const BOLD_STAR_RE = /\*\*(?=\S)((?:(?!\n\n)[\s\S])*?\S)\*\*/g;
const ITALIC_STAR_RE = /(?<!\*)\*(?![*\s])((?:(?!\n\n)[\s\S])*?[^\s*])\*(?!\*)/g;
const BOLD_ITALIC_UNDER_RE =
  /(?<![\p{L}\p{N}_])___(?=\S)((?:(?!\n\n)[\s\S])*?\S)___(?![\p{L}\p{N}_])/gu;
const BOLD_UNDER_RE = /(?<![\p{L}\p{N}_])__(?=\S)((?:(?!\n\n)[\s\S])*?\S)__(?![\p{L}\p{N}_])/gu;
const ITALIC_UNDER_RE =
  /(?<![\p{L}\p{N}_])_(?![_\s])((?:(?!\n\n)[\s\S])*?[^\s_])_(?![\p{L}\p{N}_])/gu;

const ESCAPED_PUNCT_RE = /\\([\\`*_{}[\]()#+\-.!~|>])/g;
const SNIPPET_INFO_RE = /^\s*(?:adi-ui|adi-snippet)\b/i;
const SNIPPET_TITLE_RE = /\btitle=(?:"([^"]*)"|'([^']*)')/i;

function pickSentinel(text: string): [string, string] {
  // Private-use codepoints are non-whitespace and non-word (\p{Co}), so surrounding
  // markdown delimiters like **`code`** or __`code`__ still match across stashed spans.
  let open = "\uE000";
  let close = "\uE001";
  while (text.includes(open) || text.includes(close)) {
    open += "\uE000";
    close += "\uE001";
  }
  return [open, close];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strip CommonMark / GFM formatting syntax so message previews read as plain text while
 * keeping code contents, snake_case identifiers, and ordinary punctuation intact.
 */
export function stripMarkdown(text: string): string {
  if (!text) return "";

  const [open, close] = pickSentinel(text);
  const stashed: string[] = [];
  const stash = (value: string): string => {
    const index = stashed.length;
    stashed.push(value);
    return `${open}${index}${close}`;
  };

  let out = text.replace(/\r\n?/g, "\n");

  // Stash fenced code blocks first so internal markdown-like characters stay intact.
  out = out.replace(
    FENCED_CODE_RE,
    (_full, lead: string, _fence: string, info: string, body = "") => {
      if (SNIPPET_INFO_RE.test(info)) {
        const titleMatch = info.match(SNIPPET_TITLE_RE);
        const title = (titleMatch?.[1] ?? titleMatch?.[2] ?? "").trim();
        return title ? `${lead}${stash(title)}` : lead;
      }
      const trimmed = body.trim();
      return trimmed ? `${lead}${stash(trimmed)}` : lead;
    },
  );

  // Stash inline code spans before stripping emphasis so **`backend-2`** becomes backend-2
  // while `*.adi` and `foo_bar` keep their inner characters verbatim.
  out = out.replace(INLINE_CODE_RE, (_full, _ticks: string, content: string) => {
    const normalized = content.replace(/^ (.*[^ ]) $/, "$1");
    return stash(normalized);
  });

  // Stash backslash-escaped punctuation before markdown rules so \*literal\* stays *literal*.
  out = out.replace(ESCAPED_PUNCT_RE, (_full, char: string) => stash(char));

  // Block-level markers.
  out = out
    .replace(HORIZONTAL_RULE_RE, "")
    .replace(TABLE_SEPARATOR_RE, "")
    .replace(TABLE_ROW_RE, (_full, inner: string) => inner.replace(/\|/g, " "))
    .replace(BLOCKQUOTE_RE, "")
    .replace(HEADING_RE, "")
    .replace(HEADING_TRAILING_RE, "")
    .replace(LIST_BULLET_RE, "");

  // Images before links so linked images [![alt](img)](url) unwrap to alt.
  out = out
    .replace(IMAGE_RE, (_full, alt: string) => {
      const gifMatch = alt.trim().match(/^gif(?::\s*(.*))?$/i);
      if (gifMatch) {
        const title = (gifMatch[1] ?? "").trim();
        return title ? `GIF · ${title}` : "GIF";
      }
      return alt;
    })
    .replace(LINK_RE, "$1")
    .replace(AUTOLINK_URL_RE, "$1")
    .replace(AUTOLINK_MAILTO_RE, "$1");

  // Unwrap nested inline formatting (e.g. **_text_**, ~~**text**~~) until stable.
  for (let pass = 0; pass < 5; pass++) {
    const next = out
      .replace(STRIKETHROUGH_RE, "$1")
      .replace(BOLD_ITALIC_STAR_RE, "$1")
      .replace(BOLD_STAR_RE, "$1")
      .replace(ITALIC_STAR_RE, "$1")
      .replace(BOLD_ITALIC_UNDER_RE, "$1")
      .replace(BOLD_UNDER_RE, "$1")
      .replace(ITALIC_UNDER_RE, "$1");
    if (next === out) break;
    out = next;
  }

  if (stashed.length > 0) {
    const placeholderRe = new RegExp(`${escapeRegExp(open)}(\\d+)${escapeRegExp(close)}`, "g");
    out = out.replace(placeholderRe, (_full, idx: string) => stashed[Number(idx)] ?? "");
  }

  return out;
}
