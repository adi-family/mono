import { Layers, Plus } from "lucide-react";
import { Link } from "react-router-dom";

import { Button, Card } from "@design-system/ui";

import {
  displayName,
  llmBackendHref,
  newLlmBackendHref,
  type LlmBackend,
} from "../../../lib/llm-backends";
import { UsedByMeta } from "../shared";
import { LlmBackendStatusBadge } from "./LlmBackendRow";

export function FallbackGroupRow({ group }: { group: LlmBackend }) {
  const label = displayName(group);
  const hasSeparateLabel = !!group.label?.trim();
  const members = group.members ?? [];
  const usedBy = group.used_by ?? [];

  return (
    <li
      data-slot="llm-group-row"
      data-group={group.id}
      className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4"
    >
      <div className="min-w-0 flex-1 basis-72">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <Link
            to={llmBackendHref(group.id)}
            className="focus-visible:ring-ring rounded-sm text-sm font-medium break-all underline-offset-4 outline-none hover:underline focus-visible:ring-2"
          >
            {label}
          </Link>
          {hasSeparateLabel && (
            <Link
              to={llmBackendHref(group.id)}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded-sm font-mono text-xs underline-offset-4 outline-none hover:underline focus-visible:ring-2"
            >
              {group.id}
            </Link>
          )}
          <LlmBackendStatusBadge backend={group} />
        </div>

        <p className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="font-mono">
            {members.length
              ? members.map((memberId, index) => (
                  <span key={`${memberId}-${index}`}>
                    {index > 0 ? " → " : ""}
                    <Link
                      to={llmBackendHref(memberId)}
                      className="hover:text-foreground focus-visible:ring-ring rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-2"
                    >
                      {memberId}
                    </Link>
                  </span>
                ))
              : "No members"}
          </span>
          <UsedByMeta usedBy={usedBy} maxVisible={2} />
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button asChild variant="ghost" size="sm">
          <Link to={llmBackendHref(group.id)} aria-label={`Edit ${group.id}`}>
            Edit
          </Link>
        </Button>
      </div>
    </li>
  );
}

export function FallbackGroupsSection({
  groups,
  hasSingleBackends,
}: {
  groups: LlmBackend[];
  hasSingleBackends: boolean;
}) {
  return (
    <section data-slot="llm-groups-section" className="mt-8 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold">Fallback groups</h4>
          <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
            Ordered lists of backends tried best-first, reusable across agents.
          </p>
        </div>
        <Button asChild variant="outline" size="sm" data-slot="llm-group-new">
          <Link to={newLlmBackendHref({ kind: "group" })}>
            <Plus className="size-3.5" aria-hidden="true" />
            New group
          </Link>
        </Button>
      </div>

      {groups.length > 0 ? (
        <Card className="gap-0 p-0 shadow-none">
          <ul aria-label="Fallback groups" className="divide-y">
            {groups.map((group) => (
              <FallbackGroupRow key={group.id} group={group} />
            ))}
          </ul>
        </Card>
      ) : (
        <div
          data-slot="llm-groups-empty"
          className="text-muted-foreground flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-4 text-xs"
        >
          <span className="flex items-center gap-2">
            <Layers className="size-4 shrink-0" aria-hidden="true" />
            {hasSingleBackends
              ? "No fallback groups yet — combine backends into an ordered chain so multiple agents share one failover list."
              : "Add an LLM backend above first, then combine them into a fallback group."}
          </span>
        </div>
      )}
    </section>
  );
}
