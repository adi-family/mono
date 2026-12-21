import { useEffect, useState } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  LoaderCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Workflow,
  X,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";

import { Badge, Button, Card, CodeEditor, SettingsSection, Switch, cn } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import { useSettingsSource } from "../../lib/settings-source";
import {
  WORKFLOW_TABS,
  disableWorkflow,
  enableWorkflow,
  filterWorkflows,
  formatWorkflowTimestamp,
  isTerminalRunStatus,
  loadWorkflowRunDetail,
  loadWorkflowRuns,
  loadWorkflowSource,
  loadWorkflows,
  parseRunInputJson,
  parseWorkflowTab,
  rewindWorkflowRun,
  runStatusVariant,
  runWorkflow,
  seedWorkflowInputJson,
  stepOutcomeVariant,
  workflowFileEditorHref,
  workflowHref,
  workflowRunDetailKey,
  workflowRunsKey,
  workflowSourceKey,
  workflowsKey,
  type RunDetailDto,
  type WorkflowDto,
  type WorkflowTab,
  type WorkflowsState,
} from "../../lib/workflows";
import { ConfirmDialog } from "./ConfirmDialog";
import { LoadProblem, StatusBadge } from "./shared";

const description =
  "Durable TypeScript workflows discovered under workflows/*.ts and projects/<id>/workflows/*.ts, run with journaled checkpoints.";

