import type { AgentPeek, AgentTurn } from "./app-chat/types";
import type { AgentsState } from "./agents";
import { settingsRequest } from "./settings-api";

/*
 * Power-user agent tool APIs:
 * - Simulator (`/api/agents/simulate*`)
 * - Conversation goals (`/api/agents/goals`, `/api/agents/goal/set`, `/api/agents/goal/close`)
 * - Run review (`/api/agents/run/review`)
 * - Run context token breakdown (`/api/agents/run/tokens`)
 * - Recent / compiled prompts (`/api/agents/prompts`)
 * - Interactive PTY agent controls (`/api/agents/peek`, `/api/agents/send-keys`, `/api/agents/stop`)
 *
 * Every type mirrors `crates/adi-webapp-api/src/types.rs` and `crates/adi-webapp/src/fetch.rs`.
 */

// ---- Simulator -----------------------------------------------------------------------------

export type AgentToken = {
  id: number;
  text: string;
  special?: boolean;
};

export type AgentSimSection = {
  label: string;
  from: number;
  to: number;
};

export type AgentSimFieldKind = "line" | "text" | "number" | "list" | "flag";

export type AgentSimField = {
  name: string;
  kind: AgentSimFieldKind;
  required: boolean;
  hint?: string;
};

export type AgentSimTool = {
  name: string;
  description: string;
  fields: AgentSimField[];
};

export type AgentSimState = {
  name: string;
  run_id: string;
  prompt: string;
  tokens: AgentToken[];
  sections: AgentSimSection[];
  encoding: string;
  tools: AgentSimTool[];
  turns: AgentTurn[];
  stop_reason?: string;
  running: boolean;
};

export type AgentSimBlock =
  { kind: "text"; text: string } | { kind: "call"; name: string; input: Record<string, unknown> };

export type AgentSimResult = {
  name: string;
  output: string;
  ok: boolean;
};

export type AgentSimTurn = {
  results: AgentSimResult[];
  state: AgentSimState;
};

/** Open a fresh simulated run of `name` on `message` with a person in the model's seat. */
export function simulateAgent(
  name: string,
  message: string,
  source?: string,
  signal?: AbortSignal,
): Promise<AgentSimState> {
  return settingsRequest<AgentSimState>(source, "/agents/simulate", { name, message }, signal);
}

/** Re-read the simulated run as the model sees it (prompt, tokens, sections, tools, turns). */
export function simulatePrompt(
  name: string,
  runId: string,
  source?: string,
  signal?: AbortSignal,
): Promise<AgentSimState> {
  return settingsRequest<AgentSimState>(
    source,
    "/agents/simulate/prompt",
    { name, run_id: runId },
    signal,
  );
}

/** Execute staged assistant blocks in a simulated run and receive tool results + next state. */
export function simulateTurn(
  name: string,
  runId: string,
  blocks: AgentSimBlock[],
  source?: string,
  signal?: AbortSignal,
): Promise<AgentSimTurn> {
  return settingsRequest<AgentSimTurn>(
    source,
    "/agents/simulate/turn",
    { name, run_id: runId, blocks },
    signal,
  );
}

/** Send a simulated user reply into a yielded simulated run. */
export function simulateReply(
  name: string,
  runId: string,
  message: string,
  source?: string,
  signal?: AbortSignal,
): Promise<AgentSimState> {
  return settingsRequest<AgentSimState>(
    source,
    "/agents/simulate/reply",
    {
      name,
      run_id: runId,
      message,
      attachments: [],
      mode: "regular",
    },
    signal,
  );
}

/**
 * Assemble a tool call's JSON input from form field values, mirroring `call_input` in
 * `crates/adi-webapp/src/pages/agents/simulate.rs`:
 * - Optional blank fields are omitted (models omit unset optional parameters).
 * - Required blank fields are sent as-is so the user can observe the tool's refusal.
 * - Non-numeric text in a number field is preserved as a string for the same reason.
 */
