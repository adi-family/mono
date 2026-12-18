import { Globe, Plus } from "lucide-react";

import { cn } from "@design-system/ui";

import { baseInitial, type KnowledgeBaseDto, type KnowledgeLevel } from "../../lib/knowledge";
import { ScopeIcon } from "./ScopeIcon";

export function KnowledgeSidebar({
  isHome,
  isGlobalSearch,
  mobileVisible,
  totalNotes,
  grouped,
  activeBaseId,
  labelForBase,
  onGoHome,
  onOpenBase,
  onNewBase,
}: {
  isHome: boolean;
  isGlobalSearch: boolean;
  mobileVisible: boolean;
  totalNotes: number;
  grouped: {
    agent: readonly KnowledgeBaseDto[];
    project: readonly KnowledgeBaseDto[];
    global: readonly KnowledgeBaseDto[];
  };
  activeBaseId: string | null;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onGoHome: () => void;
  onOpenBase: (baseId: string) => void;
  onNewBase: () => void;
}) {
  const renderSidebarGroup = (
    title: string,
    level: KnowledgeLevel,
    items: readonly KnowledgeBaseDto[],
    roundedAvatar: boolean,
  ) => {
    if (items.length === 0) return null;
    return (
      <div className="flex flex-col gap-0.5">
        <div className="text-muted-foreground flex items-center gap-2 px-2.5 pb-1.5 text-xs">
          <ScopeIcon level={level} className="size-3.5 shrink-0" />
          <span>{title}</span>
          <span className="ml-auto font-mono text-[11px] opacity-70">{items.length}</span>
        </div>
        {items.map((base) => {
          const display = labelForBase(base);
          const isActive = !isHome && !isGlobalSearch && activeBaseId === base.id;
          return (
            <button
              key={base.id}
              type="button"
              data-slot="knowledge-base-item"
              data-base-id={base.id}
              data-active={isActive ? "true" : undefined}
              onClick={() => onOpenBase(base.id)}
              title={`${display} (${base.id})`}
              className={cn(
                "focus-visible:ring-ring flex h-10 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm outline-none transition-colors focus-visible:ring-2",
                isActive
                  ? "bg-muted text-foreground font-medium"
                  : "text-foreground/90 hover:bg-muted/50 bg-transparent",
              )}
            >
              <span
                className={cn(
                  "bg-muted text-foreground/90 flex size-6 shrink-0 items-center justify-center text-[11px] font-semibold",
                  roundedAvatar ? "rounded-full" : "rounded-md",
                )}
              >
                {baseInitial(display)}
              </span>
              <span className="min-w-0 flex-1 truncate">{display}</span>
              <span className="text-muted-foreground shrink-0 font-mono text-xs">{base.notes}</span>
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <nav
      data-region="knowledge-bases"
      aria-label="Knowledge bases"
      className={cn(
        "border-border flex w-full shrink-0 flex-col gap-5 overflow-y-auto px-3 py-5 md:flex md:w-[252px] md:border-r lg:w-[268px]",
        mobileVisible ? "flex" : "hidden",
      )}
    >
      <button
        type="button"
        data-slot="knowledge-global-nav"
        data-active={isHome ? "true" : undefined}
        onClick={onGoHome}
        className={cn(
          "focus-visible:ring-ring flex h-10 w-full shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-sm outline-none transition-colors focus-visible:ring-2",
          isHome
            ? "bg-muted text-foreground font-medium"
            : "text-foreground/90 hover:bg-muted/50 bg-transparent",
        )}
      >
        <Globe aria-hidden="true" strokeWidth={1.8} className="size-4 shrink-0" />
        <span>Global</span>
        <span className="text-muted-foreground ml-auto font-mono text-xs">{totalNotes}</span>
      </button>

      <div className="flex flex-1 flex-col gap-5">
        {renderSidebarGroup("Agents", "agent", grouped.agent, true)}
        {renderSidebarGroup("Projects", "project", grouped.project, false)}
        {renderSidebarGroup("Shared", "global", grouped.global, false)}
      </div>

      <button
        type="button"
        data-slot="knowledge-new-base-sidebar"
        onClick={onNewBase}
        className="text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:ring-ring flex h-9 w-full shrink-0 items-center gap-2 rounded-md px-2.5 text-[13px] outline-none transition-colors focus-visible:ring-2"
      >
        <Plus aria-hidden="true" strokeWidth={2} className="size-3.5 shrink-0" />
        New knowledge base
      </button>
    </nav>
  );
}
