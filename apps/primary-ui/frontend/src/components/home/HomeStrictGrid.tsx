import { useRef, type ReactNode } from "react";
import { Search, X } from "lucide-react";

import { Button } from "@design-system/ui";

import type { HomeApp } from "../../lib/home-apps";
import { AppTile } from "./AppTile";

export function HomeStrictGrid({
  apps,
  totalCount,
  query,
  loading,
  onQueryChange,
  statusNotice,
}: {
  apps: HomeApp[];
  totalCount: number;
  query: string;
  loading: boolean;
  onQueryChange: (value: string) => void;
  statusNotice: ReactNode;
}) {
  const searchRef = useRef<HTMLInputElement>(null);

  return (
    <section aria-labelledby="home-apps-title" className="flex-1">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <h3 id="home-apps-title" className="text-sm font-semibold">
            All apps
          </h3>
          <span
            data-slot="home-app-count"
            className="bg-muted text-muted-foreground rounded-md px-1.5 py-0.5 text-[11px] tabular-nums"
          >
            {totalCount}
          </span>
        </div>
        <div className="relative w-full sm:w-60">
          <Search
            className="text-muted-foreground pointer-events-none absolute top-2.5 left-3 size-4"
            aria-hidden="true"
          />
          <input
            ref={searchRef}
            type="search"
            aria-label="Search apps"
            placeholder="Search apps…"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            className="border-input placeholder:text-muted-foreground focus-visible:ring-ring h-9 w-full rounded-lg border bg-transparent pr-9 pl-9 text-sm outline-none focus-visible:ring-2 [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query && (
            <Button
              variant="ghost"
              size="icon"
              className="absolute top-1 right-1 size-7"
              aria-label="Clear app search"
              onClick={() => {
                onQueryChange("");
                searchRef.current?.focus();
              }}
            >
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>

      <ul
        aria-label="Applications"
        aria-busy={loading}
        className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,8rem),1fr))] gap-2 sm:gap-3"
      >
        {apps.map((app) => (
          <li key={app.key} data-source={app.source} className="min-w-0">
            <AppTile app={app} />
          </li>
        ))}
      </ul>
      {statusNotice}
    </section>
  );
}
