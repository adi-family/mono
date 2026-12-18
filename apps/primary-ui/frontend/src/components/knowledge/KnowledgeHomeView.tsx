import type { RefObject } from "react";
import { Bot, FileText, Folder, Globe, Plus, Search } from "lucide-react";

import { Button } from "@design-system/ui";

import {
  baseInitial,
  formatKnowledgeAge,
  type KnowledgeBaseDto,
  type KnowledgeLevel,
} from "../../lib/knowledge";
import { SearchModeToggle } from "./SearchModeToggle";
import type { SearchMode } from "./useKnowledgeActions";

export function KnowledgeHomeView({
  bases,
  grouped,
  projectNames,
  totalNotes,
  totalStale,
  loadedModel,
  globalQuery,
  searchMode,
  homeSearchRef,
  labelForBase,
  onChangeGlobalQuery,
  onChangeSearchMode,
  onOpenBase,
  onNewBase,
}: {
  bases: readonly KnowledgeBaseDto[];
  grouped: {
    agent: readonly KnowledgeBaseDto[];
    project: readonly KnowledgeBaseDto[];
    global: readonly KnowledgeBaseDto[];
  };
  projectNames: ReadonlyMap<string, string>;
  totalNotes: number;
  totalStale: number;
  loadedModel: string | null;
  globalQuery: string;
  searchMode: SearchMode;
  homeSearchRef: RefObject<HTMLInputElement | null>;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onChangeGlobalQuery: (value: string) => void;
  onChangeSearchMode: (mode: SearchMode) => void;
  onOpenBase: (baseId: string) => void;
  onNewBase: (level: KnowledgeLevel) => void;
}) {
  return (
    <section
      data-region="knowledge-home"
      aria-label="Knowledge home"
      className="flex min-w-0 flex-1 flex-col gap-9 overflow-y-auto px-6 py-8 lg:px-12 lg:py-10"
    >
      {/* GLOBAL HERO + SEARCH */}
      <div data-region="home-global" className="flex max-w-[760px] flex-col gap-4">
        <div className="flex items-center gap-2.5">
          <Globe
            aria-hidden="true"
            strokeWidth={1.8}
            className="text-muted-foreground size-5.5 shrink-0"
          />
          <h1 className="text-2xl font-semibold tracking-tight">Knowledge</h1>
        </div>
        <p className="text-muted-foreground text-sm">
          {totalNotes.toLocaleString()} {totalNotes === 1 ? "note" : "notes"} in {bases.length}{" "}
          {bases.length === 1 ? "knowledge base" : "knowledge bases"}
          {totalStale > 0 ? ` · ${totalStale} stale` : ""}
          {loadedModel ? (
            <>
              {" · "}
              <span className="font-mono text-xs">{loadedModel}</span>
            </>
          ) : null}
        </p>
        <label className="border-input bg-muted/30 focus-within:border-ring focus-within:ring-ring/40 text-muted-foreground flex h-12 items-center gap-2.5 rounded-[10px] border px-3.5 transition-shadow focus-within:ring-2">
          <Search aria-hidden="true" strokeWidth={2} className="size-4.5 shrink-0" />
          <input
            ref={homeSearchRef}
            type="search"
            data-slot="knowledge-home-search"
            aria-label="Search all knowledge"
            placeholder="Search across every agent, project, and shared knowledge base"
            value={globalQuery}
            onChange={(event) => onChangeGlobalQuery(event.target.value)}
            className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[15px] outline-none"
          />
          <kbd className="border-border text-muted-foreground hidden rounded border px-1.5 py-0.5 font-mono text-xs sm:inline">
            ⌘K
          </kbd>
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <SearchModeToggle searchMode={searchMode} onChange={onChangeSearchMode} />
          <span className="text-muted-foreground text-xs">
            {searchMode === "semantic"
              ? "Embeddings — finds notes by what you meant"
              : "Full text — instant keyword match"}
          </span>
        </div>
      </div>

      {bases.length === 0 ? (
        <div
          data-slot="knowledge-empty"
          className="border-border flex max-w-md flex-col items-start gap-3 rounded-xl border p-6"
        >
          <p className="font-medium">No knowledge bases yet</p>
          <p className="text-muted-foreground text-sm leading-relaxed">
            Create a shared, project, or agent knowledge base to store notes that agents and humans
            can search by meaning.
          </p>
          <Button type="button" size="sm" onClick={() => onNewBase("global")}>
            <Plus aria-hidden="true" className="size-3.5" />
            New knowledge base
          </Button>
        </div>
      ) : (
        <>
          {/* AGENTS */}
          {grouped.agent.length > 0 && (
            <div data-region="home-agents" className="flex flex-col gap-3">
              <div className="text-muted-foreground flex items-center gap-2">
                <Bot aria-hidden="true" strokeWidth={1.8} className="size-4 shrink-0" />
                <h2 className="text-foreground text-[15px] font-medium">Agents</h2>
                <span className="font-mono text-xs">{grouped.agent.length}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="ml-auto h-8 gap-1.5 px-2.5 text-xs"
                  onClick={() => onNewBase("agent")}
                >
                  <Plus aria-hidden="true" className="size-3.5" />
                  New base
                </Button>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
                {grouped.agent.map((base) => {
                  const display = labelForBase(base);
                  const age = formatKnowledgeAge(base.updated_at || base.created_at);
                  return (
                    <button
                      key={base.id}
                      type="button"
                      data-slot="knowledge-home-card"
                      data-base-id={base.id}
                      onClick={() => onOpenBase(base.id)}
                      className="border-border hover:bg-muted/40 focus-visible:ring-ring flex flex-col items-start gap-2.5 rounded-[10px] border bg-transparent p-4 text-left text-sm outline-none transition-colors focus-visible:ring-2"
                    >
                      <span className="flex w-full items-center gap-2.5">
                        <span className="bg-muted text-foreground flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold">
                          {baseInitial(display)}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-medium">{display}</span>
                      </span>
                      <span className="text-muted-foreground w-full truncate text-[13px]">
                        {base.description ||
                          (base.memory ? "Agent memory" : `agent · ${base.name}`)}
                      </span>
                      <span className="text-muted-foreground flex w-full items-center gap-3 font-mono text-xs">
                        <span className="inline-flex items-center gap-1">
                          <FileText aria-hidden="true" strokeWidth={1.8} className="size-3" />
                          {base.notes} {base.notes === 1 ? "note" : "notes"}
                        </span>
                        <span>{age === "now" ? "just now" : `${age} ago`}</span>
                        {base.stale > 0 && (
                          <span className="text-warning ml-auto">{base.stale} stale</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {grouped.agent.length > 0 &&
            (grouped.project.length > 0 || grouped.global.length > 0) && (
              <div className="bg-border h-px shrink-0" />
            )}

          {/* PROJECTS */}
          {grouped.project.length > 0 && (
            <div data-region="home-projects" className="flex flex-col gap-3">
              <div className="text-muted-foreground flex items-center gap-2">
                <Folder aria-hidden="true" strokeWidth={1.8} className="size-4 shrink-0" />
                <h2 className="text-foreground text-[15px] font-medium">Projects</h2>
                <span className="font-mono text-xs">{grouped.project.length}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="ml-auto h-8 gap-1.5 px-2.5 text-xs"
                  onClick={() => onNewBase("project")}
                >
                  <Plus aria-hidden="true" className="size-3.5" />
                  New base
                </Button>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
                {grouped.project.map((base) => {
                  const display = labelForBase(base);
                  const ownerLabel =
                    (base.owner && projectNames.get(base.owner)) || base.owner || "";
                  const age = formatKnowledgeAge(base.updated_at || base.created_at);
                  return (
                    <button
                      key={base.id}
                      type="button"
                      data-slot="knowledge-home-card"
                      data-base-id={base.id}
                      onClick={() => onOpenBase(base.id)}
                      className="border-border hover:bg-muted/40 focus-visible:ring-ring flex flex-col items-start gap-2.5 rounded-[10px] border bg-transparent p-4 text-left text-sm outline-none transition-colors focus-visible:ring-2"
                    >
                      <span className="flex w-full items-center gap-2.5">
                        <span className="bg-muted text-foreground flex size-7 shrink-0 items-center justify-center rounded-md text-xs font-semibold">
                          {baseInitial(base.name)}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate font-medium">{base.name}</span>
                          <span className="text-muted-foreground truncate text-xs">
                            {ownerLabel || display}
                          </span>
                        </span>
                      </span>
                      {base.description && (
                        <span className="text-muted-foreground line-clamp-2 w-full text-[13px] leading-snug">
                          {base.description}
                        </span>
                      )}
                      <span className="text-muted-foreground flex w-full items-center gap-3 font-mono text-xs">
                        <span className="inline-flex items-center gap-1">
                          <FileText aria-hidden="true" strokeWidth={1.8} className="size-3" />
                          {base.notes} {base.notes === 1 ? "note" : "notes"}
                        </span>
                        <span>{age === "now" ? "just now" : `${age} ago`}</span>
                        {base.stale > 0 && (
                          <span className="text-warning ml-auto">{base.stale} stale</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {grouped.project.length > 0 && grouped.global.length > 0 && (
            <div className="bg-border h-px shrink-0" />
          )}

          {/* SHARED (GLOBAL) BASES */}
          {grouped.global.length > 0 && (
            <div data-region="home-shared" className="flex flex-col gap-3">
              <div className="text-muted-foreground flex items-center gap-2">
                <Globe aria-hidden="true" strokeWidth={1.8} className="size-4 shrink-0" />
                <h2 className="text-foreground text-[15px] font-medium">Shared</h2>
                <span className="font-mono text-xs">{grouped.global.length}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="ml-auto h-8 gap-1.5 px-2.5 text-xs"
                  onClick={() => onNewBase("global")}
                >
                  <Plus aria-hidden="true" className="size-3.5" />
                  New base
                </Button>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
                {grouped.global.map((base) => {
                  const display = labelForBase(base);
                  const age = formatKnowledgeAge(base.updated_at || base.created_at);
                  return (
                    <button
                      key={base.id}
                      type="button"
                      data-slot="knowledge-home-card"
                      data-base-id={base.id}
                      onClick={() => onOpenBase(base.id)}
                      className="border-border hover:bg-muted/40 focus-visible:ring-ring flex flex-col items-start gap-2.5 rounded-[10px] border bg-transparent p-4 text-left text-sm outline-none transition-colors focus-visible:ring-2"
                    >
                      <span className="flex w-full items-center gap-2.5">
                        <span className="bg-muted text-foreground flex size-7 shrink-0 items-center justify-center rounded-md text-xs font-semibold">
                          {baseInitial(display)}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-medium">{display}</span>
                      </span>
                      {base.description && (
                        <span className="text-muted-foreground line-clamp-2 w-full text-[13px] leading-snug">
                          {base.description}
                        </span>
                      )}
                      <span className="text-muted-foreground flex w-full items-center gap-3 font-mono text-xs">
                        <span className="inline-flex items-center gap-1">
                          <FileText aria-hidden="true" strokeWidth={1.8} className="size-3" />
                          {base.notes} {base.notes === 1 ? "note" : "notes"}
                        </span>
                        <span>{age === "now" ? "just now" : `${age} ago`}</span>
                        {base.stale > 0 && (
                          <span className="text-warning ml-auto">{base.stale} stale</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
