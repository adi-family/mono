import { useRef } from "react";
import {
  Bold,
  CheckSquare,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  Link as LinkIcon,
  List,
  Quote,
  Table as TableIcon,
} from "lucide-react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

import { Button, CodeEditor, cn } from "@design-system/ui";

interface MarkdownViewerProps {
  path: string;
  value: string;
  mode: "split" | "view";
  onChange?: (next: string) => void;
}

/** Toggle the N-th markdown task checkbox (`- [ ]` <-> `- [x]`) in `source`. */
function toggleTaskCheckbox(source: string, checkboxIndex: number): string {
  let seen = 0;
  return source.replace(/^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\])/gm, (match, pre, mark, post) => {
    const current = seen;
    seen += 1;
    if (current !== checkboxIndex) return match;
    return `${pre}${mark === " " ? "x" : " "}${post}`;
  });
}

function RenderedMarkdown({
  content,
  interactiveCheckboxes,
  onToggleCheckbox,
}: {
  content: string;
  interactiveCheckboxes?: boolean;
  onToggleCheckbox?: (index: number) => void;
}) {
  let checkboxCounter = 0;

  return (
    <div className="prose prose-sm dark:prose-invert max-w-none space-y-3 text-sm leading-relaxed">
      <Markdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        components={{
          h1: ({ children }) => (
            <h1 className="border-border mt-4 mb-2 border-b pb-1.5 text-2xl font-bold tracking-tight first:mt-0">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="border-border/60 mt-5 mb-2 border-b pb-1 text-xl font-semibold tracking-tight">
              {children}
            </h2>
          ),
          h3: ({ children }) => <h3 className="mt-4 mb-1.5 text-base font-semibold">{children}</h3>,
          p: ({ children }) => <p className="leading-relaxed">{children}</p>,
          ul: ({ children }) => <ul className="list-disc space-y-1 pl-5">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal space-y-1 pl-5">{children}</ol>,
          blockquote: ({ children }) => (
            <blockquote className="border-primary/40 text-muted-foreground border-l-3 pl-3 italic">
              {children}
            </blockquote>
          ),
          code: ({ className, children, ...props }) => {
            const isBlock = Boolean(className);
            if (isBlock) {
              return (
                <code className={cn("font-mono text-xs", className)} {...props}>
                  {children}
                </code>
              );
            }
            return (
              <code className="bg-muted rounded px-1.5 py-0.5 font-mono text-xs" {...props}>
                {children}
              </code>
            );
          },
          pre: ({ children }) => (
            <pre className="bg-muted/60 border-border overflow-x-auto rounded-lg border p-3 font-mono text-xs">
              {children}
            </pre>
          ),
          table: ({ children }) => (
            <div className="overflow-x-auto">
              <table className="border-border w-full border-collapse rounded-md border text-xs">
                {children}
              </table>
            </div>
          ),
          th: ({ children }) => (
            <th className="bg-muted/60 border-border border px-3 py-1.5 text-left font-semibold">
              {children}
            </th>
          ),
          td: ({ children }) => <td className="border-border border px-3 py-1.5">{children}</td>,
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="text-primary underline underline-offset-2"
            >
              {children}
            </a>
          ),
          input: ({ type, checked }) => {
            if (type !== "checkbox") return null;
            const idx = checkboxCounter;
            checkboxCounter += 1;
            return (
              <input
                type="checkbox"
                checked={Boolean(checked)}
                readOnly={!interactiveCheckboxes}
                onChange={() => {
                  if (interactiveCheckboxes && onToggleCheckbox) {
                    onToggleCheckbox(idx);
                  }
                }}
                className={cn(
                  "accent-primary mr-2 align-middle",
                  interactiveCheckboxes ? "cursor-pointer" : "cursor-default",
                )}
              />
            );
          },
        }}
      >
        {content}
      </Markdown>
    </div>
  );
}

