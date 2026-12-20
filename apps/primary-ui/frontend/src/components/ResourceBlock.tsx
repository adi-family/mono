import { useEffect, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, Copy } from "lucide-react";
import { Link, useInRouterContext } from "react-router-dom";

import { cn } from "@design-system/ui";

import { copyAdiRef, describeAdiRef, type AdiRef } from "../lib/adi-refs";
import { setFilesSource } from "../lib/files-source";
import { setKnowledgeSource } from "../lib/knowledge-source";
import { setTasksSource } from "../lib/tasks-source";
import { ResourceIcon, ResourceLabel } from "./ResourceLabel";

function activateRefSource(ref: AdiRef, fallbackSource?: string) {
  const source = ref.source ?? fallbackSource;
  if (ref.kind === "file") setFilesSource(source);
  else if (ref.kind === "task") setTasksSource(source);
  else if (ref.kind === "knowledge") setKnowledgeSource(source);
}

/**
 * Render any `AdiRef` as a compact inline glass pill (`ResourceLabel`), activating the
 * target machine source on click for fleet-aware navigation.
 */
export function AdiRefChip({
  adiRef,
  source,
  children,
}: {
  adiRef: AdiRef;
  source?: string;
  children?: ReactNode;
}) {
  const display = describeAdiRef(adiRef, source);
  return (
    <ResourceLabel
      kind={display.kind}
      to={display.href}
      prefix={children === undefined ? display.prefix : undefined}
      label={children === undefined ? display.name : undefined}
      badgeId={display.badgeId}
      node={adiRef.source}
      filePath={display.filePath}
      title={display.title}
      newTab={display.newTab}
      data-file-path={display.filePath}
      data-adi-token={display.token}
      onClick={() => activateRefSource(adiRef, source)}
    >
      {children}
    </ResourceLabel>
  );
}

/**
 * Standalone custom block card for `![[kind:target|Label]]` embeds and standalone
 * `[[kind:target|Label]]` lines in Markdown.
 */
export function ResourceBlock({
  adiRef,
  source,
  className,
}: {
  adiRef: AdiRef;
  source?: string;
  className?: string;
}) {
  const inRouter = useInRouterContext();
  const display = describeAdiRef(adiRef, source);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const tabProps = display.newTab ? { target: "_blank", rel: "noopener noreferrer" } : {};
  const onNavigate = () => activateRefSource(adiRef, source);

  const linkBody = (
    <>
      <span className="resource-block__icon" aria-hidden="true">
        <ResourceIcon kind={display.kind} filePath={display.filePath} className="size-4" />
      </span>
      <span className="resource-block__body">
        <span className="resource-block__meta">
          <span className="resource-block__kind">{display.kindLabel}</span>
          {adiRef.source ? <span className="resource-block__node">@{adiRef.source}</span> : null}
        </span>
        <span className="resource-block__title">{display.name}</span>
        {display.subtitle && display.subtitle !== display.name ? (
          <span className="resource-block__subtitle">{display.subtitle}</span>
        ) : null}
      </span>
      <ArrowUpRight aria-hidden="true" className="resource-block__arrow size-3.5 shrink-0" />
    </>
  );

  return (
    <div
      data-slot="resource-block"
      data-resource-kind={display.kind}
      data-adi-token={display.token}
      data-file-path={display.filePath}
      className={cn("resource-block", `resource-block--${display.kind}`, className)}
    >
      {inRouter ? (
        <Link
          to={display.href}
          title={display.title}
          {...tabProps}
          className="resource-block__link"
          onClick={onNavigate}
        >
          {linkBody}
        </Link>
      ) : (
        <a
          href={display.href}
          title={display.title}
          {...tabProps}
          className="resource-block__link"
          onClick={onNavigate}
        >
          {linkBody}
        </a>
      )}
      <button
        type="button"
        aria-label={`Copy ${display.kindLabel.toLowerCase()} reference`}
        title={copied ? "Copied reference" : `Copy ${display.token}`}
        data-slot="resource-block-copy"
        className="resource-block__copy"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void copyAdiRef(adiRef).then((ok) => {
            if (ok) setCopied(true);
          });
        }}
      >
        {copied ? (
          <Check aria-hidden="true" className="size-3.5 text-emerald-500" />
        ) : (
          <Copy aria-hidden="true" className="size-3.5" />
        )}
      </button>
    </div>
  );
}
