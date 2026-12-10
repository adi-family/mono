/*
 * A small syntax highlighter — everything CodeEditor knows about language.
 *
 * Hand-rolled on purpose: a grammar library would outweigh the rest of the component library,
 * and what gets edited or shown here is a handful of formats. Each language is a scanner, good enough to
 * make structure visible — not a parser, and never one that can fail on odd input.
 *
 * Every scanner is total: an unterminated string or comment runs to the end of input and is
 * still emitted, so no text can throw or lose characters. Concatenating the runs always
 * reproduces the source exactly, which is what keeps the painted layer under the caret.
 */

export type CodeLanguage = "sh" | "ts" | "tsx" | "json" | "py" | "toml" | "yaml" | "plain";

/** What a run of characters is, which is all the renderer needs to pick a colour. */
export type CodeToken =
  | "plain"
  | "comment"
  | "str"
  | "num"
  /** An assignment target or an object key — the left-hand side. */
  | "key"
  /** A language keyword or literal. */
  | "kw"
  /** A called function, a property being reached, or a shell `$expansion`. */
  | "func"
  | "punct";

export type CodeRun = readonly [token: CodeToken, text: string];

/**
 * Ink per token. Colour only — never a weight or a style, which would change glyph advances
 * and pull the editor's paint out from under its caret. Here rather than in a component, so
 * code reads the same wherever it is shown.
 */
export const codeTokenInk: Record<CodeToken, string> = {
  plain: "",
  comment: "text-muted-foreground",
  str: "text-emerald-700 dark:text-emerald-300",
  num: "text-orange-700 dark:text-orange-300",
  key: "text-sky-700 dark:text-sky-300",
  kw: "text-violet-700 dark:text-violet-300",
  func: "text-blue-700 dark:text-blue-300",
  punct: "text-muted-foreground",
};

export const codeLanguageLabels: Record<CodeLanguage, string> = {
  sh: "Shell",
  ts: "TypeScript",
  tsx: "TSX",
  json: "JSON",
  py: "Python",
  toml: "TOML",
  yaml: "YAML",
  plain: "Plain text",
};

const TS_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "of",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "yield",
]);
const SH_KEYWORDS = new Set([
  "case",
  "do",
  "done",
  "elif",
  "else",
  "esac",
  "exit",
  "export",
  "fi",
  "for",
  "function",
  "if",
  "in",
  "local",
  "read",
  "return",
  "select",
  "shift",
  "then",
  "until",
  "while",
]);

// The soft keywords (`match`, `case`, `type`) are left out: each is far more often a variable.
const PY_KEYWORDS = new Set([
  "False",
  "None",
  "True",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);
const PY_STRING_PREFIXES = new Set(["r", "b", "f", "u", "t", "rb", "br", "fr", "rf", "tr", "rt"]);

const isDigit = (c: string) => c >= "0" && c <= "9";
const isAlpha = (c: string) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
const isWord = (c: string) => isAlpha(c) || isDigit(c) || c === "_";

/** The index just past a run of characters satisfying `test`, starting at `i`. */
function past(source: string, i: number, test: (c: string) => boolean): number {
  while (i < source.length && test(source[i])) i += 1;
  return i;
}

/** The index just past the quoted string opening at `i`, honouring backslash escapes. */
function pastString(source: string, i: number): number {
  const quote = source[i];
  i += 1;
  while (i < source.length) {
    const c = source[i];
    i += 1;
    if (c === "\\" && i < source.length) i += 1;
    else if (c === quote) break;
  }
  return i;
}

type Emit = (token: CodeToken, from: number, to: number) => void;

function scanJson(source: string, emit: Emit) {
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === '"') {
      const next = pastString(source, i);
      // A string is a key when the next non-space character is a colon.
      const after = past(
        source,
        next,
        (ch) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r",
      );
      emit(source[after] === ":" ? "key" : "str", i, next);
      i = next;
    } else if (isDigit(c) || c === "-") {
      const next = past(
        source,
        i + 1,
        (ch) => isWord(ch) || ch === "." || ch === "-" || ch === "+",
      );
      emit("num", i, next);
      i = next;
    } else if (isAlpha(c)) {
      const next = past(source, i, isAlpha);
      const word = source.slice(i, next);
      emit(word === "true" || word === "false" || word === "null" ? "kw" : "plain", i, next);
      i = next;
    } else {
      emit("{}[],:".includes(c) ? "punct" : "plain", i, i + 1);
      i += 1;
    }
  }
}

