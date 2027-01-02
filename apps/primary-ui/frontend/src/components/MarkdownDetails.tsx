import { Children, isValidElement, type ComponentProps, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { ExtraProps } from "react-markdown";

import { cn } from "@design-system/ui";

export function MarkdownSummary({
  node: _node,
  children,
  className,
  ...props
}: ComponentProps<"summary"> & ExtraProps) {
  return (
    <summary
      {...props}
      data-slot="markdown-summary"
      className={cn(
        "hover:bg-foreground/[0.04] focus-visible:ring-ring/50 flex cursor-pointer list-none items-start gap-2 px-3 py-2 text-left font-medium transition-colors duration-120 outline-none select-none focus-visible:ring-2 focus-visible:ring-inset [&::-webkit-details-marker]:hidden",
        className,
      )}
    >
      <ChevronRight
        aria-hidden="true"
        strokeWidth={1.5}
        data-slot="markdown-details-chevron"
        className="text-muted-foreground mt-[0.22em] size-3.5 shrink-0 transition-transform duration-120 motion-reduce:transition-none"
      />
      <span className="min-w-0 flex-1 wrap-anywhere [&>p]:m-0 [&>p]:inline">{children}</span>
    </summary>
  );
}

function isSummaryElement(child: ReactNode): boolean {
  if (!isValidElement(child)) return false;
  return child.type === "summary" || child.type === MarkdownSummary;
}

function isWhitespaceNode(child: ReactNode): boolean {
  return typeof child === "string" && child.trim() === "";
}

export function MarkdownDetails({
  node: _node,
  children,
  className,
  ...props
}: ComponentProps<"details"> & ExtraProps) {
  const items = Children.toArray(children);
  let summaryNode: ReactNode = null;
  const bodyItems: ReactNode[] = [];

  for (const item of items) {
    if (!summaryNode && isSummaryElement(item)) {
      summaryNode = item;
    } else {
      bodyItems.push(item);
    }
  }

  while (bodyItems.length > 0 && isWhitespaceNode(bodyItems[0])) bodyItems.shift();
  while (bodyItems.length > 0 && isWhitespaceNode(bodyItems[bodyItems.length - 1])) {
    bodyItems.pop();
  }

  return (
    <details
      {...props}
      data-slot="markdown-details"
      className={cn(
        "border-border/80 bg-foreground/[0.025] my-2.5 overflow-hidden rounded-lg border",
        className,
      )}
    >
      {summaryNode ?? <MarkdownSummary>Details</MarkdownSummary>}
      {bodyItems.length > 0 && (
        <div
          data-slot="markdown-details-body"
          className="border-border/60 border-t px-3 py-2.5 [&>:first-child]:mt-0 [&>:last-child]:mb-0"
        >
          {bodyItems}
        </div>
      )}
    </details>
  );
}
