import * as React from "react";
import {
  Ban,
  Bot,
  Check,
  ChevronDown,
  CircleAlert,
  Clock3,
  FileCode2,
  FilePenLine,
  GitBranch,
  Layers,
  LoaderCircle,
  SquareCode,
  SquareTerminal,
  Wrench,
} from "lucide-react";
import { cva } from "class-variance-authority";

import { cn } from "../lib/cn";
import {
  codeLanguageLabels,
  codeTokenInk,
  highlightCode,
  type CodeLanguage,
} from "../lib/highlight";

type ChatToolCallKind = "terminal" | "code" | "git" | "edit" | "agent" | "actions" | "tool";
type ChatToolCallStatus = "pending" | "running" | "completed" | "error" | "cancelled";

type ChatToolCallProps = React.ComponentProps<"div"> & {
  title: string;
  kind?: ChatToolCallKind;
  status?: ChatToolCallStatus;
  description?: string;
  meta?: React.ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  statusLabels?: Partial<Record<ChatToolCallStatus, string>>;
  /** Group summaries stay neutral; only their error count is highlighted. */
  group?: { errorCount?: number };
  /** A destination for the activity's own conversation or related page. */
  href?: string;
  linkProps?: Omit<React.ComponentProps<"a">, "href" | "children">;
};

const kindIcons = {
  terminal: SquareTerminal,
  code: SquareCode,
  git: GitBranch,
  edit: FilePenLine,
  agent: Bot,
  actions: Layers,
  tool: Wrench,
};
const statusIcons = {
  pending: Clock3,
  running: LoaderCircle,
  completed: Check,
  error: CircleAlert,
  cancelled: Ban,
};
const defaultStatusLabels: Record<ChatToolCallStatus, string> = {
  pending: "Pending",
  running: "Running",
  completed: "Completed",
  error: "Failed",
  cancelled: "Cancelled",
};
const summaryVariants = cva("flex min-w-0 items-center gap-1.5 text-xs leading-5", {
  variants: {
    status: {
      pending: "text-muted-foreground",
      running: "text-muted-foreground",
      completed: "text-muted-foreground",
      error: "text-destructive",
      cancelled: "text-muted-foreground",
    },
  },
});

