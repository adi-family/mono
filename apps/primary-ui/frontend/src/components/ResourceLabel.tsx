import type { MouseEventHandler, ReactNode } from "react";
import {
  BookOpen,
  Bot,
  CircleCheck,
  FileCode,
  FileText,
  LayoutGrid,
  MessageSquare,
} from "lucide-react";
import { Link, useInRouterContext } from "react-router-dom";

import { cn } from "@design-system/ui";

import { languageForPath } from "../lib/files";

export type ResourceKind = "file" | "task" | "knowledge" | "agent" | "chat" | "app";

export interface ResourceLabelProps {
  kind: ResourceKind;
  to: string;
  /** Optional dimmed prefix (e.g. parent directory `"agents/"` or `"@"`). */
  prefix?: string;
  /** Primary bold label (e.g. filename `"adi-agent.toml"`). Ignored when `children` is provided. */
  label?: string;
  /** Custom label content (e.g. from an explicit markdown link). */
  children?: ReactNode;
  /** Optional visible compact entity identifier (e.g. chat runId, task ID, note ID). */
  badgeId?: string;
  /** Optional paired remote machine petname to display as a subtle node tag. */
  node?: string;
  /** Optional full path used to pick a code vs text file icon. */
  filePath?: string;
  title?: string;
  /** Open the resource in a new browser tab. */
  newTab?: boolean;
  className?: string;
  onClick?: MouseEventHandler<HTMLAnchorElement>;
  onAuxClick?: MouseEventHandler<HTMLAnchorElement>;
  "data-file-path"?: string;
  "data-adi-token"?: string;
}

export function ResourceIcon({
  kind,
  filePath,
  className = "size-2.75",
}: {
  kind: ResourceKind;
  filePath?: string;
  className?: string;
}) {
  if (kind === "chat") return <MessageSquare aria-hidden="true" className={className} />;
  if (kind === "task") return <CircleCheck aria-hidden="true" className={className} />;
  if (kind === "knowledge") return <BookOpen aria-hidden="true" className={className} />;
  if (kind === "agent") return <Bot aria-hidden="true" className={className} />;
  if (kind === "app") return <LayoutGrid aria-hidden="true" className={className} />;
  const Icon = filePath && languageForPath(filePath) === "plain" ? FileText : FileCode;
  return <Icon aria-hidden="true" className={className} />;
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
 * Scales across Files, Tasks, Knowledge, Agents, and Chats.
 */
export function ResourceLabel({
  kind,
  to,
  prefix,
  label,
  children,
  badgeId,
  node,
  filePath,
  title,
  newTab = false,
  className,
  onClick,
  onAuxClick,
  "data-file-path": dataFilePath,
  "data-adi-token": dataAdiToken,
}: ResourceLabelProps) {
  const inRouter = useInRouterContext();
  const classes = cn("resource-label", `resource-label--${kind}`, className);
  const tabProps = newTab ? { target: "_blank", rel: "noopener noreferrer" } : {};
  const slot = kind === "file" ? "chat-file-link" : "resource-label";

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
      {badgeId ? (
        <span className="resource-label__id" data-slot="resource-label-id">
          {badgeId}
        </span>
      ) : null}
      {node ? <span className="resource-label__node">@{node}</span> : null}
    </>
  );

  if (inRouter) {
    return (
      <Link
        to={to}
        title={title}
        {...tabProps}
        data-slot={slot}
        data-resource-kind={kind}
        data-file-path={dataFilePath}
        data-adi-token={dataAdiToken}
        className={classes}
        onClick={onClick}
        onAuxClick={onAuxClick}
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
      data-slot={slot}
      data-resource-kind={kind}
      data-file-path={dataFilePath}
      data-adi-token={dataAdiToken}
      className={classes}
      onClick={onClick}
      onAuxClick={onAuxClick}
    >
      {content}
    </a>
  );
}
