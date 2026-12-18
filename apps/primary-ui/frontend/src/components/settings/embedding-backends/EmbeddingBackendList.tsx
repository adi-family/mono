import { useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { Layers, LoaderCircle, Plus, Search, X } from "lucide-react";
import { Link } from "react-router-dom";

import { Button, Card, SettingsSection } from "@design-system/ui";

import {
  filterEmbeddingBackends,
  newEmbeddingBackendHref,
  sortEmbeddingBackends,
  type EmbeddingBackendsState,
} from "../../../lib/embedding-backends";
import { LoadProblem, Messages } from "../shared";
import { ConsumerAssignmentsSection } from "./ConsumerAssignmentsSection";
import { EmbeddingBackendRow } from "./EmbeddingBackendRow";
import type { EmbeddingBackendActions } from "./useEmbeddingBackendActions";

const description =
  "Vector embedding models shared across code indexing, knowledge bases, and facts.";

export function EmbeddingBackendList({
  machine,
  query,
  actions,
}: {
  machine: string;
  query: UseQueryResult<EmbeddingBackendsState>;
  actions: EmbeddingBackendActions;
}) {
  const [search, setSearch] = useState("");
  const all = sortEmbeddingBackends(query.data?.backends ?? []);
  const unavailableCount = all.filter((item) => !item.available).length;
  const shown = filterEmbeddingBackends(all, search);
  const isFiltered = !!search.trim();

  return (
    <SettingsSection
      data-slot="settings-embedding-backends"
      title="Embedding backends"
      description={description}
      actions={
        <Button asChild data-slot="embedding-backend-new">
          <Link to={newEmbeddingBackendHref()}>
            <Plus className="size-4" aria-hidden="true" />
            New backend
          </Link>
        </Button>
      }
    >
      <Messages actions={actions} slotPrefix="embedding-backend" />
      {query.isPending ? (
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> Loading
          embedding backends…
        </p>
      ) : query.isError && !query.data ? (
        <LoadProblem subject="embedding backends" machine={machine} query={query} />
      ) : (
        <>
          {all.length === 0 ? (
            <div
              data-slot="embedding-backends-empty"
              className="rounded-xl border border-dashed px-6 py-14 text-center"
            >
              <Layers className="text-muted-foreground mx-auto mb-4 size-6" aria-hidden="true" />
              <h4 className="font-medium">No embedding backends on {machine} yet</h4>
              <p className="text-muted-foreground mx-auto mt-2 max-w-sm text-sm leading-relaxed">
                Add a local Candle, Ollama, OpenAI-compatible, or offline Hash backend, or run{" "}
                <code className="font-mono">adi-mono embeddings seed</code> to materialize the
                defaults.
              </p>
              <Button asChild className="mt-5">
                <Link to={newEmbeddingBackendHref()}>
                  <Plus className="size-4" aria-hidden="true" />
                  New backend
                </Link>
              </Button>
            </div>
          ) : (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-3">
                <div className="focus-within:ring-ring flex min-w-48 flex-1 items-center gap-2 rounded-lg border px-3 focus-within:ring-2 sm:max-w-72">
                  <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                  <input
                    aria-label="Search embedding backends"
                    placeholder="Search backends, models, consumers…"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    className="placeholder:text-muted-foreground h-8 w-full min-w-0 bg-transparent text-sm outline-none"
                  />
                  {search && (
                    <button
                      type="button"
                      aria-label="Clear search"
                      className="focus-visible:ring-ring rounded-sm outline-none focus-visible:ring-2"
                      onClick={() => setSearch("")}
                    >
                      <X className="text-muted-foreground size-4" aria-hidden="true" />
                    </button>
                  )}
                </div>
                <p
                  role="status"
                  data-slot="embedding-backends-count"
                  className="text-muted-foreground text-xs sm:ml-auto"
                >
                  {isFiltered ? `${shown.length} of ${all.length}` : all.length}{" "}
                  {all.length === 1 ? "backend" : "backends"}
                  {unavailableCount > 0 ? ` · ${unavailableCount} unavailable` : ""}
                </p>
              </div>

              {query.isError && (
                <p role="alert" className="text-muted-foreground mb-3 text-xs">
                  Couldn’t refresh just now; showing the last list that loaded.
                </p>
              )}

              {shown.length > 0 ? (
                <Card className="gap-0 p-0 shadow-none">
                  <ul aria-label="Embedding backends" className="divide-y">
                    {shown.map((item) => (
                      <EmbeddingBackendRow key={item.id} backend={item} />
                    ))}
                  </ul>
                </Card>
              ) : (
                <div className="rounded-xl border border-dashed py-12 text-center">
                  <h4 className="font-medium">No backends match</h4>
                  <Button variant="outline" className="mt-4" onClick={() => setSearch("")}>
                    Reset search
                  </Button>
                </div>
              )}
            </>
          )}

          <ConsumerAssignmentsSection
            backends={all}
            assignments={query.data.assignments ?? []}
            actions={actions}
          />
        </>
      )}
    </SettingsSection>
  );
}
