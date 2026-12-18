import { LoaderCircle, RefreshCw } from "lucide-react";

import { Badge, Button, Card, Select } from "@design-system/ui";

import {
  EMBEDDING_CONSUMERS,
  buildAssignmentsMap,
  displayName,
  type ConsumerAssignment,
  type ConsumerIndexStatus,
  type EmbeddingBackend,
} from "../../../lib/embedding-backends";
import { StatusBadge } from "../shared";
import type { EmbeddingBackendActions } from "./useEmbeddingBackendActions";

function AssignmentStatusBadge({ assignment }: { assignment?: ConsumerAssignment }) {
  if (!assignment || !assignment.backend) {
    return (
      <StatusBadge slot="embedding-assignment-status" status="unassigned" variant="muted">
        Unassigned
      </StatusBadge>
    );
  }
  if (assignment.resolvable) {
    return (
      <StatusBadge slot="embedding-assignment-status" status="resolvable" variant="success">
        Resolves
      </StatusBadge>
    );
  }
  return (
    <StatusBadge
      slot="embedding-assignment-status"
      status="broken"
      variant="destructive"
      title="This backend is missing or unavailable in this binary."
    >
      Will not resolve
    </StatusBadge>
  );
}

function formatIndexedAt(raw: string): string {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    if (Number.isFinite(secs) && secs > 0) {
      return new Date(secs * 1000).toLocaleString();
    }
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toLocaleString();
  }
  return trimmed;
}

function ConsumerIndexSummary({
  consumer,
  status,
  localRunning,
}: {
  consumer: string;
  status?: ConsumerIndexStatus | null;
  localRunning: boolean;
}) {
  const running = localRunning || Boolean(status?.reembedding);
  const noun =
    consumer === "indexer"
      ? { one: "project", many: "projects" }
      : consumer === "knowledge"
        ? { one: "note", many: "notes" }
        : { one: "fact", many: "facts" };

  if (running) {
    return (
      <p
        data-slot="embedding-index-status"
        data-consumer={consumer}
        className="text-muted-foreground flex items-center gap-1.5 text-xs"
      >
        <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
        <span>
          {consumer === "indexer" ? "Re-indexing in progress…" : "Re-embedding in progress…"}
        </span>
      </p>
    );
  }

  if (!status) return null;

  const models = status.indexed_models;
  const totalLabel = `${status.total} ${status.total === 1 ? noun.one : noun.many}`;

  return (
    <p
      data-slot="embedding-index-status"
      data-consumer={consumer}
      className="text-muted-foreground flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs"
    >
      <span>
        Last indexed as:{" "}
        {models.length > 0 ? (
          <code className="text-foreground font-mono">{models.join(", ")}</code>
        ) : (
          <span>Not indexed yet</span>
        )}
      </span>
      {status.total > 0 &&
        (status.stale > 0 ? (
          <Badge variant="warning" data-slot="embedding-stale-badge">
            {status.stale} of {totalLabel} need {consumer === "indexer" ? "re-index" : "re-embed"}
          </Badge>
        ) : (
          <span>Up to date ({totalLabel})</span>
        ))}
      {status.total === 0 && <span>No {noun.many} yet</span>}
      {status.last_indexed && (
        <span className="tabular-nums" title={status.last_indexed}>
          · {formatIndexedAt(status.last_indexed)}
        </span>
      )}
    </p>
  );
}

export function ConsumerAssignmentsSection({
  backends,
  assignments,
  actions,
}: {
  backends: EmbeddingBackend[];
  assignments: ConsumerAssignment[];
  actions: EmbeddingBackendActions;
}) {
  const saving = actions.busy === "assignments";
  const baseOptions = backends.map((item) => ({
    value: item.id,
    label: `${displayName(item)}${item.model ? ` · ${item.model}` : ""}${item.dimensions ? ` (${item.dimensions}d)` : ""}`,
  }));

  return (
    <section data-slot="embedding-assignments-section" className="mt-8 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold">Consumer assignments</h4>
          <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
            Which backend each ADI subsystem resolves to. Two backends with different models never
            mix.
          </p>
        </div>
        {saving && (
          <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
            <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            Saving…
          </span>
        )}
      </div>

      <Card className="gap-0 divide-y p-0 shadow-none">
        {EMBEDDING_CONSUMERS.map((consumer) => {
          const row = assignments.find((item) => item.consumer === consumer.id);
          const current = row?.backend ?? "";
          const hasCurrentOption = !current || baseOptions.some((opt) => opt.value === current);
          const options = [
            { value: "", label: "— Unassigned —" },
            ...baseOptions,
            ...(!hasCurrentOption ? [{ value: current, label: `${current} (missing)` }] : []),
          ];

          const localReembedding = !!actions.reembedding[consumer.id];
          const isReembedding = localReembedding || Boolean(row?.index_status?.reembedding);
          const reembedResult = actions.reembedResults[consumer.id];
          const canReembed = Boolean(row?.backend && row?.resolvable);
          const reembedLabel = consumer.id === "indexer" ? "Re-index" : "Re-embed";

          return (
            <div
              key={consumer.id}
              data-slot="embedding-assignment-row"
              data-consumer={consumer.id}
              className="space-y-2.5 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <label
                      htmlFor={`embedding-consumer-${consumer.id}`}
                      className="text-sm font-medium"
                    >
                      {consumer.label}
                    </label>
                    <code className="text-muted-foreground font-mono text-xs">{consumer.id}</code>
                    <AssignmentStatusBadge assignment={row} />
                  </div>
                  <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                    {consumer.description}
                  </p>
                </div>

                <div className="flex w-full shrink-0 flex-wrap items-center gap-2 sm:w-auto">
                  <div className="min-w-0 flex-1 sm:w-64 sm:flex-none">
                    <Select
                      id={`embedding-consumer-${consumer.id}`}
                      name={`consumer_${consumer.id}`}
                      aria-label={`${consumer.label} embedding backend`}
                      disabled={actions.busy !== null || isReembedding}
                      options={options}
                      value={current}
                      onValueChange={(next) => {
                        const map = buildAssignmentsMap(assignments, consumer.id, next);
                        void actions.saveAssignments(map);
                      }}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-slot="embedding-consumer-reembed"
                    data-consumer={consumer.id}
                    disabled={actions.busy !== null || isReembedding || !canReembed}
                    disabledReason={
                      isReembedding
                        ? "Re-embedding in progress…"
                        : !canReembed
                          ? "Assign an available backend first."
                          : "Wait for the current action to finish."
                    }
                    onClick={() => void actions.reembed(consumer.id)}
                  >
                    <RefreshCw
                      className={`size-3.5 ${isReembedding ? "motion-safe:animate-spin" : ""}`}
                      aria-hidden="true"
                    />
                    {isReembedding ? "Working…" : reembedLabel}
                  </Button>
                </div>
              </div>

              <ConsumerIndexSummary
                consumer={consumer.id}
                status={row?.index_status}
                localRunning={localReembedding}
              />

              {reembedResult && (
                <p
                  role={reembedResult.ok ? "status" : "alert"}
                  data-slot="embedding-reembed-result"
                  data-consumer={consumer.id}
                  className={
                    reembedResult.ok
                      ? "text-muted-foreground text-xs leading-relaxed"
                      : "text-destructive text-xs leading-relaxed"
                  }
                >
                  {reembedResult.message}
                </p>
              )}
            </div>
          );
        })}
      </Card>
    </section>
  );
}