const TS_REGEX_PREV_KEYWORDS = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

/**
 * The index just past a JS/TS regex literal `/pattern/flags` opening at `i`, or `null` if it
 * doesn't close before the end of the line (so an incomplete `/` never swallows the file).
 */
function pastTsRegex(source: string, i: number): number | null {
  let j = i + 1;
  let inClass = false;
  while (j < source.length) {
    const ch = source[j];
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "\\" && j + 1 < source.length && source[j + 1] !== "\n" && source[j + 1] !== "\r") {
      j += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      return past(source, j + 1, isAlpha);
    }
    j += 1;
  }
  return null;
}

/**
 * The index just past a JS/TS template literal opening at `i`, tracking nested `${...}`
 * expressions (including strings, regexes, comments, and nested template literals inside them).
 */
function pastTsTemplate(source: string, i: number): number {
  let j = i + 1;
  while (j < source.length) {
    const ch = source[j];
    if (ch === "\\" && j + 1 < source.length) {
      j += 2;
    } else if (ch === "`") {
      return j + 1;
    } else if (ch === "$" && source[j + 1] === "{") {
      j += 2;
      let depth = 1;
      let canRegex = true;
      while (j < source.length && depth > 0) {
        const inner = source[j];
        if (inner === "/" && source[j + 1] === "/") {
          j = past(source, j, (x) => x !== "\n");
        } else if (inner === "/" && source[j + 1] === "*") {
          const close = source.indexOf("*/", j + 2);
          j = close < 0 ? source.length : close + 2;
        } else if (inner === "/" && canRegex) {
          const end = pastTsRegex(source, j);
          if (end !== null) {
            j = end;
            canRegex = false;
          } else {
            j += 1;
            canRegex = true;
          }
        } else if (inner === '"' || inner === "'") {
          j = pastString(source, j);
          canRegex = false;
        } else if (inner === "`") {
          j = pastTsTemplate(source, j);
          canRegex = false;
        } else if (inner === "{") {
          depth += 1;
          j += 1;
          canRegex = true;
        } else if (inner === "}") {
          depth -= 1;
          j += 1;
          canRegex = false;
        } else if (inner === " " || inner === "\t" || inner === "\n" || inner === "\r") {
          j += 1;
        } else if (isAlpha(inner) || inner === "_" || inner === "$") {
          const next = past(source, j, (x) => isWord(x) || x === "$");
          canRegex = TS_REGEX_PREV_KEYWORDS.has(source.slice(j, next));
          j = next;
        } else if (isDigit(inner)) {
          j = past(source, j, (x) => isWord(x) || x === ".");
          canRegex = false;
        } else {
          canRegex = "([{:;,=!?&|^~+-*%<>".includes(inner);
          j += 1;
        }
      }
    } else {
      j += 1;
    }
  }
  return j;
}