export function buildToolCallInput(
  tool: AgentSimTool,
  values: Record<string, string | boolean | undefined>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of tool.fields) {
    const raw = values[field.name];
    switch (field.kind) {
      case "flag": {
        if (raw === true) {
          out[field.name] = true;
        }
        break;
      }
      case "number": {
        const text = typeof raw === "string" ? raw.trim() : "";
        if (!text) break;
        if (/^-?\d+$/.test(text)) {
          const parsed = Number.parseInt(text, 10);
          out[field.name] = Number.isSafeInteger(parsed) ? parsed : text;
        } else {
          const parsed = Number(text);
          out[field.name] = Number.isFinite(parsed) ? parsed : text;
        }
        break;
      }
      case "list": {
        const text = typeof raw === "string" ? raw : "";
        const items = text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        if (items.length === 0 && !field.required) break;
        out[field.name] = items;
        break;
      }
      case "line":
      case "text": {
        const text = typeof raw === "string" ? raw : "";
        if (!text.trim() && !field.required) break;
        out[field.name] = text;
        break;
      }
    }
  }
  return out;
}

/** Predict the stop reason that ending a simulated turn with `blocks` will produce. */
export function deriveSimStopReason(blocks: AgentSimBlock[]): "tool_use" | "end_turn" | null {
  if (blocks.length === 0) return null;
  return blocks.some((b) => b.kind === "call") ? "tool_use" : "end_turn";
}

// ---- Goals ---------------------------------------------------------------------------------

export type AgentGoal = {
  id: string;
  agent: string;
  run_id: string;
  text: string;
  /** `"open"`, `"met"`, or `"given_up"`. */
  state: string;
  /** `"human"` or `"agent"`. */
  set_by?: string;
  created_at?: number;
  nudges?: number;
  closed_at?: number | null;
  note?: string;
};

export type AgentGoals = {
  goals: AgentGoal[];
};

export type GoalCloseOutcome = "met" | "given_up";

export const agentGoalsKey = (source: string | undefined, name: string, runId: string) =>
  ["agent-goals", source ?? "", name, runId] as const;

/** Load goals (open and closed) for a conversation, or all open goals when name & runId are empty. */
export function loadAgentGoals(
  name: string,
  runId: string,
  source?: string,
  signal?: AbortSignal,
): Promise<AgentGoals> {
  return settingsRequest<AgentGoals>(source, "/agents/goals", { name, run_id: runId }, signal);
}

/** Create a new goal on a conversation, or reword an existing open goal when `goal` is provided. */
export function setAgentGoal(
  name: string,
  runId: string,
  text: string,
  options?: { goal?: string; source?: string; signal?: AbortSignal },
): Promise<AgentGoals> {
  return settingsRequest<AgentGoals>(
    options?.source,
    "/agents/goal/set",
    {
      name,
      run_id: runId,
      text,
      ...(options?.goal ? { goal: options.goal } : {}),
    },
    options?.signal,
  );
}

/** Close a goal as `"met"` or `"given_up"` with an optional note (evidence or reason). */
export function closeAgentGoal(
  goal: string,
  as: GoalCloseOutcome | string,
  options?: { note?: string; source?: string; signal?: AbortSignal },
): Promise<AgentGoals> {
  return settingsRequest<AgentGoals>(
    options?.source,
    "/agents/goal/close",
    {
      goal,
      as_: as,
      note: options?.note ?? "",
    },
    options?.signal,
  );
}

// ---- Run Review ----------------------------------------------------------------------------

export type AgentReviewStarted = {
  reviewer: string;
  run_id: string;
  dossier: string;
  reviewed: {
    name: string;
    run_id: string;
  };
};

/** Hand a conversation dossier to a reviewing agent (defaults to root `adi-agent`). */
export function reviewAgentRun(
  name: string,
  runId: string,
  options?: { reviewer?: string; focus?: string; source?: string; signal?: AbortSignal },
): Promise<AgentReviewStarted> {
  const reviewer = options?.reviewer?.trim() ?? "";
  const focus = options?.focus?.trim() ?? "";
  return settingsRequest<AgentReviewStarted>(
    options?.source,
    "/agents/run/review",
    {
      name,
      run_id: runId,
      ...(reviewer ? { reviewer } : {}),
      ...(focus ? { focus } : {}),
    },
    options?.signal,
  );
}

// ---- Run Token Breakdown -------------------------------------------------------------------

export type AgentTokenSource = "user" | "agent" | "thinking" | "tool_input" | "tool_output";

export type AgentRepeatShape = "path" | "url" | "literal" | "block" | "phrase";

export type AgentTokenSite = {
  turn: number;
  step?: number | null;
  source: AgentTokenSource;
  tool?: string;
};

export type AgentTokenSplit = {
  source: AgentTokenSource;
  tokens: number;
};

