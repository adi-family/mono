import { useEffect, useRef } from "react";
import {
  Bold,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  List,
  ListOrdered,
  Pilcrow,
  Quote,
  RemoveFormatting,
  Strikethrough,
  Table as TableIcon,
  Underline,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

interface DocumentViewerProps {
  html: string;
  /** Incrementing token or file identity to reset the editable DOM when a new file loads. */
  resetKey: string;
  mode: "interactive" | "split" | "view";
  onChange?: (nextHtml: string) => void;
}

const DOC_PROSE_CLASS =
  "mx-auto w-full max-w-3xl space-y-3 text-sm leading-relaxed " +
  "[&_h1]:text-2xl [&_h1]:font-bold [&_h1]:tracking-tight [&_h1]:mt-4 [&_h1]:mb-2 " +
  "[&_h2]:text-xl [&_h2]:font-semibold [&_h2]:tracking-tight [&_h2]:mt-4 [&_h2]:mb-1.5 " +
  "[&_h3]:text-base [&_h3]:font-semibold [&_h3]:mt-3 [&_h3]:mb-1 " +
  "[&_p]:leading-relaxed [&_p]:my-2 " +
  "[&_ul]:list-disc [&_ul]:pl-6 [&_ul]:space-y-1 " +
  "[&_ol]:list-decimal [&_ol]:pl-6 [&_ol]:space-y-1 " +
  "[&_blockquote]:border-l-3 [&_blockquote]:border-primary/40 [&_blockquote]:pl-3 [&_blockquote]:italic [&_blockquote]:text-muted-foreground " +
  "[&_table]:w-full [&_table]:border-collapse [&_table]:my-3 [&_table]:text-xs " +
  "[&_th]:border [&_th]:border-border [&_th]:bg-muted/60 [&_th]:px-3 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-semibold " +
  "[&_td]:border [&_td]:border-border [&_td]:px-3 [&_td]:py-1.5 " +
  "[&_a]:text-primary [&_a]:underline";

function getSelectionOffsets(root: HTMLElement): { start: number; end: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    return null;
  }
  const preStart = document.createRange();
  preStart.selectNodeContents(root);
  preStart.setEnd(range.startContainer, range.startOffset);
  const start = preStart.toString().length;

  const preEnd = document.createRange();
  preEnd.selectNodeContents(root);
  preEnd.setEnd(range.endContainer, range.endOffset);
  const end = preEnd.toString().length;

  return { start, end };
}

function restoreSelectionOffsets(root: HTMLElement, start: number, end: number) {
  const sel = window.getSelection();
  if (!sel) return;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let total = 0;
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    nodes.push(textNode);
    total += textNode.data.length;
    current = walker.nextNode();
  }

  const range = document.createRange();
  if (nodes.length === 0) {
    const target = root.firstChild ?? root;
    range.setStart(target, 0);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }

  const clampedStart = Math.max(0, Math.min(start, total));
  const clampedEnd = Math.max(clampedStart, Math.min(end, total));

  let remainingStart = clampedStart;
  let startNode = nodes[nodes.length - 1];
  let startOffset = startNode.data.length;
  for (const node of nodes) {
    if (remainingStart <= node.data.length) {
      startNode = node;
      startOffset = remainingStart;
      break;
    }
    remainingStart -= node.data.length;
  }

  let remainingEnd = clampedEnd;
  let endNode = nodes[nodes.length - 1];
  let endOffset = endNode.data.length;
  for (const node of nodes) {
    if (remainingEnd <= node.data.length) {
      endNode = node;
      endOffset = remainingEnd;
      break;
    }
    remainingEnd -= node.data.length;
  }

  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  sel.removeAllRanges();
  sel.addRange(range);
}

