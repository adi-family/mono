import { useCallback } from "react";
import { ChevronDown, ChevronRight, Globe, Home, Network, Plus } from "lucide-react";

import {
  cn,
  jsonStorageCodec,
  useLocalStorageState,
  type LocalStorageCodec,
} from "@design-system/ui";

import {
  baseInitial,
  scopedBaseKey,
  type KnowledgeBaseDto,
  type KnowledgeLevel,
} from "../../lib/knowledge";
import { sourceName } from "../../lib/app-chat-sources";
import { ScopeIcon } from "./ScopeIcon";

interface SidebarExpandedState {
  global: boolean | null;
  agent: boolean;
  project: boolean;
}

const SIDEBAR_EXPANDED_KEY = "adi.knowledge.sidebar.expanded.v1";

const DEFAULT_EXPANDED: SidebarExpandedState = {
  global: null,
  agent: false,
  project: false,
};

const sidebarExpandedCodec: LocalStorageCodec<SidebarExpandedState> = {
  parse: (stored) => {
    const raw = jsonStorageCodec.parse(stored);
    if (typeof raw !== "object" || raw === null) return DEFAULT_EXPANDED;
    const rec = raw as Record<string, unknown>;
    return {
      global: typeof rec.global === "boolean" ? rec.global : DEFAULT_EXPANDED.global,
      agent: typeof rec.agent === "boolean" ? rec.agent : DEFAULT_EXPANDED.agent,
      project: typeof rec.project === "boolean" ? rec.project : DEFAULT_EXPANDED.project,
    };
  },
  serialize: (value) => JSON.stringify(value),
};