function scanTs(source: string, emit: Emit) {
  let i = 0;
  // Whether `/` at the current position can start a regex literal rather than division.
  let canRegex = true;
  while (i < source.length) {
    const c = source[i];
    if (c === "/" && source[i + 1] === "/") {
      const next = past(source, i, (ch) => ch !== "\n");
      emit("comment", i, next);
      i = next;
    } else if (c === "/" && source[i + 1] === "*") {
      // A block comment runs to its closing `*/`, or to the end of input if never closed.
      const close = source.indexOf("*/", i + 2);
      const next = close < 0 ? source.length : close + 2;
      emit("comment", i, next);
      i = next;
    } else if (c === "/" && canRegex) {
      const next = pastTsRegex(source, i);
      if (next !== null) {
        emit("str", i, next);
        i = next;
        canRegex = false;
      } else {
        emit("plain", i, i + 1);
        i += 1;
        canRegex = true;
      }
    } else if (c === '"' || c === "'") {
      const next = pastString(source, i);
      emit("str", i, next);
      i = next;
      canRegex = false;
    } else if (c === "`") {
      const next = pastTsTemplate(source, i);
      emit("str", i, next);
      i = next;
      canRegex = false;
    } else if (isDigit(c)) {
      const next = past(source, i, (ch) => isWord(ch) || ch === ".");
      emit("num", i, next);
      i = next;
      canRegex = false;
    } else if (isAlpha(c) || c === "_" || c === "$") {
      const next = past(source, i, (ch) => isWord(ch) || ch === "$");
      const word = source.slice(i, next);
      let token: CodeToken = "plain";
      if (TS_KEYWORDS.has(word)) token = "kw";
      else {
        // A name is a `func` when it is called or reached through a dot — that covers both
        // `join(...)` and `process.env`, which is what a module is skimmed for.
        const after = past(source, next, (ch) => ch === " " || ch === "\t");
        if (source[after] === "(" || (i > 0 && source[i - 1] === ".")) token = "func";
      }
      emit(token, i, next);
      i = next;
      canRegex = TS_REGEX_PREV_KEYWORDS.has(word);
    } else {
      emit("{}[]();,.:".includes(c) ? "punct" : "plain", i, i + 1);
      if (c !== " " && c !== "\t" && c !== "\n" && c !== "\r") {
        canRegex = "([{:;,=!?&|^~+-*%<>".includes(c);
      }
      i += 1;
    }
  }
}

/** Whether `i` opens a word: nothing but whitespace or an operator precedes it. */
function atWordStart(source: string, i: number): boolean {
  return i === 0 || " \t\n;|&()".includes(source[i - 1]);
}

/** The index past a `$` expansion: `$NAME`, `${NAME:-default}` or `$(command)`. */
function pastExpansion(source: string, i: number): number {
  const open = source[i + 1];
  if (open !== "{" && open !== "(") return past(source, i + 1, isWord);
  const close = open === "{" ? "}" : ")";
  let depth = 0;
  let j = i + 1;
  while (j < source.length) {
    if (source[j] === open) depth += 1;
    else if (source[j] === close) {
      depth -= 1;
      if (depth === 0) return j + 1;
    }
    j += 1;
  }
  return j;
}

/**
 * Shell. Beyond comments and strings, the thing worth getting right is `$VARIABLE` expansion:
 * a code block's settings arrive that way, so they should stand out.
 */
function scanSh(source: string, emit: Emit) {
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === "#" && atWordStart(source, i)) {
      // A `#` opens a comment only at the start of a word: `${X#prefix}` and `a#b` are not comments.
      const next = past(source, i, (ch) => ch !== "\n");
      emit("comment", i, next);
      i = next;
    } else if (c === '"' || c === "'") {
      const next = pastString(source, i);
      emit("str", i, next);
      i = next;
    } else if (c === "$") {
      const next = pastExpansion(source, i);
      emit("func", i, next);
      i = next;
    } else if (isDigit(c) && (atWordStart(source, i) || source[i - 1] === "=")) {
      // A number opens a word or is assigned (`retries=3`); the digits in `file2` and `v1.2` are part of a name.
      const next = past(source, i, (ch) => isWord(ch) || ch === ".");
      emit("num", i, next);
      i = next;
    } else if (isAlpha(c) || c === "_") {
      const next = past(source, i, (ch) => isWord(ch) || ch === "-");
      // `name=value` — the assignment target reads like a key.
      emit(
        SH_KEYWORDS.has(source.slice(i, next)) ? "kw" : source[next] === "=" ? "key" : "plain",
        i,
        next,
      );
      i = next;
    } else {
      emit("|&;()<>{}".includes(c) ? "punct" : "plain", i, i + 1);
      i += 1;
    }
  }
}

/**
 * The index just past the Python string whose opening quote is at `i`. Three quotes open a
 * string that runs across lines to the same three; one quote opens a string that ends with its
 * line, so an apostrophe left open colours a line instead of the rest of the cell.
 */