function RunTimeline({
  source,
  runKey,
  poll,
}: {
  source?: string;
  runKey: string;
  poll?: boolean;
}) {
  const cache = useQueryClient();
  const [rewindTarget, setRewindTarget] = useState<{ index: number; stepKey: string } | null>(null);
  const [rewinding, setRewinding] = useState(false);
  const [rewindError, setRewindError] = useState<string | null>(null);

  const detailQuery = useQuery({
    queryKey: workflowRunDetailKey(source, runKey),
    queryFn: loadWorkflowRunDetail(source, runKey),
    refetchInterval: (query) => {
      if (!poll) return false;
      const status = query.state.data?.status;
      if (status && isTerminalRunStatus(status)) return false;
      return 2_000;
    },
    retry: false,
  });

  async function handleConfirmRewind() {
    if (!rewindTarget) return;
    setRewinding(true);
    setRewindError(null);
    try {
      const fresh = await rewindWorkflowRun(source, runKey, rewindTarget.index);
      cache.setQueryData<RunDetailDto>(workflowRunDetailKey(source, runKey), fresh);
      setRewindTarget(null);
    } catch (cause) {
      setRewindError(cause instanceof Error ? cause.message : "Could not rewind run.");
    } finally {
      setRewinding(false);
    }
  }

  if (detailQuery.isPending) {
    return (
      <p role="status" className="text-muted-foreground flex items-center gap-2 py-4 text-xs">
        <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
        Loading run timeline…
      </p>
    );
  }

  if (detailQuery.isError && !detailQuery.data) {
    return (
      <p role="alert" className="text-destructive py-3 text-xs">
        {detailQuery.error instanceof Error
          ? detailQuery.error.message
          : "Could not load run steps."}
      </p>
    );
  }

  const detail = detailQuery.data;
  if (!detail || detail.steps.length === 0) {
    return <p className="text-muted-foreground py-3 text-xs">No steps journaled yet.</p>;
  }

  return (
    <div data-slot="workflow-run-timeline" className="mt-3 space-y-2 border-t pt-3">
      {detail.steps.map((step, index) => {
        const prettyValue =
          step.value !== undefined && step.value !== null
            ? JSON.stringify(step.value, null, 2)
            : null;
        return (
          <div
            key={`${step.step_key}:${index}`}
            data-slot="workflow-step-row"
            className="bg-muted/30 space-y-1.5 rounded-lg border p-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-muted-foreground font-mono tabular-nums">#{index}</span>
                <code className="font-mono font-medium">{step.step_key}</code>
                <Badge variant="outline">{step.kind}</Badge>
                <StatusBadge
                  slot="workflow-step-outcome"
                  status={step.outcome}
                  variant={stepOutcomeVariant(step.outcome)}
                >
                  {step.outcome}
                </StatusBadge>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setRewindError(null);
                  setRewindTarget({ index, stepKey: step.step_key });
                }}
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
                Rewind to here
              </Button>
            </div>
            {step.task_id && (
              <p className="text-muted-foreground">
                Task: <code className="font-mono">{step.task_id}</code>
              </p>
            )}
            {prettyValue && (
              <pre className="bg-background/70 max-h-60 overflow-auto rounded-md border p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap">
                {prettyValue}
              </pre>
            )}
          </div>
        );
      })}

      {rewindTarget && (
        <ConfirmDialog
          title={`Rewind ${runKey}`}
          confirmLabel="Rewind run"
          busy={rewinding}
          error={rewindError}
          onClose={() => {
            setRewindError(null);
            setRewindTarget(null);
          }}
          onConfirm={() => void handleConfirmRewind()}
        >
          <p>
            Rewind <code className="font-mono">{runKey}</code> to keep only the first{" "}
            {rewindTarget.index} step(s) (before{" "}
            <code className="font-mono">{rewindTarget.stepKey}</code>
            )? Everything from here onward will be discarded and redone for real.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}

function SchemaTab({ label, schema }: { label: string; schema: unknown }) {
  if (schema === undefined || schema === null) {
    return (
      <p className="text-muted-foreground rounded-xl border border-dashed px-6 py-12 text-center text-sm">
        This workflow declares no {label.toLowerCase()} shape.
      </p>
    );
  }
  const pretty = JSON.stringify(schema, null, 2);
  return (
    <CodeEditor
      aria-label={`${label} shape`}
      label={`${label} shape`}
      language="json"
      value={pretty}
      readOnly
      rows={16}
    />
  );
}

function CodeTab({ source, workflow }: { source?: string; workflow: WorkflowDto }) {
  const sourceQuery = useQuery({
    queryKey: workflowSourceKey(source, workflow.path),
    queryFn: loadWorkflowSource(source, workflow.path),
    enabled: Boolean(workflow.path),
    retry: false,
  });

  if (!workflow.path) {
    return (
      <p className="text-muted-foreground rounded-xl border border-dashed px-6 py-12 text-center text-sm">
        No source file path was reported for this workflow.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <code className="text-muted-foreground font-mono text-xs">{workflow.path}</code>
        <Button asChild variant="outline" size="sm">
          <Link to={workflowFileEditorHref(workflow.path, source)}>
            Open in editor
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      {sourceQuery.isPending ? (
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-10 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
          Loading source…
        </p>
      ) : sourceQuery.isError ? (
        <p role="alert" className="text-destructive rounded-lg border p-3 text-sm">
          Couldn&apos;t read this file:{" "}
          {sourceQuery.error instanceof Error ? sourceQuery.error.message : "The request failed."}
        </p>
      ) : (
        <CodeEditor
          aria-label={`Source code of ${workflow.id}`}
          label={workflow.path}
          language="ts"
          value={sourceQuery.data?.content ?? ""}
          readOnly
          rows={20}
        />
      )}
    </div>
  );
}

function RunManuallyTab({ source, workflow }: { source?: string; workflow: WorkflowDto }) {
  const cache = useQueryClient();
  const [inputText, setInputText] = useState(() => seedWorkflowInputJson(workflow.input_schema));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [startedRunKey, setStartedRunKey] = useState<string | null>(null);

  useEffect(() => {
    setInputText(seedWorkflowInputJson(workflow.input_schema));
    setStartedRunKey(null);
    setError(null);
  }, [workflow.id]);

  const startedDetailQuery = useQuery({
    queryKey: workflowRunDetailKey(source, startedRunKey ?? ""),
    queryFn: loadWorkflowRunDetail(source, startedRunKey ?? ""),
    enabled: Boolean(startedRunKey),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (status && isTerminalRunStatus(status)) return false;
      return 2_000;
    },
    retry: false,
  });

  async function handleRun() {
    const parsed = parseRunInputJson(inputText);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const started = await runWorkflow(source, {
        id: workflow.id,
        input: parsed.value,
        request_id: null,
      });
      setStartedRunKey(started.run_key);
      await cache.invalidateQueries({ queryKey: workflowRunsKey(source, workflow.id) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start workflow.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <CodeEditor
        aria-label="Workflow run JSON input"
        label="Input JSON"
        language="json"
        value={inputText}
        onValueChange={setInputText}
        rows={14}
      />

      {error && (
        <p role="alert" className="text-destructive rounded-lg border p-3 text-sm">
          {error}
        </p>
      )}

      <div className="flex justify-end">
        <Button
          type="button"
          data-slot="workflow-run-submit"
          disabled={busy}
          disabledReason="Starting workflow run…"
          onClick={() => void handleRun()}
        >
          {busy ? (
            <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
          ) : (
            <Play className="size-3.5" aria-hidden="true" />
          )}
          {busy ? "Running…" : "Run"}
        </Button>
      </div>

      {startedRunKey && (
        <Card data-slot="workflow-started-run" className="gap-0 p-4 shadow-none">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <code className="font-mono text-sm font-medium">{startedRunKey}</code>
              {startedDetailQuery.data && (
                <StatusBadge
                  slot="workflow-started-status"
                  status={startedDetailQuery.data.status}
                  variant={runStatusVariant(startedDetailQuery.data.status)}
                >
                  {startedDetailQuery.data.status}
                </StatusBadge>
              )}
            </div>
            <Link
              to={workflowHref(workflow.id, "runs")}
              className="text-muted-foreground hover:text-foreground text-xs underline-offset-4 hover:underline"
            >
              View all runs
            </Link>
          </div>
          <RunTimeline source={source} runKey={startedRunKey} poll />
        </Card>
      )}
    </div>
  );
}

function RunsTab({ source, workflowId }: { source?: string; workflowId: string }) {
  const [selectedRun, setSelectedRun] = useState<string | null>(null);

  const runsQuery = useQuery({
    queryKey: workflowRunsKey(source, workflowId),
    queryFn: loadWorkflowRuns(source, workflowId),
    retry: false,
  });

  if (runsQuery.isPending) {
    return (
      <p role="status" className="text-muted-foreground flex items-center gap-2 py-10 text-sm">
        <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
        Loading runs…
      </p>
    );
  }

  if (runsQuery.isError && !runsQuery.data) {
    return (
      <LoadProblem
        subject="workflow runs"
        machine={source ? sourceName(source) : "this machine"}
        query={runsQuery}
      />
    );
  }

  const runs = runsQuery.data?.runs ?? [];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-muted-foreground text-xs">
          {runs.length === 0
            ? "No runs yet."
            : `${runs.length} ${runs.length === 1 ? "run" : "runs"}`}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={runsQuery.isFetching}
          disabledReason="Refreshing runs…"
          onClick={() => void runsQuery.refetch()}
        >
          <RefreshCw
            className={`size-3.5 ${runsQuery.isFetching ? "motion-safe:animate-spin" : ""}`}
            aria-hidden="true"
          />
          Refresh
        </Button>
      </div>

      {runs.length === 0 ? (
        <p className="text-muted-foreground rounded-xl border border-dashed px-6 py-12 text-center text-sm">
          No runs yet. Use the Run manually tab to start one.
        </p>
      ) : (
        <Card className="gap-0 p-0 shadow-none">
          <ul aria-label="Workflow runs" className="divide-y">
            {runs.map((run) => {
              const expanded = selectedRun === run.run_key;
              return (
                <li key={run.run_key} data-slot="workflow-run-row" className="p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => setSelectedRun(expanded ? null : run.run_key)}
                        className="focus-visible:ring-ring inline-flex cursor-pointer items-center gap-1.5 rounded-sm font-mono text-sm font-medium outline-none hover:underline focus-visible:ring-2"
                      >
                        {expanded ? (
                          <ChevronDown
                            className="text-muted-foreground size-4 shrink-0"
                            aria-hidden="true"
                          />
                        ) : (
                          <ChevronRight
                            className="text-muted-foreground size-4 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        {run.run_key}
                      </button>
                      <StatusBadge
                        slot="workflow-run-status"
                        status={run.status}
                        variant={runStatusVariant(run.status)}
                      >
                        {run.status}
                      </StatusBadge>
                    </div>
                    <span className="text-muted-foreground text-xs tabular-nums">
                      {formatWorkflowTimestamp(run.created_at)}
                    </span>
                  </div>
                  {expanded && <RunTimeline source={source} runKey={run.run_key} />}
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </div>
  );
}

function WorkflowDetailView({
  source,
  machine,
  query,
  workflowId,
  tab,
  busyId,
  error,
  onToggleEnabled,
}: {
  source?: string;
  machine: string;
  query: UseQueryResult<WorkflowsState>;
  workflowId: string;
  tab: WorkflowTab;
  busyId: string | null;
  error: string | null;
  onToggleEnabled: (id: string, enable: boolean) => Promise<void>;
}) {
  const workflow = query.data?.workflows.find((item) => item.id === workflowId);
  const back = (
    <Link
      to={workflowHref()}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring mb-4 inline-flex items-center gap-2 rounded-sm text-sm outline-none focus-visible:ring-2"
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
      All workflows
    </Link>
  );

  if (query.isPending) {
    return (
      <>
        {back}
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
          Loading workflows…
        </p>
      </>
    );
  }

  if (!query.data) {
    return (
      <>
        {back}
        <LoadProblem subject="workflows" machine={machine} query={query} />
      </>
    );
  }

  if (!workflow) {
    return (
      <>
        {back}
        <div
          role="alert"
          data-slot="workflow-missing"
          className="rounded-xl border border-dashed p-8 text-center"
        >
          <h3 className="font-medium">No workflow named “{workflowId}”</h3>
          <p className="text-muted-foreground mt-2 text-sm">
            It was not discovered on {machine}. It may have been removed or renamed.
          </p>
        </div>
      </>
    );
  }

  return (
    <>
      {back}
      <SettingsSection
        data-slot="settings-workflow-detail"
        data-workflow={workflow.id}
        title={
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <span className="font-mono break-all">{workflow.id}</span>
            {workflow.project ? (
              <Badge variant="outline">{workflow.project}</Badge>
            ) : (
              <Badge variant="secondary">Global</Badge>
            )}
            <StatusBadge
              slot="workflow-status"
              status={workflow.enabled ? "enabled" : "disabled"}
              variant={workflow.enabled ? "success" : "muted"}
            >
              {workflow.enabled ? "Enabled" : "Disabled"}
            </StatusBadge>
          </span>
        }
        description={workflow.triggers.length > 0 ? workflow.triggers.join(" · ") : undefined}
        actions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busyId !== null}
            disabledReason="Wait for the current action to finish."
            onClick={() => void onToggleEnabled(workflow.id, !workflow.enabled)}
          >
            {busyId === workflow.id && (
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            )}
            {workflow.enabled ? "Disable" : "Enable"}
          </Button>
        }
      >
        {workflow.describe_error && (
          <p role="alert" className="text-destructive mb-4 rounded-lg border p-3 text-sm">
            Couldn&apos;t read this file&apos;s <code className="font-mono">on</code> export:{" "}
            {workflow.describe_error}
          </p>
        )}

        {error && (
          <p role="alert" className="text-destructive mb-4 rounded-lg border p-3 text-sm">
            {error}
          </p>
        )}

        <nav aria-label="Workflow views" className="mb-6 flex flex-wrap gap-1 border-b">
          {WORKFLOW_TABS.map((item) => (
            <Link
              key={item.id}
              to={workflowHref(workflow.id, item.id)}
              replace
              aria-current={tab === item.id ? "page" : undefined}
              className={cn(
                "focus-visible:ring-ring -mb-px border-b-2 px-3 py-2 text-sm font-medium outline-none focus-visible:ring-2",
                tab === item.id
                  ? "border-foreground text-foreground"
                  : "text-muted-foreground hover:text-foreground border-transparent",
              )}
            >
              {item.label}
            </Link>
          ))}
        </nav>

        {tab === "input" && <SchemaTab label="Input" schema={workflow.input_schema} />}
        {tab === "output" && <SchemaTab label="Output" schema={workflow.output_schema} />}
        {tab === "code" && <CodeTab source={source} workflow={workflow} />}
        {tab === "run" && <RunManuallyTab source={source} workflow={workflow} />}
        {tab === "runs" && <RunsTab source={source} workflowId={workflow.id} />}
      </SettingsSection>
    </>
  );
}

function WorkflowsSection({ source }: { source?: string }) {
  const [params] = useSearchParams();
  const workflowId = params.get("workflow");
  const tab = parseWorkflowTab(params.get("tab"));
  const machine = source ? sourceName(source) : "this machine";
  const cache = useQueryClient();

  const [search, setSearch] = useState("");
  const [scope, setScope] = useState<"all" | "global" | "project">("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const query = useQuery({
    queryKey: workflowsKey(source),
    queryFn: loadWorkflows(source),
    retry: false,
  });

  async function handleToggleEnabled(id: string, enable: boolean) {
    setBusyId(id);
    setError(null);
    try {
      const fresh = enable ? await enableWorkflow(source, id) : await disableWorkflow(source, id);
      cache.setQueryData(workflowsKey(source), fresh);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update workflow.");
    } finally {
      setBusyId(null);
    }
  }

  if (workflowId !== null) {
    return (
      <WorkflowDetailView
        source={source}
        machine={machine}
        query={query}
        workflowId={workflowId}
        tab={tab}
        busyId={busyId}
        error={error}
        onToggleEnabled={handleToggleEnabled}
      />
    );
  }

  const workflows = query.data?.workflows ?? [];
  const shown = filterWorkflows(workflows, search, scope);

  return (
    <SettingsSection
      data-slot="settings-workflows"
      title="Workflows"
      description={description}
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={query.isFetching}
          disabledReason="Reloading workflows…"
          onClick={() => void query.refetch()}
        >
          <RefreshCw
            className={`size-3.5 ${query.isFetching ? "motion-safe:animate-spin" : ""}`}
            aria-hidden="true"
          />
          Reload
        </Button>
      }
    >
      <div className="space-y-4">
        {error && (
          <p
            role="alert"
            data-slot="workflows-error"
            className="text-destructive rounded-lg border p-3 text-sm"
          >
            {error}
          </p>
        )}

        {query.isPending ? (
          <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
            <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
            Loading workflows…
          </p>
        ) : query.isError && !query.data ? (
          <LoadProblem subject="workflows" machine={machine} query={query} />
        ) : workflows.length === 0 ? (
          <div
            data-slot="workflows-empty"
            className="rounded-xl border border-dashed px-6 py-14 text-center"
          >
            <Workflow className="text-muted-foreground mx-auto mb-4 size-6" aria-hidden="true" />
            <h4 className="font-medium">No workflow files found on {machine}</h4>
            <p className="text-muted-foreground mx-auto mt-2 max-w-md text-sm leading-relaxed">
              Add one under <code className="font-mono">workflows/*.ts</code> or{" "}
              <code className="font-mono">projects/&lt;id&gt;/workflows/*.ts</code>.
            </p>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p
                role="status"
                data-slot="workflows-count"
                className="text-muted-foreground text-xs"
              >
                {search.trim() || scope !== "all"
                  ? `${shown.length} of ${workflows.length}`
                  : workflows.length}{" "}
                {workflows.length === 1 ? "workflow" : "workflows"}
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <div role="group" aria-label="Filter by scope" className="flex gap-1">
                  {(
                    [
                      ["all", "All"],
                      ["global", "Global"],
                      ["project", "Projects"],
                    ] as const
                  ).map(([value, label]) => (
                    <Button
                      key={value}
                      type="button"
                      size="sm"
                      variant={scope === value ? "secondary" : "ghost"}
                      aria-pressed={scope === value}
                      onClick={() => setScope(value)}
                    >
                      {label}
                    </Button>
                  ))}
                </div>

                <div className="focus-within:ring-ring flex w-full items-center gap-2 rounded-lg border px-3 focus-within:ring-2 sm:w-60">
                  <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                  <input
                    aria-label="Search workflows"
                    placeholder="Search workflows…"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    className="placeholder:text-muted-foreground h-8 w-full min-w-0 bg-transparent text-sm outline-none"
                  />
                  {search && (
                    <button
                      type="button"
                      aria-label="Clear search"
                      onClick={() => setSearch("")}
                      className="focus-visible:ring-ring rounded-sm outline-none focus-visible:ring-2"
                    >
                      <X className="text-muted-foreground size-4" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {shown.length === 0 ? (
              <div className="rounded-xl border border-dashed py-12 text-center">
                <h4 className="font-medium">No workflows match your filter</h4>
                <Button
                  type="button"
                  variant="outline"
                  className="mt-4"
                  onClick={() => {
                    setSearch("");
                    setScope("all");
                  }}
                >
                  Reset filters
                </Button>
              </div>
            ) : (
              <Card className="gap-0 p-0 shadow-none">
                <ul aria-label="Workflows" className="divide-y">
                  {shown.map((workflow) => (
                    <li
                      key={workflow.id}
                      data-slot="workflow-row"
                      data-workflow={workflow.id}
                      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4"
                    >
                      <div className="min-w-0 flex-1 basis-72">
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                          <Link
                            to={workflowHref(workflow.id, "input")}
                            className="focus-visible:ring-ring rounded-sm font-mono text-sm font-medium break-all underline-offset-4 outline-none hover:underline focus-visible:ring-2"
                          >
                            {workflow.id}
                          </Link>
                          {workflow.project ? (
                            <Badge variant="outline">{workflow.project}</Badge>
                          ) : (
                            <Badge variant="secondary">Global</Badge>
                          )}
                          <StatusBadge
                            slot="workflow-status"
                            status={workflow.enabled ? "enabled" : "disabled"}
                            variant={workflow.enabled ? "success" : "muted"}
                          >
                            {workflow.enabled ? "Enabled" : "Disabled"}
                          </StatusBadge>
                          {workflow.describe_error && (
                            <Badge variant="destructive" title={workflow.describe_error}>
                              Parse error
                            </Badge>
                          )}
                        </div>
                        {workflow.triggers.length > 0 && (
                          <p className="text-muted-foreground mt-1.5 text-xs">
                            {workflow.triggers.join(" · ")}
                          </p>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        <Button asChild variant="ghost" size="sm">
                          <Link to={workflowHref(workflow.id, "run")}>Run</Link>
                        </Button>
                        <Button asChild variant="ghost" size="sm">
                          <Link to={workflowHref(workflow.id, "runs")}>Runs</Link>
                        </Button>
                        <span className="ml-1 flex items-center">
                          {busyId === workflow.id && (
                            <LoaderCircle
                              className="text-muted-foreground mr-2 size-3.5 motion-safe:animate-spin"
                              aria-hidden="true"
                            />
                          )}
                          <Switch
                            aria-label={`${workflow.id} enabled`}
                            checked={workflow.enabled}
                            disabled={busyId !== null}
                            onCheckedChange={(next) => void handleToggleEnabled(workflow.id, next)}
                          />
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              </Card>
            )}

            <p className="text-muted-foreground text-xs leading-relaxed">
              A workflow file nobody has told this store about yet is disabled by default —{" "}
              <code className="font-mono">Run</code> on its own page still works regardless, which
              is how a draft is tried before it is trusted with its own schedule or event triggers.
            </p>
          </>
        )}
      </div>
    </SettingsSection>
  );
}

export function WorkflowsSettings() {
  const [source] = useSettingsSource();
  return <WorkflowsSection key={source ?? ""} source={source} />;
}
