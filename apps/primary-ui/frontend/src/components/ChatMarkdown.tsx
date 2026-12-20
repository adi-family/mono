import {
  createContext,
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Bot, Check, Copy, User, Users, X } from "lucide-react";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

import { Button, cn } from "@design-system/ui";
import {
  ADI_REF_MIME,
  buildAdiRefClipboardHtml,
  parseAdiHref,
  parseAdiRefToken,
} from "../lib/adi-refs";
import { copyText } from "../lib/copy-text";
import {
  detectStoreFileLink,
  filesHref,
  parseStoreFileHref,
  type FileViewMode,
} from "../lib/files";
import { setFilesSource } from "../lib/files-source";
import { remarkAdiRefs } from "../lib/remark-adi-refs";
import { remarkMentions } from "../lib/remark-mentions";
import { AdiRefChip, ResourceBlock } from "./ResourceBlock";
import { ResourceLabel, splitResourcePath } from "./ResourceLabel";

const InsidePreContext = createContext(false);
const InsideLinkContext = createContext(false);

function StoreFileChip({
  path,
  line,
  mode,
  compare,
  gitRef,
  source,
  children,
}: {
  path: string;
  line?: number;
  mode?: FileViewMode;
  compare?: string;
  gitRef?: string;
  source?: string;
  children?: ReactNode;
}) {
  const to = filesHref(path, line, { mode, compare, ref: gitRef });
  const title = compare
    ? `Compare ${compare} against ${path} in Files`
    : mode === "diff" || gitRef
      ? `Open git diff for ${path}${gitRef ? ` (${gitRef})` : ""} in Files`
      : line
        ? `Open ${path} at line ${line} in Files`
        : `Open ${path} in Files`;
  const onClick = () => {
    setFilesSource(source);
  };

  // If the link text is a path (or omitted for auto-detected inline code), render dimmed parent + bold filename.
  const textChild = typeof children === "string" ? children.trim() : null;
  if (children === undefined || (textChild && textChild.includes("/"))) {
    const rawDisplay = textChild ?? (line ? `${path}:${line}` : path);
    const { prefix, name } = splitResourcePath(rawDisplay);
    return (
      <ResourceLabel
        kind="file"
        to={to}
        prefix={prefix}
        label={name}
        filePath={path}
        title={title}
        newTab
        data-file-path={path}
        onClick={onClick}
      />
    );
  }

  return (
    <ResourceLabel
      kind="file"
      to={to}
      filePath={path}
      title={title}
      newTab
      data-file-path={path}
      onClick={onClick}
    >
      {children}
    </ResourceLabel>
  );
}

/**
 * A fenced block with a copy button at its top-right corner. The button belongs to the frame
 * around the block, not to the block, so it stays in the corner while the code scrolls.
 */
function CodeBlock({ node: _node, children, ...props }: ComponentProps<"pre"> & ExtraProps) {
  const block = useRef<HTMLPreElement>(null);
  const [outcome, setOutcome] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!outcome) return;
    const timer = window.setTimeout(() => setOutcome(null), 2000);
    return () => window.clearTimeout(timer);
  }, [outcome]);
  async function copy() {
    // The line break that ends the fence is not code: pasted into a shell it would run the command.
    const code = (block.current?.textContent ?? "").replace(/\n$/, "");
    setOutcome((await copyText(code)) ? "copied" : "failed");
  }
  const label =
    outcome === "copied" ? "Copied" : outcome === "failed" ? "Could not copy" : "Copy code";
  return (
    <div data-slot="chat-markdown-code" className="group/code relative">
      <InsidePreContext.Provider value={true}>
        <pre {...props} ref={block} tabIndex={0} role="region" aria-label="Code block">
          {children}
        </pre>
      </InsidePreContext.Provider>
      <Button
        type="button"
        size="icon"
        variant="outline"
        aria-label="Copy code"
        title={label}
        data-slot="chat-markdown-code-copy"
        data-outcome={outcome ?? undefined}
        className="text-muted-foreground absolute top-2.25 right-2.25 size-7 opacity-0 transition-opacity group-focus-within/code:opacity-100 group-hover/code:opacity-100 pointer-coarse:opacity-100"
        onClick={() => void copy()}
      >
        {outcome === "copied" ? (
          <Check aria-hidden="true" className="size-3.5" />
        ) : outcome === "failed" ? (
          <X aria-hidden="true" className="text-destructive size-3.5" />
        ) : (
          <Copy aria-hidden="true" className="size-3.5" />
        )}
      </Button>
      <span role="status" className="sr-only">
        {outcome === "copied"
          ? "Code copied"
          : outcome === "failed"
            ? "Could not copy the code. Select it and copy it by hand."
            : ""}
      </span>
    </div>
  );
}

