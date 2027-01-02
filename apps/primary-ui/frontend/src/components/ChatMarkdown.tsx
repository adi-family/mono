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
import { Check, Code, Copy, Eye, X } from "lucide-react";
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
import { APP_API_BASE, appApiBase } from "../lib/app-api";
import { copyText } from "../lib/copy-text";
import {
  detectStoreFileLink,
  filesHref,
  parseStoreFileHref,
  type FileViewMode,
} from "../lib/files";
import { isGifMarkdownImage, isGifUrl, parseGifAlt } from "../lib/chat-gifs";
import { areGifsEnabledFor, useGifPreferences } from "../lib/gif-preferences";
import { setFilesSource } from "../lib/files-source";
import type { McpAppModelContext } from "../lib/mcp-apps";
import { rehypeSafeHtml } from "../lib/rehype-safe-html";
import { remarkAdiRefs } from "../lib/remark-adi-refs";
import { remarkMentions } from "../lib/remark-mentions";
import { parseFencedSnippetBlock, type ExtractedSnippet } from "../lib/ui-snippets";
import { ChatGifPlayer } from "./ChatGifPlayer";
import { MarkdownDetails, MarkdownSummary } from "./MarkdownDetails";
import { InlineSnippetFrame, ToolSnippetFrame } from "./McpAppFrame";
import { AdiRefChip, ResourceBlock } from "./ResourceBlock";
import { ResourceLabel, splitResourcePath } from "./ResourceLabel";

const InsidePreContext = createContext(false);
const InsideLinkContext = createContext(false);

type MarkdownHostContextValue = {
  source?: string;
  linkStoreFiles: boolean;
  allowSnippets: boolean;
  gifSurface: "messenger" | "agent";
  mentions?: readonly ChatMentionTarget[];
  onMentionClick?: (handle: string) => void;
  onSendMessage?: (text: string) => void | Promise<void>;
  onUpdateModelContext?: (context: McpAppModelContext | null, frameKey?: string) => void;
};

const MarkdownHostContext = createContext<MarkdownHostContextValue>({
  linkStoreFiles: true,
  allowSnippets: false,
  gifSurface: "agent",
});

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
  const to = filesHref(path, line, { mode, compare, ref: gitRef, source });
  const title = compare
    ? `Compare ${compare} against ${path} in Files`
    : mode === "diff" || gitRef
      ? `Open git diff for ${path}${gitRef ? ` (${gitRef})` : ""} in Files`
      : line
        ? `Open ${path} at line ${line} in Files`
        : `Open ${path} in Files`;
  const handlers = setFilesSource.linkHandlers(source);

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
        {...handlers}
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
      {...handlers}
    >
      {children}
    </ResourceLabel>
  );
}

function extractMarkdownSnippet(node: ExtraProps["node"]): ExtractedSnippet | null {
  if (!node || !Array.isArray(node.children)) return null;
  const codeNode = node.children.find(
    (child) => child.type === "element" && child.tagName === "code",
  );
  if (!codeNode || codeNode.type !== "element") return null;
  const rawClassName: unknown = codeNode.properties?.className;
  const classes: string[] = Array.isArray(rawClassName)
    ? rawClassName.map(String)
    : typeof rawClassName === "string"
      ? rawClassName.split(/\s+/)
      : [];
  const langClass = classes.find((cls) => cls.startsWith("language-"));
  const lang = langClass ? langClass.slice("language-".length) : "";
  const rawData = codeNode.data as { meta?: unknown } | undefined;
  const meta = typeof rawData?.meta === "string" ? rawData.meta : "";
  const body = codeNode.children
    .map((child) => (child.type === "text" ? child.value : ""))
    .join("");
  return parseFencedSnippetBlock(lang, meta, body);
}

/**
 * A fenced block with a copy button at its top-right corner. `adi-ui` / `adi-snippet` fences
 * render as live sandboxed snippets with a Preview/Source toggle.
 */