/** A tool execution summary; the host owns execution, output, and cancellation. */
function ChatToolCall({
  title,
  kind = "tool",
  status = "completed",
  description,
  meta,
  defaultOpen = false,
  open,
  onOpenChange,
  statusLabels,
  group,
  href,
  linkProps,
  className,
  children,
  ...props
}: ChatToolCallProps) {
  const contentId = React.useId();
  const [internalOpen, setInternalOpen] = React.useState(defaultOpen);
  const expanded = open ?? internalOpen;
  const hasOutput = React.Children.toArray(children).length > 0;
  const hasContent = hasOutput || Boolean(description) || meta != null;
  const Icon =
    status === "completed" || (group && status === "error") ? kindIcons[kind] : statusIcons[status];
  const summaryStatus = group && status === "error" ? "completed" : status;
  const hoverColor = summaryStatus === "error" ? "hover:text-destructive" : "hover:text-foreground";
  const errorCount = group?.errorCount;
  const errorSummary =
    errorCount !== undefined
      ? errorCount > 0
        ? `${errorCount} ${errorCount === 1 ? "error" : "errors"}`
        : null
      : group && status === "error"
        ? "Error"
        : null;
  const chevronClassName = cn(
    "size-3 shrink-0 opacity-40 transition-transform duration-150 group-hover/tool-call:opacity-100 group-has-[:focus-visible]/tool-call:opacity-100",
    expanded && "rotate-180 opacity-100",
  );
  const summary = (
    <>
      <Icon
        className={cn("size-3.5 shrink-0", status === "running" && "motion-safe:animate-spin")}
        aria-hidden="true"
      />
      <span data-slot="chat-tool-call-title" title={title} className="min-w-0 truncate">
        {title}
      </span>
      {errorSummary && (
        <span data-slot="chat-tool-call-error-count" className="text-destructive shrink-0">
          {errorSummary}
        </span>
      )}
      <span data-slot="chat-tool-call-status" className="sr-only">
        {statusLabels?.[status] ?? defaultStatusLabels[status]}
      </span>
      {hasContent && href === undefined && (
        <ChevronDown aria-hidden="true" className={chevronClassName} />
      )}
    </>
  );

  function toggleOpen() {
    const nextOpen = !expanded;
    if (open === undefined) setInternalOpen(nextOpen);
    onOpenChange?.(nextOpen);
  }

  return (
    <div
      data-slot="chat-tool-call"
      data-kind={kind}
      data-status={status}
      data-grouped={group ? "true" : undefined}
      data-state={hasContent && expanded ? "open" : "closed"}
      className={cn("min-w-0 text-sm", className)}
      {...props}
    >
      <div
        data-slot="chat-tool-call-header"
        className="group/tool-call flex min-h-7 min-w-0 items-center gap-1.5"
      >
        {href !== undefined ? (
          <>
            <a
              {...linkProps}
              href={href}
              data-slot="chat-tool-call-link"
              className={cn(
                summaryVariants({ status: summaryStatus }),
                hoverColor,
                "focus-visible:ring-ring/50 min-h-7 rounded-sm py-1 outline-none focus-visible:ring-2",
                linkProps?.className,
              )}
            >
              {summary}
            </a>
            {hasContent && (
              <button
                type="button"
                data-slot="chat-tool-call-trigger"
                aria-label={`Details for ${title}`}
                aria-expanded={expanded}
                aria-controls={contentId}
                onClick={toggleOpen}
                className={cn(
                  summaryStatus === "error" ? "text-destructive" : "text-muted-foreground",
                  hoverColor,
                  "focus-visible:ring-ring/50 flex h-7 w-5 shrink-0 cursor-pointer items-center justify-center rounded-sm outline-none focus-visible:ring-2",
                )}
              >
                <ChevronDown aria-hidden="true" className={chevronClassName} />
              </button>
            )}
          </>
        ) : hasContent ? (
          <button
            type="button"
            data-slot="chat-tool-call-trigger"
            aria-expanded={expanded}
            aria-controls={contentId}
            onClick={toggleOpen}
            className={cn(
              summaryVariants({ status: summaryStatus }),
              hoverColor,
              "focus-visible:ring-ring/50 min-h-7 w-full cursor-pointer rounded-sm py-1 text-left outline-none focus-visible:ring-2",
            )}
          >
            {summary}
          </button>
        ) : (
          <div className={cn(summaryVariants({ status: summaryStatus }), "min-h-7 py-1")}>
            {summary}
          </div>
        )}
      </div>
      {hasContent && (
        <div
          id={contentId}
          data-slot="chat-tool-call-content"
          hidden={!expanded}
          className="ml-5 min-w-0 pb-2"
        >
          <div className="divide-border overflow-hidden rounded-md border divide-y">
            {(description || meta != null) && (
              <div
                data-slot="chat-tool-call-meta-bar"
                className="bg-muted/30 text-muted-foreground flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1.5 text-xs leading-5 wrap-anywhere"
              >
                {description && <span className="min-w-0">{description}</span>}
                {meta != null && (
                  <span data-slot="chat-tool-call-meta" className="shrink-0">
                    {meta}
                  </span>
                )}
              </div>
            )}
            {hasOutput && children}
          </div>
        </div>
      )}
    </div>
  );
}

type ChatToolOutputProps = Omit<React.ComponentProps<"pre">, "children"> & {
  children: string;
  label?: string;
};

function ChatToolOutput({
  label = "Tool output",
  className,
  children,
  tabIndex = 0,
  ...props
}: ChatToolOutputProps) {
  return (
    <pre
      data-slot="chat-tool-output"
      role="region"
      aria-label={label}
      tabIndex={tabIndex}
      className={cn(
        "bg-muted/40 text-foreground focus-visible:ring-ring/50 m-0 max-h-64 min-w-0 overflow-auto overscroll-x-contain p-3 font-mono text-xs leading-5 whitespace-pre outline-none focus-visible:ring-2 focus-visible:ring-inset",
        className,
      )}
      {...props}
    >
      <code>{children}</code>
    </pre>
  );
}

type ChatToolCodeProps = Omit<React.ComponentProps<"pre">, "children"> & {
  children: string;
  /** What to scan the code as. */
  language?: CodeLanguage;
  /** Names the region for assistive technology; the language's name by default. */
  label?: string;
};

