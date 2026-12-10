import type { ReactNode } from "react";
import { BookOpen, Bot, CircleCheck, FileCode, FileText } from "lucide-react";
import { Link, useInRouterContext } from "react-router-dom";

import { cn } from "@design-system/ui";

import { languageForPath } from "../lib/files";

export type ResourceKind = "file" | "task" | "knowledge" | "agent";

export interface ResourceLabelProps {
  kind: ResourceKind;
  to: string;
  /** Optional dimmed prefix (e.g. parent directory `"agents/"` or `"@"`). */
  prefix?: string;
  /** Primary bold label (e.g. filename `"adi-agent.toml"`). Ignored when `children` is provided. */
  label?: string;
  /** Custom label content (e.g. from an explicit markdown link). */
  children?: ReactNode;
  /** Optional full path used to pick a code vs text file icon. */
  filePath?: string;
  title?: string;
  /** Open the resource in a new browser tab. */
  newTab?: boolean;
  className?: string;
  onClick?: () => void;
  "data-file-path"?: string;
}

function ResourceIcon({ kind, filePath }: { kind: ResourceKind; filePath?: string }) {
  if (kind === "task") return <CircleCheck aria-hidden="true" className="size-2.75" />;
  if (kind === "knowledge") return <BookOpen aria-hidden="true" className="size-2.75" />;
  if (kind === "agent") return <Bot aria-hidden="true" className="size-2.75" />;
  const Icon = filePath && languageForPath(filePath) === "plain" ? FileText : FileCode;
  return <Icon aria-hidden="true" className="size-2.75" />;
}

/**
 * Split a store path into a dimmed directory prefix and bold filename, e.g.
 * `"agents/adi-agent.toml"` -> `{ prefix: "agents/", name: "adi-agent.toml" }`.
 */
export function splitResourcePath(path: string): { prefix: string; name: string } {
  const slash = path.lastIndexOf("/");
  if (slash < 0) return { prefix: "", name: path };
  return {
    prefix: path.slice(0, slash + 1),
    name: path.slice(slash + 1),
  };
}

/**
 * V4 Glass Pill + Icon Bubble + Path-Dimmed clickable inline resource label.
 * Scales across Files, Tasks, Knowledge, and Agents.
 */
export function ResourceLabel({
  kind,
  to,
  prefix,
  label,
  children,
  filePath,
  title,
  newTab = false,
  className,
  onClick,
  "data-file-path": dataFilePath,
}: ResourceLabelProps) {
  const inRouter = useInRouterContext();
  const classes = cn("resource-label", `resource-label--${kind}`, className);
  const tabProps = newTab ? { target: "_blank", rel: "noopener noreferrer" } : {};

  const content = (
    <>
      <span className="resource-label__icon" aria-hidden="true">
        <ResourceIcon kind={kind} filePath={filePath} />
      </span>
      <span className="resource-label__text">
        {children !== undefined ? (
          <span className="resource-label__name">{children}</span>
        ) : (
          <>
            {prefix ? <span className="resource-label__prefix">{prefix}</span> : null}
            <span className="resource-label__name">{label}</span>
          </>
        )}
      </span>
    </>
  );

  if (inRouter) {
    return (
      <Link
        to={to}
        title={title}
        {...tabProps}
        data-slot="chat-file-link"
        data-resource-kind={kind}
        data-file-path={dataFilePath}
        className={classes}
        onClick={onClick}
      >
        {content}
      </Link>
    );
  }

  return (
    <a
      href={to}
      title={title}
      {...tabProps}
      data-slot="chat-file-link"
      data-resource-kind={kind}
      data-file-path={dataFilePath}
      className={classes}
      onClick={onClick}
    >
      {content}
    </a>
  );
}
