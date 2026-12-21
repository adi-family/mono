import { settingsRequest } from "./settings-api";

export { settingsRequest } from "./settings-api";

/*
 * Workflows: discovered TypeScript workflow files (`workflows/*.ts` and `projects/<id>/workflows/*.ts`),
 * their schemas, manual runs, checkpoint timelines, and rewind controls (`/api/workflows*`).
 */

export type WorkflowTab = "input" | "output" | "code" | "run" | "runs";

export const WORKFLOW_TABS: readonly { readonly id: WorkflowTab; readonly label: string }[] = [
  { id: "input", label: "Input shape" },
  { id: "output", label: "Output shape" },
  { id: "code", label: "Code" },
  { id: "run", label: "Run manually" },
  { id: "runs", label: "Runs" },
] as const;

export function parseWorkflowTab(raw: string | null): WorkflowTab {
  switch (raw) {
    case "output":
    case "code":
    case "run":
    case "runs":
      return raw;
    case "input":
    default:
      return "input";
  }
}

export type WorkflowDto = {
  id: string;
  project?: string | null;
  path: string;
  enabled: boolean;
  triggers: string[];
  input_schema?: unknown;
  output_schema?: unknown;
  describe_error?: string | null;
};

export type WorkflowsState = {
  workflows: WorkflowDto[];
};

export type RunWorkflowBody = {
  id: string;
  input?: unknown;
  request_id?: string | null;
};

export type WorkflowStarted = {
  run_key: string;
  workflow: string;
};

export type RunsQuery = {
  workflow?: string | null;
  limit?: number | null;
};

export type RunDto = {
  run_key: string;
  workflow: string;
  status: string;
  created_at: number;
  finished_at?: number | null;
};

export type RunsState = {
  runs: RunDto[];
};

export type StepDto = {
  step_key: string;
  kind: string;
  outcome: string;
  value?: unknown;
  task_id?: string | null;
  ref_key?: string | null;
};

export type RunDetailDto = {
  run_key: string;
  workflow: string;
  status: string;
  input: unknown;
  cause: unknown;
  created_at: number;
  finished_at?: number | null;
  steps: StepDto[];
};

export type WorkflowSourceFile = {
  path: string;
  content: string;
  size: number;
  modified?: number | null;
};

export const workflowsKey = (source?: string) => ["settings-workflows", source ?? ""] as const;
export const workflowSourceKey = (source: string | undefined, path: string) =>
  ["settings-workflow-source", source ?? "", path] as const;
export const workflowRunsKey = (source: string | undefined, workflowId: string) =>
  ["settings-workflow-runs", source ?? "", workflowId] as const;
export const workflowRunDetailKey = (source: string | undefined, runKey: string) =>
  ["settings-workflow-run-detail", source ?? "", runKey] as const;

export const loadWorkflows =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<WorkflowsState>(source, "/workflows", undefined, signal);

export const loadWorkflowSource =
  (source: string | undefined, path: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<WorkflowSourceFile>(source, "/fs/read", { path }, signal);

export const loadWorkflowRuns =
  (source: string | undefined, workflowId: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<RunsState>(
      source,
      "/workflows/runs",
      { workflow: workflowId, limit: null } satisfies RunsQuery,
      signal,
    );

export const loadWorkflowRunDetail =
  (source: string | undefined, runKey: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<RunDetailDto>(source, "/workflows/run/detail", { run_key: runKey }, signal);

export const enableWorkflow = (source: string | undefined, id: string) =>
  settingsRequest<WorkflowsState>(source, "/workflows/enable", { id });

export const disableWorkflow = (source: string | undefined, id: string) =>
  settingsRequest<WorkflowsState>(source, "/workflows/disable", { id });

export const runWorkflow = (source: string | undefined, body: RunWorkflowBody) =>
  settingsRequest<WorkflowStarted>(source, "/workflows/run", body);

export const rewindWorkflowRun = (source: string | undefined, runKey: string, to: number) =>
  settingsRequest<RunDetailDto>(source, "/workflows/run/rewind", { run_key: runKey, to });

export function workflowHref(id?: string, tab?: WorkflowTab): string {
  if (!id) return "/settings/workflows";
  const params = new URLSearchParams({ workflow: id });
  if (tab && tab !== "input") params.set("tab", tab);
  return `/settings/workflows?${params.toString()}`;
}

export function workflowFileEditorHref(path: string, source?: string): string {
  const params = new URLSearchParams({ path });
  if (source?.trim()) params.set("node", source.trim());
  return `/files?${params.toString()}`;
}

export function filterWorkflows(
  workflows: readonly WorkflowDto[],
  query: string,
  scope: "all" | "global" | "project" = "all",
): WorkflowDto[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return workflows.filter((workflow) => {
    if (scope === "global" && workflow.project) return false;
    if (scope === "project" && !workflow.project) return false;
    if (words.length === 0) return true;
    const text = [
      workflow.id,
      workflow.project ?? "global",
      workflow.path,
      ...workflow.triggers,
      workflow.describe_error ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function isTerminalRunStatus(status: string): boolean {
  return status === "done" || status === "failed" || status === "stuck";
}

export function runStatusVariant(status: string): "success" | "destructive" | "warning" {
  if (status === "failed" || status === "stuck") return "destructive";
  if (status === "done") return "success";
  return "warning";
}

export function stepOutcomeVariant(outcome: string): "success" | "destructive" | "warning" {
  if (outcome === "ok") return "success";
  if (outcome === "gave_up" || outcome === "timed_out") return "destructive";
  return "warning";
}

/** Build a placeholder JSON value from a JSON Schema node, recursing into object properties. */
export function skeletonFromSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return {};
  const node = schema as Record<string, unknown>;
  if ("default" in node && node.default !== undefined) return node.default;
  if (Array.isArray(node.examples) && node.examples.length > 0) return node.examples[0];
  switch (node.type) {
    case "string":
      return "";
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    case "array":
      return [];
    case "null":
      return null;
    default: {
      const result: Record<string, unknown> = {};
      if (
        node.properties &&
        typeof node.properties === "object" &&
        !Array.isArray(node.properties)
      ) {
        for (const [key, value] of Object.entries(node.properties as Record<string, unknown>)) {
          result[key] = skeletonFromSchema(value);
        }
      }
      return result;
    }
  }
}

/** Pretty-printed JSON skeleton for the Run manually editor (`{}` when no schema is declared). */
export function seedWorkflowInputJson(schema: unknown): string {
  const skeleton = schema != null ? skeletonFromSchema(schema) : {};
  try {
    return JSON.stringify(skeleton, null, 2);
  } catch {
    return "{}";
  }
}

export function parseRunInputJson(
  raw: string,
): { ok: true; value: unknown | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return { ok: false, error: `The input box isn't valid JSON: ${detail}` };
  }
}

export function formatWorkflowTimestamp(unixSeconds: number): string {
  if (!unixSeconds) return "—";
  return new Date(unixSeconds * 1000).toLocaleString();
}