function InlineCode({
  node: _node,
  children,
  source,
  linkStoreFiles = true,
  ...props
}: ComponentProps<"code"> & ExtraProps & { source?: string; linkStoreFiles?: boolean }) {
  const insidePre = useContext(InsidePreContext);
  const insideLink = useContext(InsideLinkContext);
  if (linkStoreFiles && !insidePre && !insideLink && typeof children === "string") {
    const detected = detectStoreFileLink(children);
    if (detected) {
      return <StoreFileChip path={detected.path} line={detected.line} source={source} />;
    }
  }
  return <code {...props}>{children}</code>;
}

export interface ChatMentionTarget {
  handle: string;
  id: string;
  label: string;
  kind: "agent" | "user" | "all";
  source?: string;
}

type AdiRefElementProps = {
  "data-token"?: string;
  "data-display"?: "inline" | "block";
};

type AdiMentionElementProps = {
  "data-handle"?: string;
};

function resolveMentionTarget(
  handle: string,
  mentions: readonly ChatMentionTarget[] | undefined,
): ChatMentionTarget | undefined {
  const lower = handle.toLowerCase();
  if (lower === "all") {
    return (
      mentions?.find((m) => m.kind === "all") ?? {
        handle: "all",
        id: "all",
        label: "All agents",
        kind: "all",
      }
    );
  }
  if (!mentions?.length) return undefined;
  return mentions.find((m) => {
    if (m.handle.toLowerCase() === lower) return true;
    if (m.id.toLowerCase() === lower) return true;
    if (m.source && `${m.source}:${m.id}`.toLowerCase() === lower) return true;
    return false;
  });
}

function MentionPill({
  handle,
  target,
  onClick,
}: {
  handle: string;
  target?: ChatMentionTarget;
  onClick?: (handle: string) => void;
}) {
  const kind = target?.kind;
  const resolvedHandle = target?.handle ?? handle;
  const label = target && kind !== "all" ? target.label || target.id : handle;
  const tooltip = target
    ? kind === "all"
      ? target.label
      : `${target.label}${target.source ? ` · ${target.source}` : ""} (@${resolvedHandle})`
    : `@${handle}`;

  const pillClass = cn(
    "mx-0.5 inline-flex items-center gap-1 rounded-full border px-1.5 py-0 align-baseline text-[0.85em] font-medium leading-[1.45] no-underline transition-colors",
    kind === "agent"
      ? "border-primary/30 bg-primary/12 text-foreground"
      : kind === "user"
        ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
        : kind === "all"
          ? "border-amber-500/35 bg-amber-500/14 text-amber-700 dark:text-amber-300"
          : "border-border bg-muted/80 text-foreground/90",
    onClick && "cursor-pointer hover:brightness-110",
  );

  const icon =
    kind === "agent" ? (
      <Bot aria-hidden="true" className="size-3 shrink-0 opacity-80" />
    ) : kind === "user" ? (
      <User aria-hidden="true" className="size-3 shrink-0 opacity-80" />
    ) : kind === "all" ? (
      <Users aria-hidden="true" className="size-3 shrink-0 opacity-80" />
    ) : null;

  const content = (
    <>
      {icon}
      <span>@{kind === "all" ? "all" : label}</span>
      {target?.source && (
        <span className="text-muted-foreground text-[0.88em] font-normal">· {target.source}</span>
      )}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        data-slot="mention-pill"
        data-adi-token={`@${resolvedHandle}`}
        data-mention-handle={resolvedHandle}
        data-mention-kind={kind ?? "unknown"}
        title={tooltip}
        className={pillClass}
        onClick={() => onClick(resolvedHandle)}
      >
        {content}
      </button>
    );
  }

  return (
    <span
      data-slot="mention-pill"
      data-adi-token={`@${resolvedHandle}`}
      data-mention-handle={resolvedHandle}
      data-mention-kind={kind ?? "unknown"}
      title={tooltip}
      className={pillClass}
    >
      {content}
    </span>
  );
}

