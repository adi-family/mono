import type { RefObject } from "react";
import { Plus, Search } from "lucide-react";

import { Button } from "@design-system/ui";

import type { KnowledgeLevel } from "../../lib/knowledge";
import { SearchModeToggle } from "./SearchModeToggle";
import type { SearchMode } from "./useKnowledgeActions";

export function KnowledgeHomeView({
  baseCount,
  totalNotes,
  loadedModel,
  globalQuery,
  searchMode,
  homeSearchRef,
  onChangeGlobalQuery,
  onChangeSearchMode,
  onNewBase,
}: {
  baseCount: number;
  totalNotes: number;
  loadedModel: string | null;
  globalQuery: string;
  searchMode: SearchMode;
  homeSearchRef: RefObject<HTMLInputElement | null>;
  onChangeGlobalQuery: (value: string) => void;
  onChangeSearchMode: (mode: SearchMode) => void;
  onNewBase: (level: KnowledgeLevel) => void;
}) {
  return (
    <section
      data-region="knowledge-home"
      aria-label="Knowledge home"
      className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-12"
    >
      <div data-region="home-global" className="flex w-full max-w-[600px] flex-col gap-4">
        <div className="flex flex-col gap-1 text-center">
          <h1 className="text-2xl font-semibold tracking-tight">Knowledge</h1>
          <p className="text-muted-foreground text-xs">
            {totalNotes.toLocaleString()} {totalNotes === 1 ? "note" : "notes"} in {baseCount}{" "}
            {baseCount === 1 ? "knowledge base" : "knowledge bases"}
            {loadedModel ? (
              <>
                {" · "}
                <span className="font-mono">{loadedModel}</span>
              </>
            ) : null}
          </p>
        </div>

        <label className="border-input bg-muted/30 focus-within:border-ring focus-within:ring-ring/40 text-muted-foreground flex h-12 items-center gap-2.5 rounded-xl border px-4 shadow-xs transition-shadow focus-within:ring-2">
          <Search aria-hidden="true" strokeWidth={2} className="size-4.5 shrink-0" />
          <input
            ref={homeSearchRef}
            autoFocus
            type="search"
            data-slot="knowledge-home-search"
            aria-label="Search all knowledge"
            placeholder="Search knowledge…"
            value={globalQuery}
            onChange={(event) => onChangeGlobalQuery(event.target.value)}
            className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[15px] outline-none"
          />
          <kbd className="border-border text-muted-foreground hidden rounded border px-1.5 py-0.5 font-mono text-xs sm:inline">
            ⌘K
          </kbd>
        </label>

        <div className="flex items-center justify-center gap-3">
          <SearchModeToggle searchMode={searchMode} onChange={onChangeSearchMode} compact />
          <span className="text-muted-foreground text-xs">
            {searchMode === "semantic" ? "Search by meaning" : "Keyword match"}
          </span>
        </div>

        {baseCount === 0 && (
          <div
            data-slot="knowledge-empty"
            className="mt-4 flex flex-col items-center gap-2.5 text-center"
          >
            <p className="text-muted-foreground text-xs">No knowledge bases yet.</p>
            <Button type="button" size="sm" variant="outline" onClick={() => onNewBase("global")}>
              <Plus aria-hidden="true" className="size-3.5" />
              New knowledge base
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