export type AgentRepeat = {
  preview: string;
  tokens: number;
  count: number;
  wasted: number;
  shape: AgentRepeatShape;
  hint?: string;
  sites: AgentTokenSite[];
};

export type AgentNearDup = {
  preview: string;
  count: number;
  tokens: number;
  wasted: number;
  sites: AgentTokenSite[];
};

export type AgentTokens = {
  name: string;
  run_id: string;
  encoding: string;
  total: number;
  by_source: AgentTokenSplit[];
  truncated?: boolean;
  repeats: AgentRepeat[];
  wasted: number;
  near_duplicates: AgentNearDup[];
};

export const runTokensKey = (source: string | undefined, name: string, runId: string) =>
  ["agent-run-tokens", source ?? "", name, runId] as const;

/** Itemize one conversation's context tokens by source, exact repeats, and near duplicates. */
export function loadRunTokens(
  name: string,
  runId: string,
  source?: string,
  signal?: AbortSignal,
): Promise<AgentTokens> {
  return settingsRequest<AgentTokens>(
    source,
    "/agents/run/tokens",
    { name, run_id: runId },
    signal,
  );
}

export function tokenSourceLabel(source: AgentTokenSource): string {
  switch (source) {
    case "user":
      return "User";
    case "agent":
      return "Agent";
    case "thinking":
      return "Thinking";
    case "tool_input":
      return "Tool input";
    case "tool_output":
      return "Tool output";
  }
}

export function repeatShapeLabel(shape: AgentRepeatShape): string {
  switch (shape) {
    case "path":
      return "path";
    case "url":
      return "url";
    case "literal":
      return "literal";
    case "block":
      return "block";
    case "phrase":
      return "text";
  }
}

export function tokenSharePercent(part: number, total: number): number {
  if (!total || total <= 0) return 0;
  return Math.round((part * 100) / total);
}

// ---- Prompts -------------------------------------------------------------------------------

export type AgentPrompt = {
  text: string;
  /** Unix milliseconds it was last sent. */
  at: number;
  times?: number;
};

export type AgentPrompts = {
  prompts: AgentPrompt[];
};

export const agentPromptsKey = (source: string | undefined, name: string) =>
  ["agent-prompts", source ?? "", name] as const;

/** Fetch recent distinct prompts sent to an agent (`POST /api/agents/prompts`). */
export function loadAgentPrompts(
  name: string,
  options?: { limit?: number; source?: string; signal?: AbortSignal },
): Promise<AgentPrompts> {
  return settingsRequest<AgentPrompts>(
    options?.source,
    "/agents/prompts",
    {
      name,
      limit: options?.limit ?? 0,
    },
    options?.signal,
  );
}

// ---- Interactive PTY Agent -----------------------------------------------------------------

export type PtyAgentPeek = AgentPeek & {
  attach?: string;
};

export const PTY_SPECIAL_KEYS = [
  { label: "Enter", key: "Enter", short: "⏎" },
  { label: "Escape", key: "Escape", short: "Esc" },
  { label: "Ctrl+C", key: "C-c", short: "^C" },
  { label: "Tab", key: "Tab", short: "Tab" },
  { label: "Up", key: "Up", short: "↑" },
  { label: "Down", key: "Down", short: "↓" },
  { label: "Left", key: "Left", short: "←" },
  { label: "Right", key: "Right", short: "→" },
] as const;

/** Read-only snapshot of a running PTY agent's terminal screen. */
export function peekPtyAgent(
  name: string,
  source?: string,
  signal?: AbortSignal,
): Promise<PtyAgentPeek> {
  return settingsRequest<PtyAgentPeek>(source, "/agents/peek", { name }, signal);
}

/** Type literal `text` and/or press a special `key` (`Enter`, `Escape`, `C-c`, `Tab`, arrows) into a PTY agent. */
export function sendPtyAgentKeys(
  name: string,
  text: string,
  key: string,
  source?: string,
  signal?: AbortSignal,
): Promise<PtyAgentPeek> {
  return settingsRequest<PtyAgentPeek>(source, "/agents/send-keys", { name, text, key }, signal);
}

/** Stop an agent's live PTY session (or all live runs), returning fresh `AgentsState`. */
export function stopPtyAgent(
  name: string,
  source?: string,
  signal?: AbortSignal,
): Promise<AgentsState> {
  return settingsRequest<AgentsState>(source, "/agents/stop", { name }, signal);
}
