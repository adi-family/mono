import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import {
  ArrowLeft,
  Copy,
  Layers,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { Badge, Button, Card, Select, SettingsSection } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import {
  EMBEDDING_CONSUMERS,
  buildAssignmentsMap,
  displayName,
  embeddingBackendHref,
  embeddingBackendsKey,
  filterEmbeddingBackends,
  loadEmbeddingBackends,
  newEmbeddingBackendHref,
  sortEmbeddingBackends,
  type ConsumerAssignment,
  type ConsumerIndexStatus,
  type EmbeddingBackend,
  type EmbeddingBackendsState,
  type EmbeddingTestResult,
  type ReembedConsumerResult,
  type SaveEmbeddingBackend,
} from "../../lib/embedding-backends";
import { secretsKey, type SecretsState } from "../../lib/secrets";
import { settingsRequest } from "../../lib/settings-api";
import { useSettingsSource } from "../../lib/settings-source";
import { ConfirmDialog } from "./ConfirmDialog";
import { EmbeddingBackendEditor } from "./EmbeddingBackendEditor";

const description =
  "Vector embedding models shared across code indexing, knowledge bases, and facts.";

function useEmbeddingBackendActions(source?: string) {
  const cache = useQueryClient();
  const key = embeddingBackendsKey(source);
  const pending = useRef(false);
  const carried = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [reembedding, setReembedding] = useState<Record<string, boolean>>({});
  const [reembedResults, setReembedResults] = useState<
    Record<string, { ok: boolean; message: string }>
  >({});
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<EmbeddingTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function write(
    label: string,
    path: string,
    body: unknown,
  ): Promise<EmbeddingBackendsState | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(label);
    setError(null);
    setFailed(null);
    setNotice(null);
    try {
      const state = await settingsRequest<EmbeddingBackendsState>(source, path, body);
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData(key, state);
      return state;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
      setFailed(label);
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return {
    busy,
    reembedding,
    reembedResults,
    testing,
    testResult,
    error,
    notice,
    saveError: failed?.startsWith("save:") ? error : null,
    clearTest: () => setTestResult(null),
    announce: (message: string, carry = false) => {
      carried.current = carry;
      setNotice(message);
    },
    clear: () => {
      setError(null);
      setFailed(null);
      setNotice(null);
    },
    moved: () => {
      setTestResult(null);
      if (carried.current) {
        carried.current = false;
        return;
      }
      setError(null);
      setFailed(null);
      setNotice(null);
    },
    save: async (body: SaveEmbeddingBackend, inlineSecret?: { name: string; value: string }) => {
      if (pending.current) return null;
      pending.current = true;
      setBusy(`save:${body.id}`);
      setError(null);
      setFailed(null);
      setNotice(null);
      try {
        if (inlineSecret) {
          const freshSecrets = await settingsRequest<SecretsState>(source, "/secrets/set", {
            name: inlineSecret.name,
            project: null,
            value: inlineSecret.value,
            description: `API key for embedding backend ${body.label || body.id}`,
          });
          await cache.cancelQueries({ queryKey: secretsKey(source) });
          cache.setQueryData(secretsKey(source), freshSecrets);
        }
        const state = await settingsRequest<EmbeddingBackendsState>(
          source,
          "/embeddings/backends/save",
          body,
        );
        await cache.cancelQueries({ queryKey: key });
        cache.setQueryData(key, state);
        return state;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
        setFailed(`save:${body.id}`);
        return null;
      } finally {
        pending.current = false;
        setBusy(null);
      }
    },
    remove: (id: string) => write(`delete:${id}`, "/embeddings/backends/delete", { id }),
    saveAssignments: (assignments: Record<string, string>) =>
      write("assignments", "/embeddings/settings", { assignments }),
    reembed: async (consumer: string) => {
      setReembedding((current) => ({ ...current, [consumer]: true }));
      setReembedResults((current) => {
        const next = { ...current };
        delete next[consumer];
        return next;
      });
      try {
        const result = await settingsRequest<ReembedConsumerResult>(source, "/embeddings/reembed", {
          consumer,
        });
        setReembedResults((current) => ({
          ...current,
          [consumer]: { ok: result.failed === 0, message: result.message },
        }));
        void cache.invalidateQueries({ queryKey: key });
      } catch (cause) {
        setReembedResults((current) => ({
          ...current,
          [consumer]: {
            ok: false,
            message: cause instanceof Error ? cause.message : "Re-embedding failed.",
          },
        }));
      } finally {
        setReembedding((current) => ({ ...current, [consumer]: false }));
      }
    },
    test: async (draft: SaveEmbeddingBackend) => {
      setTesting(true);
      setTestResult(null);
      setError(null);
      setFailed(null);
      try {
        const result = await settingsRequest<EmbeddingTestResult>(
          source,
          "/embeddings/backends/test",
          { draft },
        );
        setTestResult(result);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The test request failed.");
        setFailed("test");
      } finally {
        setTesting(false);
      }
    },
  };
}
type EmbeddingBackendActions = ReturnType<typeof useEmbeddingBackendActions>;

function StatusBadge({ backend }: { backend: EmbeddingBackend }) {
  if (backend.available) {
    return (
      <Badge data-slot="embedding-backend-status" data-status="available" variant="success">
        Available
      </Badge>
    );
  }
  return (
    <Badge
      data-slot="embedding-backend-status"
      data-status="unavailable"
      variant="destructive"
      title="Rebuild this binary with the `candle` feature to build this runtime."
    >
      Unavailable in this binary
    </Badge>
  );
}

function LoadProblem({
  machine,
  query,
}: {
  machine: string;
  query: UseQueryResult<EmbeddingBackendsState>;
}) {
  return (
    <div role="alert" className="rounded-xl border p-6">
      <p>Couldn’t load the embedding backends on {machine}.</p>
      <p className="text-muted-foreground mt-1 text-sm">
        {query.error instanceof Error ? query.error.message : "The request failed."}
      </p>
      <Button variant="outline" className="mt-4" onClick={() => void query.refetch()}>
        Try again
      </Button>
    </div>
  );
}

function Messages({
  actions,
  quiet = false,
}: {
  actions: EmbeddingBackendActions;
  quiet?: boolean;
}) {
  const error = quiet || actions.saveError ? null : actions.error;
  return (
    <>
      {actions.notice && (
        <p
          role="status"
          data-slot="embedding-backend-notice"
          className="bg-muted mb-4 rounded-lg border p-3 text-sm"
        >
          {actions.notice}
        </p>
      )}
      {error && (
        <p
          role="alert"
          data-slot="embedding-backend-error"
          className="text-destructive mb-4 rounded-lg border p-3 text-sm"
        >
          {error}
        </p>
      )}
    </>
  );
}

function UsedByMeta({ usedBy }: { usedBy: string[] }) {
  if (usedBy.length === 0) return <span>Unused</span>;
  return (
    <span>
      Used by <span className="text-foreground">{usedBy.join(", ")}</span>
    </span>
  );
}

function EmbeddingBackendRow({ backend }: { backend: EmbeddingBackend }) {
  const label = displayName(backend);
  const hasSeparateLabel = !!backend.label?.trim();
  const usedBy = backend.used_by ?? [];
  const fallbacks = backend.fallbacks ?? [];

  return (
    <li
      data-slot="embedding-backend-row"
      data-backend={backend.id}
      className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4"
    >
      <div className="min-w-0 flex-1 basis-72">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <Link
            to={embeddingBackendHref(backend.id)}
            className="focus-visible:ring-ring rounded-sm text-sm font-medium break-all underline-offset-4 outline-none hover:underline focus-visible:ring-2"
          >
            {label}
          </Link>
          {hasSeparateLabel && (
            <Link
              to={embeddingBackendHref(backend.id)}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded-sm font-mono text-xs underline-offset-4 outline-none hover:underline focus-visible:ring-2"
            >
              {backend.id}
            </Link>
          )}
          <StatusBadge backend={backend} />
        </div>

        <p className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <code className="font-mono">{backend.runtime}</code>
          {backend.model && <code className="text-foreground font-mono">{backend.model}</code>}
          {backend.dimensions > 0 && (
            <span className="font-mono tabular-nums">{backend.dimensions}d</span>
          )}
          {backend.base_url && (
            <code className="font-mono" title={backend.base_url}>
              {backend.base_url}
            </code>
          )}
          {fallbacks.length > 0 && (
            <span>
              Fallbacks: <code className="font-mono">{fallbacks.join(" → ")}</code>
            </span>
          )}
          <UsedByMeta usedBy={usedBy} />
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1 max-sm:-ml-2.5 max-sm:w-[calc(100%+0.625rem)]">
        <Button asChild variant="ghost" size="sm">
          <Link to={embeddingBackendHref(backend.id)} aria-label={`Edit ${backend.id}`}>
            Edit
          </Link>
        </Button>
      </div>
    </li>
  );
}

function AssignmentStatusBadge({ assignment }: { assignment?: ConsumerAssignment }) {
  if (!assignment || !assignment.backend) {
    return (
      <Badge data-slot="embedding-assignment-status" data-status="unassigned" variant="muted">
        Unassigned
      </Badge>
    );
  }
  if (assignment.resolvable) {
    return (
      <Badge data-slot="embedding-assignment-status" data-status="resolvable" variant="success">
        Resolves
      </Badge>
    );
  }
  return (
    <Badge
      data-slot="embedding-assignment-status"
      data-status="broken"
      variant="destructive"
      title="This backend is missing or unavailable in this binary."
    >
      Will not resolve
    </Badge>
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

function ConsumerAssignmentsSection({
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

function EmbeddingBackendList({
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
      <Messages actions={actions} />
      {query.isPending ? (
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> Loading
          embedding backends…
        </p>
      ) : query.isError && !query.data ? (
        <LoadProblem machine={machine} query={query} />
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

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="mt-0.5 text-sm wrap-break-word">{children}</dd>
    </div>
  );
}

function EmbeddingBackendDetail({
  source,
  machine,
  query,
  id,
  creating,
  cloneId,
  actions,
}: {
  source?: string;
  machine: string;
  query: UseQueryResult<EmbeddingBackendsState>;
  id: string | null;
  creating: boolean;
  cloneId: string | null;
  actions: EmbeddingBackendActions;
}) {
  const navigate = useNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const backends = query.data?.backends ?? [];
  const backend = !creating && id !== null ? backends.find((item) => item.id === id) : undefined;
  const cloneFrom = creating && cloneId ? backends.find((item) => item.id === cloneId) : undefined;

  const back = (
    <Link
      to={embeddingBackendHref()}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring mb-4 inline-flex items-center gap-2 rounded-sm text-sm outline-none focus-visible:ring-2"
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
      All embedding backends
    </Link>
  );
  const waiting = {
    disabled: actions.busy !== null,
    disabledReason: "Wait for the current action to finish.",
  };

  if (query.isPending) {
    return (
      <>
        {back}
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> Loading
          embedding backends…
        </p>
      </>
    );
  }
  if (!query.data) {
    return (
      <>
        {back}
        <LoadProblem machine={machine} query={query} />
      </>
    );
  }
  if (!creating && id !== null && !backend) {
    return (
      <>
        {back}
        <div
          role="alert"
          data-slot="embedding-backend-missing"
          className="rounded-xl border border-dashed p-8 text-center"
        >
          <h3 className="font-medium">No embedding backend named “{id}”</h3>
          <p className="text-muted-foreground mt-2 text-sm">
            It is not defined on {machine}. It may have been deleted.
          </p>
        </div>
      </>
    );
  }

  const usedBy = backend?.used_by ?? [];

  async function handleSave(
    body: SaveEmbeddingBackend,
    inlineSecret?: { name: string; value: string },
  ) {
    const saved = await actions.save(body, inlineSecret);
    if (!saved) return false;
    const message = backend ? `Saved “${body.id}”.` : `Created “${body.id}”.`;
    actions.announce(message, !backend);
    if (!backend) {
      navigate(embeddingBackendHref(body.id), { replace: true });
    }
    return true;
  }

  return (
    <>
      {back}
      <SettingsSection
        data-slot="settings-embedding-backend"
        data-backend={backend?.id}
        title={
          backend ? (
            <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="break-all">{displayName(backend)}</span>
              {backend.label?.trim() && (
                <code className="text-muted-foreground font-mono text-sm font-normal">
                  {backend.id}
                </code>
              )}
              <StatusBadge backend={backend} />
            </span>
          ) : cloneFrom ? (
            `Duplicate ${cloneFrom.id}`
          ) : (
            "New embedding backend"
          )
        }
        description={
          backend
            ? undefined
            : "Pick a runtime, configure its model and vector dimensions, and test it live."
        }
        actions={
          backend && (
            <>
              <Button asChild variant="outline" data-slot="embedding-backend-duplicate">
                <Link to={newEmbeddingBackendHref({ clone: backend.id })}>
                  <Copy className="size-3.5" aria-hidden="true" />
                  Duplicate
                </Link>
              </Button>
              <Button
                type="button"
                variant="ghost"
                data-slot="embedding-backend-delete"
                aria-label={`Delete ${backend.id}`}
                {...waiting}
                onClick={() => {
                  actions.clear();
                  setConfirmDelete(true);
                }}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                Delete…
              </Button>
            </>
          )
        }
      >
        <Messages actions={actions} quiet={confirmDelete} />

        {backend && (
          <dl
            data-slot="embedding-backend-facts"
            className="mb-8 grid gap-x-6 gap-y-4 rounded-lg border p-4 sm:grid-cols-3"
          >
            <Fact label="Runtime">
              <code className="font-mono text-xs">{backend.runtime}</code>
            </Fact>
            <Fact label="Model & width">
              <code className="font-mono text-xs break-all">
                {backend.model || "—"}
                {backend.dimensions > 0 ? ` (${backend.dimensions}d)` : ""}
              </code>
            </Fact>
            <Fact label="Assigned consumers">
              {usedBy.length > 0 ? (
                <span className="flex flex-wrap gap-1 pt-0.5">
                  {usedBy.map((consumer) => (
                    <Badge key={consumer} variant="secondary">
                      {consumer}
                    </Badge>
                  ))}
                </span>
              ) : (
                <span className="text-muted-foreground">None</span>
              )}
            </Fact>
          </dl>
        )}

        <EmbeddingBackendEditor
          key={backend ? `edit:${backend.id}` : cloneFrom ? `clone:${cloneFrom.id}` : "new"}
          source={source}
          backends={backends}
          backend={backend}
          cloneFrom={cloneFrom}
          busy={actions.busy?.startsWith("save:") ?? false}
          testing={actions.testing}
          error={confirmDelete ? null : actions.saveError}
          testResult={actions.testResult}
          onSave={handleSave}
          onTest={actions.test}
          onClearTest={actions.clearTest}
        />
      </SettingsSection>

      {confirmDelete && backend && (
        <ConfirmDialog
          title={`Delete ${backend.id}`}
          confirmLabel="Delete backend"
          busy={actions.busy !== null}
          error={actions.error}
          onClose={() => {
            actions.clear();
            setConfirmDelete(false);
          }}
          onConfirm={async () => {
            if (!(await actions.remove(backend.id))) return;
            actions.announce(`Deleted “${backend.id}”.`, true);
            navigate(embeddingBackendHref(), { replace: true });
          }}
        >
          <p>
            Delete the embedding backend <code className="font-mono">{backend.id}</code> from{" "}
            {machine}? This cannot be undone.
          </p>
          {usedBy.length > 0 && (
            <p className="text-foreground mt-3">
              Still assigned to <strong>{usedBy.join(", ")}</strong>. The server refuses deleting it
              until those consumers point at another backend or are unassigned.
            </p>
          )}
        </ConfirmDialog>
      )}
    </>
  );
}

function EmbeddingBackendsSection({ source }: { source?: string }) {
  const [params] = useSearchParams();
  const id = params.get("backend");
  const creating = id === null && params.get("new") === "1";
  const cloneId = params.get("clone");
  const machine = source ? sourceName(source) : "this machine";

  const query = useQuery({
    queryKey: embeddingBackendsKey(source),
    queryFn: loadEmbeddingBackends(source),
    refetchInterval: (q) =>
      q.state.data?.assignments?.some((item) => item.index_status?.reembedding) ? 3_000 : false,
    retry: false,
  });
  const actions = useEmbeddingBackendActions(source);
  const place = `${id ?? ""}|${creating}|${cloneId ?? ""}`;
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    actions.moved();
  }, [place]);

  if (id !== null || creating) {
    return (
      <EmbeddingBackendDetail
        source={source}
        machine={machine}
        query={query}
        id={id}
        creating={creating}
        cloneId={cloneId}
        actions={actions}
      />
    );
  }
  return <EmbeddingBackendList machine={machine} query={query} actions={actions} />;
}

export function EmbeddingBackendsSettings() {
  const [source] = useSettingsSource();
  // Switching machines starts fresh so edits from one machine never leak to another.
  return <EmbeddingBackendsSection key={source ?? ""} source={source} />;
}