function createComponents(
  source?: string,
  linkStoreFiles = true,
  mentions?: readonly ChatMentionTarget[],
  onMentionClick?: (handle: string) => void,
): Components {
  const customComponents: Components & Record<string, unknown> = {
    "adi-ref": (props: AdiRefElementProps) => {
      const token = props["data-token"];
      const display = props["data-display"] ?? "inline";
      if (!token) return null;
      const parsed = parseAdiRefToken(token);
      if (!parsed) return <span>{token}</span>;
      if (display === "block") {
        return <ResourceBlock adiRef={parsed} source={source} />;
      }
      return <AdiRefChip adiRef={parsed} source={source} />;
    },
    "adi-mention": (props: AdiMentionElementProps) => {
      const handle = props["data-handle"];
      if (!handle) return null;
      const target = resolveMentionTarget(handle, mentions);
      return <MentionPill handle={handle} target={target} onClick={onMentionClick} />;
    },
    a: ({ node: _node, href, children, className, ...props }) => {
      if (!href) return <span>{children}</span>;
      const storeLink = linkStoreFiles ? parseStoreFileHref(href) : null;
      if (storeLink) {
        return (
          <InsideLinkContext.Provider value={true}>
            <StoreFileChip
              path={storeLink.path}
              line={storeLink.line}
              mode={storeLink.mode}
              compare={storeLink.compare}
              gitRef={storeLink.ref}
              source={storeLink.source ?? source}
            >
              {children}
            </StoreFileChip>
          </InsideLinkContext.Provider>
        );
      }
      const adiRef = linkStoreFiles ? parseAdiHref(href) : null;
      if (adiRef) {
        return (
          <InsideLinkContext.Provider value={true}>
            <AdiRefChip adiRef={adiRef} source={adiRef.source ?? source}>
              {children}
            </AdiRefChip>
          </InsideLinkContext.Provider>
        );
      }
      return (
        <InsideLinkContext.Provider value={true}>
          <a
            {...props}
            className={className}
            href={href}
            target={href.startsWith("#") ? undefined : "_blank"}
            rel={href.startsWith("#") ? undefined : "noopener noreferrer"}
          >
            {children}
          </a>
        </InsideLinkContext.Provider>
      );
    },
    pre: CodeBlock,
    code: (props) => <InlineCode {...props} source={source} linkStoreFiles={linkStoreFiles} />,
    // Sideways overscroll stays inside the table; a vertical wheel turn must still reach the transcript.
    table: ({ node: _node, ...props }) => (
      <div
        data-slot="chat-markdown-table"
        tabIndex={0}
        role="region"
        aria-label="Table"
        className="max-w-full overflow-x-auto overscroll-x-contain rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <table {...props} />
      </div>
    ),
    img: ({ node: _node, src, alt, ...props }) =>
      src ? <img {...props} src={src} alt={alt ?? ""} loading="lazy" /> : <span>{alt}</span>,
  };
  return customComponents;
}

function extractSelectionWithAdiTokens(root: HTMLElement): string | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;

  const ancestorEl =
    range.commonAncestorContainer.nodeType === 1
      ? (range.commonAncestorContainer as HTMLElement)
      : range.commonAncestorContainer.parentElement;
  const enclosingToken = ancestorEl?.closest<HTMLElement>("[data-adi-token]");
  if (enclosingToken && root.contains(enclosingToken)) {
    return enclosingToken.dataset.adiToken ?? null;
  }

  const temp = root.ownerDocument.createElement("div");
  temp.appendChild(range.cloneContents());
  const tokenNodes = temp.querySelectorAll<HTMLElement>("[data-adi-token]");
  if (tokenNodes.length === 0) return null;

  tokenNodes.forEach((node) => {
    const token = node.dataset.adiToken;
    if (token) {
      node.replaceWith(root.ownerDocument.createTextNode(token));
    }
  });
  return temp.textContent ?? null;
}

/** Message text only; execution output and tool arguments keep their literal formatting. */
export const ChatMarkdown = memo(function ChatMarkdown({
  children,
  source,
  linkStoreFiles = true,
  mentions,
  onMentionClick,
}: {
  children: string;
  /** Paired machine petname when this message came from a remote node, or undefined for this machine. */
  source?: string;
  /** Turn ADI custom links/blocks, inline store file paths, and internal links into interactive chips. Defaults to true. */
  linkStoreFiles?: boolean;
  /** When provided, renders `@handle` and `@node:agent` tags as styled inline pills. */
  mentions?: readonly ChatMentionTarget[];
  /** Optional click handler for `@mention` pills (e.g. insert `@handle ` into the composer). */
  onMentionClick?: (handle: string) => void;
}) {
  const id = useId();
  const components = useMemo(
    () => createComponents(source, linkStoreFiles, mentions, onMentionClick),
    [source, linkStoreFiles, mentions, onMentionClick],
  );
  const enableMentions = mentions !== undefined;
  const remarkPlugins = useMemo(() => {
    const plugins: unknown[] = [remarkGfm, remarkBreaks];
    if (linkStoreFiles) plugins.push(remarkAdiRefs);
    if (enableMentions) plugins.push(remarkMentions);
    return plugins as ComponentProps<typeof Markdown>["remarkPlugins"];
  }, [linkStoreFiles, enableMentions]);
  return (
    <div
      data-slot="chat-markdown"
      className="chat-markdown min-w-0 whitespace-normal wrap-anywhere"
      onCopy={(event) => {
        const serialized = extractSelectionWithAdiTokens(event.currentTarget);
        if (!serialized) return;
        event.preventDefault();
        event.clipboardData.setData("text/plain", serialized);
        const singleRef = parseAdiRefToken(serialized);
        if (singleRef) {
          event.clipboardData.setData("text/html", buildAdiRefClipboardHtml(singleRef, serialized));
          try {
            event.clipboardData.setData(ADI_REF_MIME, JSON.stringify(singleRef));
          } catch {
            /* Ignore custom MIME restrictions. */
          }
        }
      }}
    >
      <Markdown
        remarkPlugins={remarkPlugins}
        remarkRehypeOptions={{ clobberPrefix: `message-${id.replace(/:/g, "")}-` }}
        components={components}
      >
        {children}
      </Markdown>
    </div>
  );
});
