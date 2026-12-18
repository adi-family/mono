import { useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { ArrowUpRight, Brain, LoaderCircle, Plus, Search, X } from "lucide-react";
import { Link } from "react-router-dom";

import { Button, Card, Select, SettingsSection } from "@design-system/ui";

import { appHref } from "../../../lib/app-api";
import {
  filterBackends,
  isGroupBackend,
  newLlmBackendHref,
  sortBackends,
  type BackendStatusFilter,
  type LlmBackendsState,
} from "../../../lib/llm-backends";
import { LoadProblem, Messages } from "../shared";
import { FallbackGroupsSection } from "./FallbackGroupsSection";
import { GlobalSwitchingCard } from "./GlobalSwitchingCard";
import { LlmBackendRow } from "./LlmBackendRow";
import type { LlmBackendActions } from "./useLlmBackendActions";
import { WarningsCard } from "./WarningsCard";

const description =
  "Model logins and API keys shared across your agents. Quota holds are tracked per login.";

export function LlmBackendList({
  machine,
  query,
  actions,
}: {
  machine: string;
  query: UseQueryResult<LlmBackendsState>;
  actions: LlmBackendActions;
}) {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<BackendStatusFilter>("all");
  const all = query.data?.backends ?? [];
  const singleBackends = sortBackends(all.filter((item) => !isGroupBackend(item)));
  const groups = sortBackends(all.filter((item) => isGroupBackend(item)));
  const heldCount = singleBackends.filter((item) => !!item.hold).length;
  const activeFilter: BackendStatusFilter = heldCount > 0 ? statusFilter : "all";
  const shown = filterBackends(singleBackends, search, activeFilter);
  const isFiltered = !!search.trim() || activeFilter !== "all";

  return (
    <SettingsSection
      data-slot="settings-llm-backends"
      title="LLM backends"
      description={
        <>
          {description}{" "}
          <a
            href={appHref("/extended/llm")}
            data-slot="llm-traffic-link"
            className="text-foreground inline-flex items-center gap-0.5 underline underline-offset-4"
          >
            LLM traffic
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </a>
        </>
      }
      actions={
        <Button asChild data-slot="llm-backend-new">
          <Link to={newLlmBackendHref()}>
            <Plus className="size-4" aria-hidden="true" />
            New backend
          </Link>
        </Button>
      }
    >
      <Messages actions={actions} slotPrefix="llm-backend" />
      {query.isPending ? (
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> Loading
          LLM backends…
        </p>
      ) : query.isError && !query.data ? (
        <LoadProblem subject="LLM backends" machine={machine} query={query} />
      ) : (
        <>
          <WarningsCard state={query.data} />
          {singleBackends.length === 0 ? (
            <div
              data-slot="llm-backends-empty"
              className="rounded-xl border border-dashed px-6 py-14 text-center"
            >
              <Brain className="text-muted-foreground mx-auto mb-4 size-6" aria-hidden="true" />
              <h4 className="font-medium">No LLM backends on {machine} yet</h4>
              <p className="text-muted-foreground mx-auto mt-2 max-w-sm text-sm leading-relaxed">
                Set up a CLI subscription (Claude Code, Antigravity, Codex) or an API provider
                (Anthropic, OpenAI, Gemini, Kimi, GLM, Ollama) once, then reuse it across agents.
              </p>
              <Button asChild className="mt-5">
                <Link to={newLlmBackendHref()}>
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
                    aria-label="Search LLM backends"
                    placeholder="Search backends, models, agents…"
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
                {heldCount > 0 && (
                  <div className="w-full sm:w-44">
                    <Select
                      aria-label="Filter backends"
                      options={[
                        { value: "all", label: `All (${singleBackends.length})` },
                        { value: "limited", label: `Limited (${heldCount})` },
                      ]}
                      value={activeFilter}
                      onValueChange={(next) => setStatusFilter(next as BackendStatusFilter)}
                    />
                  </div>
                )}
                <p
                  role="status"
                  data-slot="llm-backends-count"
                  className="text-muted-foreground text-xs sm:ml-auto"
                >
                  {isFiltered
                    ? `${shown.length} of ${singleBackends.length}`
                    : singleBackends.length}{" "}
                  {singleBackends.length === 1 ? "backend" : "backends"}
                  {heldCount > 0 ? ` · ${heldCount} limited` : ""}
                </p>
              </div>
              {query.isError && (
                <p role="alert" className="text-muted-foreground mb-3 text-xs">
                  Couldn’t refresh just now; showing the last list that loaded.
                </p>
              )}
              {shown.length > 0 ? (
                <Card className="gap-0 p-0 shadow-none">
                  <ul aria-label="LLM backends" className="divide-y">
                    {shown.map((item) => (
                      <LlmBackendRow key={item.id} backend={item} actions={actions} />
                    ))}
                  </ul>
                </Card>
              ) : (
                <div className="rounded-xl border border-dashed py-12 text-center">
                  <h4 className="font-medium">No backends match</h4>
                  <Button
                    variant="outline"
                    className="mt-4"
                    onClick={() => {
                      setSearch("");
                      setStatusFilter("all");
                    }}
                  >
                    Reset filters
                  </Button>
                </div>
              )}
            </>
          )}
          <FallbackGroupsSection groups={groups} hasSingleBackends={singleBackends.length > 0} />
          <GlobalSwitchingCard settings={query.data.settings} actions={actions} />
        </>
      )}
    </SettingsSection>
  );
}