function pastPyString(source: string, i: number): number {
  const quote = source[i];
  const triple = source.startsWith(quote.repeat(3), i);
  i += triple ? 3 : 1;
  while (i < source.length) {
    const c = source[i];
    if (c === "\\" && i + 1 < source.length) i += 2;
    else if (triple && source.startsWith(quote.repeat(3), i)) return i + 3;
    else if (!triple && c === quote) return i + 1;
    else if (!triple && c === "\n") return i;
    else i += 1;
  }
  return i;
}

/**
 * Python. What a cell is skimmed for is what it calls and what it binds, so a called or dotted
 * name is a `func` and a name being assigned — a variable or a keyword argument — is a `key`.
 */
function scanPy(source: string, emit: Emit) {
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === "#") {
      const next = past(source, i, (ch) => ch !== "\n");
      emit("comment", i, next);
      i = next;
    } else if (c === '"' || c === "'") {
      const next = pastPyString(source, i);
      emit("str", i, next);
      i = next;
    } else if (isDigit(c) || (c === "." && isDigit(source[i + 1] ?? ""))) {
      const next = past(source, i, (ch) => isWord(ch) || ch === ".");
      emit("num", i, next);
      i = next;
    } else if (
      c === "@" &&
      isAlpha(source[i + 1] ?? "") &&
      source.slice(source.lastIndexOf("\n", i - 1) + 1, i).trim() === ""
    ) {
      // A decorator: an `@` that opens its line. Anywhere else it is matrix multiplication.
      const next = past(source, i + 1, (ch) => isWord(ch) || ch === ".");
      emit("func", i, next);
      i = next;
    } else if (isAlpha(c) || c === "_") {
      const next = past(source, i, isWord);
      const word = source.slice(i, next);
      const quote = source[next];
      if ((quote === '"' || quote === "'") && PY_STRING_PREFIXES.has(word.toLowerCase())) {
        // `f"…"`, `rb'…'`: the prefix is part of the string.
        const end = pastPyString(source, next);
        emit("str", i, end);
        i = end;
        continue;
      }
      let token: CodeToken = "plain";
      if (PY_KEYWORDS.has(word)) token = "kw";
      else {
        const after = past(source, next, (ch) => ch === " " || ch === "\t");
        if (source[after] === "(" || (i > 0 && source[i - 1] === ".")) token = "func";
        else if (source[after] === "=" && source[after + 1] !== "=") {
          // In `retries: int = 3` the name before the `=` is the annotation; what is bound came before the colon.
          let before = i - 1;
          while (before >= 0 && (source[before] === " " || source[before] === "\t")) before -= 1;
          if (source[before] !== ":") token = "key";
        }
      }
      emit(token, i, next);
      i = next;
    } else {
      emit("{}[]();,.:".includes(c) ? "punct" : "plain", i, i + 1);
      i += 1;
    }
  }
}

/**
 * The index just past a TOML string opening at `i`. Double-quoted strings honour backslash
 * escapes; single-quoted literal strings do not. Triple-quoted forms span lines; single-quoted
 * forms stop at the end of their line so an unclosed quote never colours the rest of the file.
 */
function pastTomlString(source: string, i: number): number {
  const quote = source[i];
  const basic = quote === '"';
  const triple = source.startsWith(quote.repeat(3), i);
  i += triple ? 3 : 1;
  while (i < source.length) {
    const c = source[i];
    if (basic && c === "\\" && i + 1 < source.length) i += 2;
    else if (triple && source.startsWith(quote.repeat(3), i)) {
      // TOML allows up to two extra quotes immediately before the closing delimiter (e.g. `""""""`).
      let end = i + 3;
      while (end < source.length && end < i + 5 && source[end] === quote) end += 1;
      return end;
    } else if (!triple && c === quote) return i + 1;
    else if (!triple && c === "\n") return i;
    else i += 1;
  }
  return i;
}

const isTomlBareKey = (c: string) => isWord(c) || c === "-";