function CodeBlock({ node, children, ...props }: ComponentProps<"pre"> & ExtraProps) {
  const { source, allowSnippets, onSendMessage, onUpdateModelContext } =
    useContext(MarkdownHostContext);
  const snippet = useMemo(
    () => (allowSnippets ? extractMarkdownSnippet(node) : null),
    [allowSnippets, node],
  );
  const [showSource, setShowSource] = useState(false);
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

  if (snippet && !showSource) {
    const sourceToggle = (
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="size-6"
        aria-label="View snippet source"
        title="View source"
        onClick={() => setShowSource(true)}
      >
        <Code className="size-3" aria-hidden="true" />
      </Button>
    );
    return (
      <div data-slot="chat-markdown-snippet" className="my-2.5">
        {snippet.kind === "tool-template" ? (
          <ToolSnippetFrame
            toolId={snippet.toolId}
            toolName={snippet.title}
            overrideData={snippet.data}
            source={source}
            headerActions={sourceToggle}
            onSendMessage={onSendMessage}
            onUpdateModelContext={onUpdateModelContext}
            className="my-0"
          />
        ) : (
          <InlineSnippetFrame
            title={snippet.title}
            html={snippet.html}
            data={snippet.data}
            headerActions={sourceToggle}
            onSendMessage={onSendMessage}
            onUpdateModelContext={onUpdateModelContext}
            className="my-0"
          />
        )}
      </div>
    );
  }

  return (
    <div data-slot="chat-markdown-code" className="group/code relative">
      {snippet && (
        <div className="mb-1 flex justify-end">
          <button
            type="button"
            onClick={() => setShowSource(false)}
            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px]"
          >
            <Eye className="size-3" aria-hidden="true" />
            Preview
          </button>
        </div>
      )}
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
  /** Highlight this mention with higher visual prominence (e.g. mentions of the current viewer or `@all`). */
  highlight?: boolean;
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
  if (!mentions?.length) return undefined;
  const lower = handle.toLowerCase();
  if (lower === "all") {
    const explicitAll = mentions.find((m) => m.kind === "all");
    if (explicitAll) return explicitAll;
    const agentCount = mentions.filter((m) => m.kind === "agent").length;
    if (agentCount > 1) {
      return {
        handle: "all",
        id: "all",
        label: "All agents",
        kind: "all",
      };
    }
    return undefined;
  }
  // Exact handle or explicit `local:<id>` / `<source>:<id>` match first.
  const exact = mentions.find((m) => {
    if (m.handle.toLowerCase() === lower) return true;
    if (!m.source && `local:${m.id}`.toLowerCase() === lower) return true;
    if (m.source && `${m.source}:${m.id}`.toLowerCase() === lower) return true;
    return false;
  });
  if (exact) return exact;
  // Unqualified id/label match prefers local participant over remote on collisions.
  const localById = mentions.find(
    (m) => !m.source && (m.id.toLowerCase() === lower || m.label.toLowerCase() === lower),
  );
  if (localById) return localById;
  return mentions.find((m) => m.id.toLowerCase() === lower || m.label.toLowerCase() === lower);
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
  const affectsMe = Boolean(target?.highlight || kind === "all");
  const tooltip = target
    ? kind === "all"
      ? target.label
      : `${target.label}${target.source ? ` · ${target.source}` : ""} (@${resolvedHandle})`
    : `@${handle}`;

  const pillClass = cn(
    "inline rounded no-underline transition-colors",
    affectsMe
      ? "bg-amber-500/20 px-1 py-px font-semibold text-amber-800 hover:bg-amber-500/30 dark:bg-amber-400/20 dark:text-amber-300"
      : "px-0.5 font-medium text-sky-600 hover:bg-sky-500/10 dark:text-sky-400",
    onClick && "cursor-pointer hover:underline",
  );

  const content = (
    <>
      @{kind === "all" ? "all" : label}
      {target?.source && (
        <span className="text-muted-foreground font-normal">·{target.source}</span>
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
        data-mention-highlight={affectsMe ? "true" : undefined}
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
      data-mention-highlight={affectsMe ? "true" : undefined}
      title={tooltip}
      className={pillClass}
    >
      {content}
    </span>
  );
}

function MarkdownAdiRef(props: AdiRefElementProps) {
  const { source } = useContext(MarkdownHostContext);
  const token = props["data-token"];
  const display = props["data-display"] ?? "inline";
  if (!token) return null;
  const parsed = parseAdiRefToken(token);
  if (!parsed) return <span>{token}</span>;
  if (display === "block") {
    return <ResourceBlock adiRef={parsed} source={source} />;
  }
  return <AdiRefChip adiRef={parsed} source={source} />;
}

function MarkdownAdiMention(props: AdiMentionElementProps) {
  const { mentions, onMentionClick } = useContext(MarkdownHostContext);
  const handle = props["data-handle"];
  if (!handle) return null;
  const target = resolveMentionTarget(handle, mentions);
  // Leave unknown `@tokens` (like `@Override`, `@media`, `@dataclass`) as plain text instead of
  // turning arbitrary prose annotations into clickable mention pills.
  if (!target) return <>@{handle}</>;
  return <MentionPill handle={handle} target={target} onClick={onMentionClick} />;
}

function MarkdownLink({
  node: _node,
  href,
  children,
  className,
  ...props
}: ComponentProps<"a"> & ExtraProps) {
  const { source, linkStoreFiles, gifSurface } = useContext(MarkdownHostContext);
  const [gifPrefs] = useGifPreferences();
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
  if (
    gifPrefs.autoEmbedUrls &&
    areGifsEnabledFor(gifPrefs, gifSurface) &&
    typeof children === "string" &&
    children.trim() === href.trim() &&
    isGifUrl(href)
  ) {
    return (
      <ChatGifPlayer
        url={resolveMarkdownImageSrc(href, source)}
        rawUrl={href}
        surface={gifSurface}
      />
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
}

function MarkdownInlineCode(props: ComponentProps<"code"> & ExtraProps) {
  const { source, linkStoreFiles } = useContext(MarkdownHostContext);
  return <InlineCode {...props} source={source} linkStoreFiles={linkStoreFiles} />;
}

function MarkdownTable({ node: _node, ...props }: ComponentProps<"table"> & ExtraProps) {
  return (
    <div
      data-slot="chat-markdown-table"
      tabIndex={0}
      role="region"
      aria-label="Table"
      className="max-w-full overflow-x-auto overscroll-x-contain rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <table {...props} />
    </div>
  );
}

const INTERNAL_IMAGE_ROUTE_RE =
  /^\/api\/(?:agents\/(?:attachment|avatar)\/|user\/avatar\/|dashboards\/[^/?#]+\/icon(?:[?#]|$))/;

/** Rewrite internal ADI API image paths to target `source` (and showcase `/api/app` base). */
export function resolveMarkdownImageSrc(rawSrc: string, source?: string): string {
  const src = rawSrc.trim();
  if (!src) return src;
  if (src.startsWith("/api/node/")) {
    return APP_API_BASE === "/api" ? src : `${APP_API_BASE}${src.slice("/api".length)}`;
  }
  if (INTERNAL_IMAGE_ROUTE_RE.test(src)) {
    try {
      return `${appApiBase(source)}${src.slice("/api".length)}`;
    } catch {
      return src;
    }
  }
  return src;
}

function MarkdownImage({ node: _node, src, alt, ...props }: ComponentProps<"img"> & ExtraProps) {
  const { source, gifSurface } = useContext(MarkdownHostContext);
  const resolvedSrc = src ? resolveMarkdownImageSrc(src, source) : "";
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    setFailedSrc(null);
    setRetryCount(0);
  }, [resolvedSrc]);

  if (!resolvedSrc) return <span>{alt}</span>;

  if (isGifMarkdownImage(src, alt)) {
    const parsedAlt = parseGifAlt(alt);
    return (
      <ChatGifPlayer url={resolvedSrc} rawUrl={src} title={parsedAlt.title} surface={gifSurface} />
    );
  }

  if (failedSrc === resolvedSrc) {
    return (
      <span
        data-slot="markdown-image-error"
        className="border-border/70 bg-muted/40 text-muted-foreground inline-flex flex-wrap items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs"
      >
        <span>{alt?.trim() ? `Could not load “${alt.trim()}”` : "Could not load image"}</span>
        <button
          type="button"
          className="text-foreground underline underline-offset-2"
          onClick={() => {
            setFailedSrc(null);
            setRetryCount((n) => n + 1);
          }}
        >
          Retry
        </button>
        <a
          href={resolvedSrc}
          target="_blank"
          rel="noopener noreferrer"
          className="text-foreground underline underline-offset-2"
        >
          Open
        </a>
      </span>
    );
  }

  return (
    <img
      {...props}
      key={`${resolvedSrc}#${retryCount}`}
      src={resolvedSrc}
      alt={alt ?? ""}
      loading="lazy"
      onError={() => setFailedSrc(resolvedSrc)}
    />
  );
}

/**
 * Module-level stable React Markdown component map. Reading host callbacks via context ensures
 * interactive elements (like sandboxed `adi-ui` snippet iframes) never unmount on parent re-renders.
 */
const MARKDOWN_REHYPE_PLUGINS = [rehypeSafeHtml] as ComponentProps<
  typeof Markdown
>["rehypePlugins"];

const MARKDOWN_COMPONENTS: Components & Record<string, unknown> = {
  "adi-ref": MarkdownAdiRef,
  "adi-mention": MarkdownAdiMention,
  a: MarkdownLink,
  pre: CodeBlock,
  code: MarkdownInlineCode,
  table: MarkdownTable,
  img: MarkdownImage,
  details: MarkdownDetails,
  summary: MarkdownSummary,
};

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
  allowSnippets = false,
  gifSurface = "agent",
  mentions,
  onMentionClick,
  onSendMessage,
  onUpdateModelContext,
}: {
  children: string;
  /** Paired machine petname when this message came from a remote node, or undefined for this machine. */
  source?: string;
  /** Turn ADI custom links/blocks, inline store file paths, and internal links into interactive chips. Defaults to true. */
  linkStoreFiles?: boolean;
  /** Render fenced `adi-ui` / `adi-snippet` blocks as live sandboxed iframes. Opt-in for trusted assistant outputs only. */
  allowSnippets?: boolean;
  /** Chat surface used to apply scoped GIF preferences (`messenger` or `agent`). Defaults to `agent`. */
  gifSurface?: "messenger" | "agent";
  /** When provided, renders `@handle` and `@node:agent` tags as styled inline pills. */
  mentions?: readonly ChatMentionTarget[];
  /** Optional click handler for `@mention` pills (e.g. insert `@handle ` into the composer). */
  onMentionClick?: (handle: string) => void;
  /** Optional handler when an embedded `adi-ui` / `adi-snippet` calls `ui/message`. */
  onSendMessage?: (text: string) => void | Promise<void>;
  /** Optional handler when an embedded `adi-ui` / `adi-snippet` calls `ui/update-model-context`. */
  onUpdateModelContext?: (context: McpAppModelContext | null, frameKey?: string) => void;
}) {
  const id = useId();
  const hostContext = useMemo<MarkdownHostContextValue>(
    () => ({
      source,
      linkStoreFiles,
      allowSnippets,
      gifSurface,
      mentions,
      onMentionClick,
      onSendMessage,
      onUpdateModelContext,
    }),
    [
      source,
      linkStoreFiles,
      allowSnippets,
      gifSurface,
      mentions,
      onMentionClick,
      onSendMessage,
      onUpdateModelContext,
    ],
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
      <MarkdownHostContext.Provider value={hostContext}>
        <Markdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
          remarkRehypeOptions={{ clobberPrefix: `message-${id.replace(/:/g, "")}-` }}
          components={MARKDOWN_COMPONENTS}
        >
          {children}
        </Markdown>
      </MarkdownHostContext.Provider>
    </div>
  );
});