export function MarkdownViewer({ path, value, mode, onChange }: MarkdownViewerProps) {
  const editorWrapRef = useRef<HTMLDivElement>(null);

  if (mode === "view") {
    return (
      <div data-slot="markdown-view" className="min-h-0 flex-1 overflow-y-auto px-6 py-6 sm:px-10">
        <article className="mx-auto max-w-3xl">
          <RenderedMarkdown content={value} />
        </article>
      </div>
    );
  }

  function getEditorTextarea(): HTMLTextAreaElement | null {
    return (
      editorWrapRef.current?.querySelector<HTMLTextAreaElement>(
        '[data-slot="code-editor-input"]',
      ) ?? null
    );
  }

  /**
   * Apply a range replacement via `execCommand("insertText")` so WebKit/WKWebView keeps its
   * native undo stack active (which allows macOS Edit > Undo / Cmd+Z to fire), falling back to
   * controlled state updates if the command is unsupported.
   */
  function applyRangeEdit(
    from: number,
    to: number,
    replacement: string,
    selStart: number,
    selEnd: number,
  ) {
    const el = getEditorTextarea();
    if (!el || !onChange) return;
    el.focus();
    el.setSelectionRange(from, to);
    const inserted =
      replacement.length > 0
        ? document.execCommand("insertText", false, replacement)
        : from === to || document.execCommand("delete");
    if (!inserted) {
      const next = `${value.slice(0, from)}${replacement}${value.slice(to)}`;
      onChange(next);
    }
    window.requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(selStart, selEnd);
      el.dispatchEvent(new Event("select"));
    });
  }

  function wrapSelection(before: string, after = "", placeholder = "text") {
    const el = getEditorTextarea();
    if (!el || !onChange) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const selected = value.slice(start, end) || placeholder;
    const replacement = `${before}${selected}${after}`;
    applyRangeEdit(
      start,
      end,
      replacement,
      start + before.length,
      start + before.length + selected.length,
    );
  }

  function setHeading(level: 1 | 2 | 3) {
    const el = getEditorTextarea();
    if (!el || !onChange) return;
    const start = el.selectionStart;
    const lineStart = value.lastIndexOf("\n", start - 1) + 1;
    const lineEndIdx = value.indexOf("\n", start);
    const lineEnd = lineEndIdx < 0 ? value.length : lineEndIdx;
    const line = value.slice(lineStart, lineEnd);
    const stripped = line.replace(/^#{1,6}\s+/, "");
    const prefix = `${"#".repeat(level)} `;
    const nextLine = `${prefix}${stripped}`;
    const delta = nextLine.length - line.length;
    const pos = Math.max(lineStart + prefix.length, start + delta);
    applyRangeEdit(lineStart, lineEnd, nextLine, pos, pos);
  }

  function prefixLine(prefix: string) {
    const el = getEditorTextarea();
    if (!el || !onChange) return;
    const start = el.selectionStart;
    const lineStart = value.lastIndexOf("\n", start - 1) + 1;
    const pos = start + prefix.length;
    applyRangeEdit(lineStart, lineStart, prefix, pos, pos);
  }

  function insertSnippet(snippet: string) {
    const el = getEditorTextarea();
    if (!el || !onChange) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const pos = start + snippet.length;
    applyRangeEdit(start, end, snippet, pos, pos);
  }

  return (
    <div data-slot="markdown-split" className="flex min-h-0 flex-1 flex-col">
      {/* Formatting toolbar */}
      <div
        className="bg-muted/30 flex flex-wrap items-center gap-1 border-b px-3 py-1.5"
        onMouseDown={(e) => e.preventDefault()}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Heading 1"
          aria-label="Heading 1"
          onClick={() => setHeading(1)}
        >
          <Heading1 className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Heading 2"
          aria-label="Heading 2"
          onClick={() => setHeading(2)}
        >
          <Heading2 className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Heading 3"
          aria-label="Heading 3"
          onClick={() => setHeading(3)}
        >
          <Heading3 className="size-3.5" />
        </Button>
        <div className="bg-border mx-1 h-4 w-px" />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Bold"
          aria-label="Bold"
          onClick={() => wrapSelection("**", "**", "bold text")}
        >
          <Bold className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Italic"
          aria-label="Italic"
          onClick={() => wrapSelection("_", "_", "italic text")}
        >
          <Italic className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Inline code"
          aria-label="Inline code"
          onClick={() => wrapSelection("`", "`", "code")}
        >
          <Code className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Link"
          aria-label="Link"
          onClick={() => wrapSelection("[", "](https://example.com)", "link text")}
        >
          <LinkIcon className="size-3.5" />
        </Button>
        <div className="bg-border mx-1 h-4 w-px" />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Bullet list"
          aria-label="Bullet list"
          onClick={() => prefixLine("- ")}
        >
          <List className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Task checkbox"
          aria-label="Task checkbox"
          onClick={() => prefixLine("- [ ] ")}
        >
          <CheckSquare className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Blockquote"
          aria-label="Blockquote"
          onClick={() => prefixLine("> ")}
        >
          <Quote className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Insert table"
          aria-label="Insert table"
          onClick={() =>
            insertSnippet("\n| Column 1 | Column 2 |\n| --- | --- |\n| Value 1 | Value 2 |\n")
          }
        >
          <TableIcon className="size-3.5" />
        </Button>
      </div>

      {/* Raw CodeEditor on left + live preview on right */}
      <div className="flex min-h-0 flex-1 divide-x">
        <div ref={editorWrapRef} className="flex min-h-0 flex-1 flex-col">
          <CodeEditor
            value={value}
            onValueChange={(next) => onChange?.(next)}
            language="plain"
            label={path}
            aria-label={`Markdown editor for ${path}`}
            className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
            style={{ height: undefined }}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <RenderedMarkdown
            content={value}
            interactiveCheckboxes
            onToggleCheckbox={(idx) => onChange?.(toggleTaskCheckbox(value, idx))}
          />
        </div>
      </div>
    </div>
  );
}
