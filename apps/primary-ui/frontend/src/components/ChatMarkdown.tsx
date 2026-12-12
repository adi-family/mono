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
import { Check, Copy, X } from "lucide-react";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

import { Button } from "@design-system/ui";
import { copyText } from "../lib/copy-text";
import {
  detectStoreFileLink,
  filesHref,
  parseStoreFileHref,
  type FileViewMode,
} from "../lib/files";
import { setFilesSource } from "../lib/files-source";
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

function createComponents(source?: string, linkStoreFiles = true): Components {
  return {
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
}

/** Message text only; execution output and tool arguments keep their literal formatting. */
export const ChatMarkdown = memo(function ChatMarkdown({
  children,
  source,
  linkStoreFiles = true,
}: {
  children: string;
  /** Paired machine petname when this message came from a remote node, or undefined for this machine. */
  source?: string;
  /** Turn inline store file paths and `/files` links into interactive store file chips. Defaults to true. */
  linkStoreFiles?: boolean;
}) {
  const id = useId();
  const components = useMemo(
    () => createComponents(source, linkStoreFiles),
    [source, linkStoreFiles],
  );
  return (
    <div
      data-slot="chat-markdown"
      className="chat-markdown min-w-0 whitespace-normal wrap-anywhere"
    >
      <Markdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        remarkRehypeOptions={{ clobberPrefix: `message-${id.replace(/:/g, "")}-` }}
        components={components}
      >
        {children}
      </Markdown>
    </div>
  );
});