/**
 * The code a tool was given to run, highlighted. A record of the call, so it is read-only —
 * code somebody edits belongs in a CodeEditor. It sits on the plain surface where tool output
 * sits on the muted one, which is what tells what was asked from what came back.
 */
function ChatToolCode({
  language = "plain",
  label,
  className,
  children,
  tabIndex = 0,
  ...props
}: ChatToolCodeProps) {
  const runs = React.useMemo(() => highlightCode(language, children), [language, children]);
  return (
    <pre
      data-slot="chat-tool-code"
      data-language={language}
      role="region"
      aria-label={label ?? `${codeLanguageLabels[language]} code`}
      tabIndex={tabIndex}
      className={cn(
        "text-foreground focus-visible:ring-ring/50 m-0 max-h-64 min-w-0 overflow-auto overscroll-x-contain p-3 font-mono text-xs leading-5 whitespace-pre outline-none tab-4 focus-visible:ring-2 focus-visible:ring-inset",
        className,
      )}
      {...props}
    >
      <code>
        {runs.map(([token, text], index) =>
          token === "plain" ? (
            text
          ) : (
            <span key={index} data-token={token} className={codeTokenInk[token]}>
              {text}
            </span>
          ),
        )}
      </code>
    </pre>
  );
}

type ChatToolDiffLine = {
  type: "context" | "addition" | "deletion";
  content: string;
  oldLineNumber?: number;
  newLineNumber?: number;
};

type ChatToolDiffProps = React.ComponentProps<"div"> & {
  file: string;
  lines: readonly ChatToolDiffLine[];
};

function ChatToolDiff({ file, lines, className, ...props }: ChatToolDiffProps) {
  const additions = lines.filter((line) => line.type === "addition").length;
  const deletions = lines.filter((line) => line.type === "deletion").length;
  const lineNumberWidth = lines.reduce(
    (width, line) =>
      Math.max(
        width,
        String(line.oldLineNumber ?? "").length,
        String(line.newLineNumber ?? "").length,
      ),
    3,
  );

  return (
    <div data-slot="chat-tool-diff" className={cn("min-w-0 text-xs", className)} {...props}>
      <div
        data-slot="chat-tool-diff-header"
        className="bg-muted/40 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2 font-mono">
          <FileCode2 className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
          <span className="wrap-anywhere">{file}</span>
        </span>
        <span
          className="flex shrink-0 items-center gap-2 font-mono"
          aria-label={`${additions} additions, ${deletions} deletions`}
        >
          <span aria-hidden="true" className="text-emerald-700 dark:text-emerald-400">
            +{additions}
          </span>
          <span aria-hidden="true" className="text-destructive">
            −{deletions}
          </span>
        </span>
      </div>
      <div
        data-slot="chat-tool-diff-viewport"
        role="region"
        aria-label={`Changes to ${file}`}
        tabIndex={0}
        className="focus-visible:ring-ring/50 max-h-72 overflow-auto overscroll-x-contain py-1 font-mono leading-5 outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <div className="w-max min-w-full">
          {lines.map((line, index) => (
            <div
              key={index}
              data-slot="chat-tool-diff-line"
              data-type={line.type}
              className={cn(
                "flex whitespace-pre",
                line.type === "addition" &&
                  "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
                line.type === "deletion" && "bg-destructive/10 text-destructive",
              )}
            >
              <span
                aria-hidden="true"
                style={{ width: `${lineNumberWidth + 2}ch` }}
                className="text-muted-foreground shrink-0 select-none pr-2 text-right tabular-nums"
              >
                {line.oldLineNumber}
              </span>
              <span
                aria-hidden="true"
                style={{ width: `${lineNumberWidth + 2}ch` }}
                className="text-muted-foreground shrink-0 select-none pr-2 text-right tabular-nums"
              >
                {line.newLineNumber}
              </span>
              <span className="w-5 shrink-0 select-none text-center">
                {line.type === "addition" ? "+" : line.type === "deletion" ? "−" : " "}
              </span>
              <code className="block pr-3">{line.content || " "}</code>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export {
  ChatToolCall,
  ChatToolOutput,
  ChatToolCode,
  ChatToolDiff,
  type ChatToolCallKind,
  type ChatToolCallStatus,
  type ChatToolCallProps,
  type ChatToolOutputProps,
  type ChatToolCodeProps,
  type ChatToolDiffLine,
  type ChatToolDiffProps,
};