export function KnowledgeSidebar({
  multiSource = false,
  isHome,
  isSimilarity,
  isGlobalSearch,
  mobileVisible,
  totalNotes,
  grouped,
  activeBaseKey,
  labelForBase,
  onGoHome,
  onOpenSimilarity,
  onOpenBase,
  onNewBase,
}: {
  multiSource?: boolean;
  isHome: boolean;
  isSimilarity: boolean;
  isGlobalSearch: boolean;
  mobileVisible: boolean;
  totalNotes: number;
  grouped: {
    agent: readonly KnowledgeBaseDto[];
    project: readonly KnowledgeBaseDto[];
    global: readonly KnowledgeBaseDto[];
  };
  activeBaseKey: string | null;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onGoHome: () => void;
  onOpenSimilarity: () => void;
  onOpenBase: (base: KnowledgeBaseDto) => void;
  onNewBase: (level?: KnowledgeLevel) => void;
}) {
  const [expanded, setExpanded] = useLocalStorageState<SidebarExpandedState>(
    SIDEBAR_EXPANDED_KEY,
    DEFAULT_EXPANDED,
    sidebarExpandedCodec,
  );

  const toggleGroup = useCallback(
    (level: KnowledgeLevel, currentlyOpen: boolean) => {
      setExpanded((current) => ({ ...current, [level]: !currentlyOpen }));
    },
    [setExpanded],
  );

  const renderCollapsibleGroup = (
    title: string,
    level: KnowledgeLevel,
    items: readonly KnowledgeBaseDto[],
    roundedAvatar: boolean,
    alwaysShow = false,
  ) => {
    if (!alwaysShow && items.length === 0) return null;
    const showBody = level === "global" ? (expanded.global ?? items.length > 0) : expanded[level];
    const hasActiveChild =
      !isHome &&
      !isSimilarity &&
      !isGlobalSearch &&
      activeBaseKey !== null &&
      items.some((base) => scopedBaseKey(base.node, base.id) === activeBaseKey);

    return (
      <div
        data-slot={`knowledge-sidebar-group-${level}`}
        data-expanded={showBody ? "true" : "false"}
        className="flex flex-col gap-0.5"
      >
        <button
          type="button"
          aria-expanded={showBody}
          onClick={() => toggleGroup(level, showBody)}
          className={cn(
            "focus-visible:ring-ring flex h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-2",
            hasActiveChild && !showBody
              ? "bg-muted/70 text-foreground font-medium"
              : "text-foreground/90 hover:bg-muted/50 bg-transparent",
          )}
        >
          {level === "global" ? (
            <Globe
              aria-hidden="true"
              strokeWidth={1.8}
              className="text-muted-foreground size-4 shrink-0"
            />
          ) : (
            <ScopeIcon level={level} className="text-muted-foreground size-4 shrink-0" />
          )}
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <span className="text-muted-foreground shrink-0 font-mono text-xs">{items.length}</span>
          {showBody ? (
            <ChevronDown aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
          ) : (
            <ChevronRight aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
          )}
        </button>

        {showBody && (
          <div className="ml-2.5 flex flex-col gap-0.5 border-l border-border/60 pl-2">
            {items.length === 0 ? (
              <button
                type="button"
                onClick={() => onNewBase(level)}
                className="text-muted-foreground hover:bg-muted/50 hover:text-foreground flex h-8 items-center gap-1.5 rounded-md px-2 text-xs transition-colors"
              >
                <Plus aria-hidden="true" className="size-3 shrink-0" />
                New {title.toLowerCase()} base
              </button>
            ) : (
              items.map((base) => {
                const display = labelForBase(base);
                const key = scopedBaseKey(base.node, base.id);
                const isActive =
                  !isHome && !isSimilarity && !isGlobalSearch && activeBaseKey === key;
                const machineTitle = multiSource ? ` · ${sourceName(base.node)}` : "";
                return (
                  <button
                    key={key}
                    type="button"
                    data-slot="knowledge-base-item"
                    data-base-id={base.id}
                    data-source={base.node ?? ""}
                    data-active={isActive ? "true" : undefined}
                    onClick={() => onOpenBase(base)}
                    title={`${display} (${base.id}${machineTitle})`}
                    className={cn(
                      "focus-visible:ring-ring flex w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors outline-none focus-visible:ring-2",
                      multiSource ? "min-h-10 py-1.5" : "h-9",
                      isActive
                        ? "bg-muted text-foreground font-medium"
                        : "text-foreground/90 hover:bg-muted/50 bg-transparent",
                    )}
                  >
                    <span
                      className={cn(
                        "bg-muted text-foreground/90 flex size-5.5 shrink-0 items-center justify-center text-[10px] font-semibold",
                        roundedAvatar ? "rounded-full" : "rounded-md",
                      )}
                    >
                      {baseInitial(display)}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate leading-tight">{display}</span>
                      {multiSource && (
                        <span
                          data-slot="knowledge-base-source"
                          className="text-muted-foreground truncate text-[11px] leading-tight font-normal"
                        >
                          {sourceName(base.node)}
                        </span>
                      )}
                    </span>
                    <span className="text-muted-foreground shrink-0 font-mono text-[11px]">
                      {base.notes}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <nav
      data-region="knowledge-bases"
      aria-label="Knowledge bases"
      className={cn(
        "border-border flex w-full shrink-0 flex-col gap-3 overflow-y-auto px-3 py-4 md:flex md:w-[252px] md:border-r lg:w-[268px]",
        mobileVisible ? "flex" : "hidden",
      )}
    >
      <div className="flex flex-1 flex-col gap-1">
        {/* 1. Home */}
        <button
          type="button"
          data-slot="knowledge-home-nav"
          data-active={isHome ? "true" : undefined}
          onClick={onGoHome}
          className={cn(
            "focus-visible:ring-ring flex h-9 w-full shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-2",
            isHome
              ? "bg-muted text-foreground font-medium"
              : "text-foreground/90 hover:bg-muted/50 bg-transparent",
          )}
        >
          <Home
            aria-hidden="true"
            strokeWidth={1.8}
            className="text-muted-foreground size-4 shrink-0"
          />
          <span className="min-w-0 flex-1 truncate">Home</span>
          <span className="text-muted-foreground ml-auto font-mono text-xs">{totalNotes}</span>
        </button>

        {/* 2. Global */}
        {renderCollapsibleGroup("Global", "global", grouped.global, false, true)}

        {/* 3. Similarity */}
        <button
          type="button"
          data-slot="knowledge-similarity-nav"
          data-active={isSimilarity ? "true" : undefined}
          onClick={onOpenSimilarity}
          className={cn(
            "focus-visible:ring-ring flex h-9 w-full shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-2",
            isSimilarity
              ? "bg-muted text-foreground font-medium"
              : "text-foreground/90 hover:bg-muted/50 bg-transparent",
          )}
        >
          <Network
            aria-hidden="true"
            strokeWidth={1.8}
            className="text-muted-foreground size-4 shrink-0"
          />
          <span className="min-w-0 flex-1 truncate">Similarity</span>
        </button>

        <div className="bg-border/60 my-1.5 h-px shrink-0" />

        {/* 4. Agents (collapsed by default) */}
        {renderCollapsibleGroup("Agents", "agent", grouped.agent, true)}

        {/* 5. Projects (collapsed by default) */}
        {renderCollapsibleGroup("Projects", "project", grouped.project, false)}
      </div>

      <button
        type="button"
        data-slot="knowledge-new-base-sidebar"
        onClick={() => onNewBase("global")}
        className="text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:ring-ring flex h-9 w-full shrink-0 items-center gap-2 rounded-md px-2.5 text-[13px] transition-colors outline-none focus-visible:ring-2"
      >
        <Plus aria-hidden="true" strokeWidth={2} className="size-3.5 shrink-0" />
        New knowledge base
      </button>
    </nav>
  );
}