/** Whether `i` is the first non-blank character on its line. */
function atLineStart(source: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && (source[j] === " " || source[j] === "\t")) j -= 1;
  return j < 0 || source[j] === "\n";
}

/** Whether a key token ending at `next` is followed on the same line by `=` or `.` (dotted key). */
function followedByKeyOp(source: string, next: number): boolean {
  let j = next;
  while (j < source.length) {
    j = past(source, j, (ch) => ch === " " || ch === "\t");
    const c = source[j];
    if (c === "=") return true;
    if (c !== ".") return false;
    j = past(source, j + 1, (ch) => ch === " " || ch === "\t");
    const seg = source[j];
    if (!seg || seg === "\n") return false;
    if (seg === '"' || seg === "'") j = pastTomlString(source, j);
    else if (isTomlBareKey(seg)) j = past(source, j, isTomlBareKey);
    else return false;
  }
  return false;
}

/**
 * TOML. Table headers (`[section]`, `[[array]]`), bare and quoted keys, strings, booleans,
 * numbers/dates, and `#` comments.
 */
function scanToml(source: string, emit: Emit) {
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === "#") {
      const next = past(source, i, (ch) => ch !== "\n");
      emit("comment", i, next);
      i = next;
    } else if (c === "[" && atLineStart(source, i)) {
      const double = source[i + 1] === "[";
      const openEnd = i + (double ? 2 : 1);
      emit("punct", i, openEnd);
      i = openEnd;
      // Scan the table header until its closing `]` / `]]` or end of line.
      while (i < source.length && source[i] !== "\n") {
        const ch = source[i];
        if (ch === "]") {
          const closeEnd = double && source[i + 1] === "]" ? i + 2 : i + 1;
          emit("punct", i, closeEnd);
          i = closeEnd;
          break;
        }
        if (ch === "#") {
          const next = past(source, i, (x) => x !== "\n");
          emit("comment", i, next);
          i = next;
          break;
        }
        if (ch === '"' || ch === "'") {
          const next = pastTomlString(source, i);
          emit("func", i, next);
          i = next;
        } else if (isTomlBareKey(ch)) {
          const next = past(source, i, isTomlBareKey);
          emit("func", i, next);
          i = next;
        } else {
          emit(ch === "." ? "punct" : "plain", i, i + 1);
          i += 1;
        }
      }
    } else if (c === '"' || c === "'") {
      const triple = source.startsWith(c.repeat(3), i);
      const next = pastTomlString(source, i);
      emit(!triple && followedByKeyOp(source, next) ? "key" : "str", i, next);
      i = next;
    } else if (
      isDigit(c) ||
      ((c === "+" || c === "-") &&
        (isDigit(source[i + 1] ?? "") ||
          source.startsWith("inf", i + 1) ||
          source.startsWith("nan", i + 1)))
    ) {
      const next = past(
        source,
        i + 1,
        (ch) => isWord(ch) || ch === "." || ch === "-" || ch === "+" || ch === ":",
      );
      // A bare key starting with digits (e.g. `1234 = "x"` or `2026-01 = "x"`) is still a key.
      const isKey = followedByKeyOp(source, next);
      emit(isKey ? "key" : "num", i, next);
      i = next;
    } else if (isTomlBareKey(c)) {
      const next = past(source, i, isTomlBareKey);
      const word = source.slice(i, next);
      if (followedByKeyOp(source, next)) emit("key", i, next);
      else if (word === "true" || word === "false") emit("kw", i, next);
      else if (word === "inf" || word === "nan") emit("num", i, next);
      else emit("plain", i, next);
      i = next;
    } else {
      emit("[]{}.,=".includes(c) ? "punct" : "plain", i, i + 1);
      i += 1;
    }
  }
}

const YAML_KEYWORDS = new Set([
  "true",
  "false",
  "null",
  "True",
  "False",
  "Null",
  "TRUE",
  "FALSE",
  "NULL",
  "~",
]);

/** The index just past a YAML single-quoted string (`''` escapes a literal `'`). */
function pastYamlSingleString(source: string, i: number): number {
  i += 1;
  while (i < source.length) {
    if (source[i] === "'") {
      if (source[i + 1] === "'") i += 2;
      else return i + 1;
    } else if (source[i] === "\n") {
      return i;
    } else {
      i += 1;
    }
  }
  return i;
}