export function DocumentViewer({ html, resetKey, mode, onChange }: DocumentViewerProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const lastEmittedRef = useRef<string | null>(null);

  // Sync external HTML into the contentEditable on load/reload/undo/redo, preserving caret inside the doc.
  useEffect(() => {
    if (mode !== "interactive") return;
    const el = editorRef.current;
    if (!el) return;
    if (lastEmittedRef.current === html && el.innerHTML === html) return;
    const wasFocused = document.activeElement === el || el.contains(document.activeElement);
    const saved = wasFocused ? getSelectionOffsets(el) : null;
    el.innerHTML = html || "<p></p>";
    lastEmittedRef.current = el.innerHTML;
    if (wasFocused) {
      el.focus();
      if (saved) {
        restoreSelectionOffsets(el, saved.start, saved.end);
      }
    }
  }, [resetKey, mode, html]);

  function exec(command: string, value?: string) {
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    document.execCommand(command, false, value);
    const next = el.innerHTML;
    lastEmittedRef.current = next;
    onChange?.(next);
  }

  function insertTable() {
    exec(
      "insertHTML",
      "<table><thead><tr><th>Column 1</th><th>Column 2</th></tr></thead><tbody><tr><td>Value 1</td><td>Value 2</td></tr></tbody></table><p></p>",
    );
  }

  if (mode === "split") {
    return (
      <div data-slot="document-split" className="flex min-h-0 flex-1 divide-x">
        <textarea
          value={html}
          onChange={(e) => onChange?.(e.target.value)}
          aria-label="Document source editor"
          spellCheck={false}
          className="bg-background min-h-0 flex-1 resize-none p-4 font-mono text-xs leading-relaxed outline-none"
        />
        <div className="bg-muted/20 min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-8">
          <article
            className={cn(
              "bg-background border-border rounded-xl border px-8 py-8 shadow-xs sm:px-10",
              DOC_PROSE_CLASS,
            )}
            dangerouslySetInnerHTML={{ __html: html || "<p></p>" }}
          />
        </div>
      </div>
    );
  }

  if (mode === "view") {
    return (
      <div
        data-slot="document-view"
        className="bg-muted/20 min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-8"
      >
        <article
          className={cn(
            "bg-background border-border rounded-xl border px-8 py-8 shadow-xs sm:px-12 sm:py-10",
            DOC_PROSE_CLASS,
          )}
          // HTML comes from local ADI store document decoding (mammoth or local .docs file).
          dangerouslySetInnerHTML={{ __html: html || "<p></p>" }}
        />
      </div>
    );
  }

  return (
    <div data-slot="document-interactive" className="flex min-h-0 flex-1 flex-col">
      {/* Rich formatting toolbar */}
      <div className="bg-muted/30 flex flex-wrap items-center gap-1 border-b px-3 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Paragraph"
          aria-label="Paragraph"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("formatBlock", "p")}
        >
          <Pilcrow className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Heading 1"
          aria-label="Heading 1"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("formatBlock", "h1")}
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
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("formatBlock", "h2")}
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
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("formatBlock", "h3")}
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
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("bold")}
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
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("italic")}
        >
          <Italic className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Underline"
          aria-label="Underline"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("underline")}
        >
          <Underline className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Strikethrough"
          aria-label="Strikethrough"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("strikeThrough")}
        >
          <Strikethrough className="size-3.5" />
        </Button>
        <div className="bg-border mx-1 h-4 w-px" />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Bullet list"
          aria-label="Bullet list"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("insertUnorderedList")}
        >
          <List className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Numbered list"
          aria-label="Numbered list"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("insertOrderedList")}
        >
          <ListOrdered className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Blockquote"
          aria-label="Blockquote"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("formatBlock", "blockquote")}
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
          onMouseDown={(e) => e.preventDefault()}
          onClick={insertTable}
        >
          <TableIcon className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          title="Clear formatting"
          aria-label="Clear formatting"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec("removeFormat")}
        >
          <RemoveFormatting className="size-3.5" />
        </Button>
      </div>

      {/* Paper canvas */}
      <div className="bg-muted/20 min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-8">
        <div
          ref={editorRef}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label="Document editor"
          data-slot="document-editor-canvas"
          onInput={(e) => {
            const next = e.currentTarget.innerHTML;
            lastEmittedRef.current = next;
            onChange?.(next);
          }}
          className={cn(
            "bg-background border-border focus:ring-ring/40 min-h-[480px] rounded-xl border px-8 py-8 shadow-xs outline-none focus:ring-2 sm:px-12 sm:py-10",
            DOC_PROSE_CLASS,
          )}
        />
      </div>
    </div>
  );
}