/** Whether `:` at `i` is a YAML mapping separator (followed by whitespace, newline, or EOF). */
function isYamlColon(source: string, i: number): boolean {
  if (source[i] !== ":") return false;
  const next = source[i + 1];
  return next === undefined || next === " " || next === "\t" || next === "\n" || next === "\r";
}

const isYamlKeyChar = (c: string) => isWord(c) || c === "-" || c === "." || c === "/";

/**
 * YAML. Mapping keys, comments, quoted strings, anchors/aliases/tags, booleans/nulls,
 * numbers/dates, document markers, and flow punctuation.
 */
function scanYaml(source: string, emit: Emit) {
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (
      c === "#" &&
      (i === 0 || source[i - 1] === " " || source[i - 1] === "\t" || source[i - 1] === "\n")
    ) {
      const next = past(source, i, (ch) => ch !== "\n");
      emit("comment", i, next);
      i = next;
    } else if (
      atLineStart(source, i) &&
      (source.startsWith("---", i) || source.startsWith("...", i)) &&
      (i + 3 >= source.length ||
        source[i + 3] === " " ||
        source[i + 3] === "\t" ||
        source[i + 3] === "\n" ||
        source[i + 3] === "\r")
    ) {
      emit("punct", i, i + 3);
      i += 3;
    } else if (c === '"') {
      const next = pastString(source, i);
      const after = past(source, next, (ch) => ch === " " || ch === "\t");
      emit(isYamlColon(source, after) ? "key" : "str", i, next);
      i = next;
    } else if (c === "'") {
      const next = pastYamlSingleString(source, i);
      const after = past(source, next, (ch) => ch === " " || ch === "\t");
      emit(isYamlColon(source, after) ? "key" : "str", i, next);
      i = next;
    } else if ((c === "&" || c === "*") && isYamlKeyChar(source[i + 1] ?? "")) {
      const next = past(source, i + 1, isYamlKeyChar);
      emit("func", i, next);
      i = next;
    } else if (c === "!" && source[i + 1] && !" \t\n\r".includes(source[i + 1])) {
      const next = past(source, i + 1, (ch) => !" \t\n\r,[]{}".includes(ch));
      emit("func", i, next);
      i = next;
    } else if (
      c === "-" &&
      (source[i + 1] === " " ||
        source[i + 1] === "\t" ||
        source[i + 1] === "\n" ||
        i + 1 >= source.length)
    ) {
      emit("punct", i, i + 1);
      i += 1;
    } else if (isDigit(c) || ((c === "+" || c === "-") && isDigit(source[i + 1] ?? ""))) {
      const next = past(
        source,
        i + 1,
        (ch) => isWord(ch) || ch === "." || ch === "-" || ch === "+" || ch === ":",
      );
      // Trim trailing `:` if it acts as a mapping separator (e.g. `8080: http`).
      let end = next;
      if (end > i + 1 && source[end - 1] === ":" && isYamlColon(source, end - 1)) {
        end -= 1;
      }
      const after = past(source, end, (ch) => ch === " " || ch === "\t");
      emit(isYamlColon(source, after) ? "key" : "num", i, end);
      i = end;
    } else if (c === "~" && (i + 1 >= source.length || " \t\n\r,]}".includes(source[i + 1]))) {
      emit("kw", i, i + 1);
      i += 1;
    } else if (isAlpha(c) || c === "_") {
      const next = past(source, i, isYamlKeyChar);
      const after = past(source, next, (ch) => ch === " " || ch === "\t");
      if (isYamlColon(source, after)) {
        emit("key", i, next);
      } else {
        const word = source.slice(i, next);
        emit(YAML_KEYWORDS.has(word) ? "kw" : "plain", i, next);
      }
      i = next;
    } else {
      emit("[]{},:?".includes(c) ? "punct" : "plain", i, i + 1);
      i += 1;
    }
  }
}

/** Whether `<` at `i` opens a JSX fragment (`<>`) or tag (`<div`, `<Foo.Bar`). */
function isJsxOpen(source: string, i: number): boolean {
  const next = source[i + 1];
  if (!next) return false;
  if (next === ">") return true;
  if (!isAlpha(next) && next !== "_" && next !== "$") return false;
  const end = past(source, i + 1, (ch) => isWord(ch) || ch === "$" || ch === "." || ch === "-");
  const after = source[end];
  return (
    after === undefined ||
    after === ">" ||
    after === "/" ||
    after === " " ||
    after === "\t" ||
    after === "\n" ||
    after === "\r"
  );
}

/**
 * TSX / JSX. Extends TypeScript scanning with JSX tags, attributes, fragments, and children text
 * (so prose apostrophes like `<p>It's ready</p>` never open a JS string).
 */
function scanTsx(source: string, emit: Emit) {
  type Frame = { kind: "children" } | { kind: "expr"; braces: number };
  const stack: Frame[] = [];
  let i = 0;
  let canRegex = true;

  /** Scan a JSX opening tag `<Tag attr="v" onClick={...}>` or fragment `<>`. */
  function scanOpenTag() {
    if (source[i + 1] === ">") {
      emit("punct", i, i + 2);
      i += 2;
      stack.push({ kind: "children" });
      return;
    }
    emit("punct", i, i + 1);
    i += 1;
    const nameEnd = past(source, i, (ch) => isWord(ch) || ch === "$" || ch === "." || ch === "-");
    if (nameEnd > i) {
      emit("func", i, nameEnd);
      i = nameEnd;
    }
    // Scan attributes until `>` or `/>`.
    while (i < source.length) {
      const ch = source[i];
      if (ch === "/" && source[i + 1] === ">") {
        emit("punct", i, i + 2);
        i += 2;
        canRegex = false;
        return;
      }
      if (ch === ">") {
        emit("punct", i, i + 1);
        i += 1;
        stack.push({ kind: "children" });
        return;
      }
      if (ch === '"' || ch === "'") {
        const next = pastString(source, i);
        emit("str", i, next);
        i = next;
      } else if (ch === "{") {
        emit("punct", i, i + 1);
        i += 1;
        // Scan balanced TS expression inside JSX attribute `{...}`.
        const exprEnd = scanEmbeddedExpr();
        i = exprEnd;
      } else if (ch === "/" && source[i + 1] === "/") {
        const next = past(source, i, (x) => x !== "\n");
        emit("comment", i, next);
        i = next;
      } else if (ch === "/" && source[i + 1] === "*") {
        const close = source.indexOf("*/", i + 2);
        const next = close < 0 ? source.length : close + 2;
        emit("comment", i, next);
        i = next;
      } else if (isAlpha(ch) || ch === "_" || ch === "$") {
        const next = past(source, i, (x) => isWord(x) || x === "$" || x === "-" || x === ":");
        emit("key", i, next);
        i = next;
      } else {
        emit(ch === "=" ? "punct" : "plain", i, i + 1);
        i += 1;
      }
    }
  }

  /** Scan a balanced TS expression inside `{...}` until its closing `}`, emitting tokens. */
  function scanEmbeddedExpr(): number {
    const startDepth = stack.length;
    stack.push({ kind: "expr", braces: 1 });
    canRegex = true;
    while (i < source.length && stack.length > startDepth) {
      step();
    }
    return i;
  }

  function step() {
    const top = stack[stack.length - 1];
    if (top?.kind === "children") {
      const c = source[i];
      if (c === "<" && source[i + 1] === "/") {
        emit("punct", i, i + 2);
        i += 2;
        const nameEnd = past(
          source,
          i,
          (ch) => isWord(ch) || ch === "$" || ch === "." || ch === "-",
        );
        if (nameEnd > i) {
          emit("func", i, nameEnd);
          i = nameEnd;
        }
        const ws = past(source, i, (ch) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r");
        if (ws > i) {
          emit("plain", i, ws);
          i = ws;
        }
        if (source[i] === ">") {
          emit("punct", i, i + 1);
          i += 1;
        }
        stack.pop();
        canRegex = false;
        return;
      }
      if (c === "<" && isJsxOpen(source, i)) {
        scanOpenTag();
        return;
      }
      if (c === "{") {
        emit("punct", i, i + 1);
        i += 1;
        stack.push({ kind: "expr", braces: 1 });
        canRegex = true;
        return;
      }
      const next = past(source, i + 1, (ch) => ch !== "<" && ch !== "{");
      emit("plain", i, next);
      i = next;
      return;
    }

    const c = source[i];
    if (c === "/" && source[i + 1] === "/") {
      const next = past(source, i, (ch) => ch !== "\n");
      emit("comment", i, next);
      i = next;
    } else if (c === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      const next = close < 0 ? source.length : close + 2;
      emit("comment", i, next);
      i = next;
    } else if (c === "<" && canRegex && isJsxOpen(source, i)) {
      scanOpenTag();
    } else if (c === "/" && canRegex) {
      const next = pastTsRegex(source, i);
      if (next !== null) {
        emit("str", i, next);
        i = next;
        canRegex = false;
      } else {
        emit("plain", i, i + 1);
        i += 1;
        canRegex = true;
      }
    } else if (c === '"' || c === "'") {
      const next = pastString(source, i);
      emit("str", i, next);
      i = next;
      canRegex = false;
    } else if (c === "`") {
      const next = pastTsTemplate(source, i);
      emit("str", i, next);
      i = next;
      canRegex = false;
    } else if (isDigit(c)) {
      const next = past(source, i, (ch) => isWord(ch) || ch === ".");
      emit("num", i, next);
      i = next;
      canRegex = false;
    } else if (isAlpha(c) || c === "_" || c === "$") {
      const next = past(source, i, (ch) => isWord(ch) || ch === "$");
      const word = source.slice(i, next);
      let token: CodeToken = "plain";
      if (TS_KEYWORDS.has(word)) token = "kw";
      else {
        const after = past(source, next, (ch) => ch === " " || ch === "\t");
        if (source[after] === "(" || (i > 0 && source[i - 1] === ".")) token = "func";
      }
      emit(token, i, next);
      i = next;
      canRegex = TS_REGEX_PREV_KEYWORDS.has(word);
    } else {
      if (top?.kind === "expr") {
        if (c === "{") top.braces += 1;
        else if (c === "}") {
          top.braces -= 1;
          if (top.braces === 0) {
            emit("punct", i, i + 1);
            i += 1;
            stack.pop();
            canRegex = false;
            return;
          }
        }
      }
      emit("{}[]();,.:".includes(c) ? "punct" : "plain", i, i + 1);
      if (c !== " " && c !== "\t" && c !== "\n" && c !== "\r") {
        canRegex = "([{:;,=!?&|^~+-*%<>".includes(c);
      }
      i += 1;
    }
  }

  while (i < source.length) {
    step();
  }
}

const scanners: Record<Exclude<CodeLanguage, "plain">, (source: string, emit: Emit) => void> = {
  sh: scanSh,
  ts: scanTs,
  tsx: scanTsx,
  json: scanJson,
  py: scanPy,
  toml: scanToml,
  yaml: scanYaml,
};

/** Beyond this the text is painted plain: highlighting is an enhancement, never a gate. */
export const highlightLimit = 400_000;

/**
 * Split `source` into consecutive `[token, text]` runs. Neighbouring runs of one token are
 * merged, so the DOM gets a handful of spans per line instead of one per character.
 */
export function highlightCode(language: CodeLanguage, source: string): CodeRun[] {
  if (!source) return [];
  const scan =
    language === "plain" || source.length > highlightLimit ? undefined : scanners[language];
  if (!scan) return [["plain", source]];
  const runs: [CodeToken, number, number][] = [];
  scan(source, (token, from, to) => {
    if (to <= from) return;
    const last = runs[runs.length - 1];
    if (last && last[0] === token) last[2] = to;
    else runs.push([token, from, to]);
  });
  return runs.map(([token, from, to]) => [token, source.slice(from, to)]);
}
