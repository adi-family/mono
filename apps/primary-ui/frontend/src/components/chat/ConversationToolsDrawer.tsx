import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ChartGantt,
  Check,
  CheckCircle2,
  Coins,
  Copy,
  ExternalLink,
  FileSearch,
  FileText,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  Square,
  Target,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { handleRovingFocusKeyDown, useFocusTrap } from "../../lib/focus";

import {
  Autocomplete,
  Badge,
  Button,
  Card,
  Input,
  Textarea,
  cn,
  type ChoiceOption,
} from "@design-system/ui";

import {
  PTY_SPECIAL_KEYS,
  agentGoalsKey,
  agentPromptsKey,
  closeAgentGoal,
  loadAgentGoals,
  loadAgentPrompts,
  loadRunTokens,
  peekPtyAgent,
  repeatShapeLabel,
  reviewAgentRun,
  runTokensKey,
  sendPtyAgentKeys,
  setAgentGoal,
  simulatePrompt,
  stopPtyAgent,
  tokenSharePercent,
  tokenSourceLabel,
  type AgentGoal,
  type AgentReviewStarted,
  type AgentSimState,
  type PtyAgentPeek,
} from "../../lib/agent-tools";
import { formatTokenCount } from "../../lib/analytics";
import { getAgents, savedAgents } from "../../lib/app-chat/agents";
import type { Agent, ConversationRef } from "../../lib/app-chat/types";
import { isLaunchable } from "../../lib/app-chat-model";
import { chatQueryKeys } from "../../lib/app-chat-queries";
import { TraceTimelineView } from "../trace/TraceTimelineView";

export type ConversationToolTab =
  "goals" | "review" | "tokens" | "prompt" | "timeline" | "terminal";

export function conversationTraceHref(conversation: ConversationRef): string {
  const params = new URLSearchParams();
  if (conversation.source) params.set("node", conversation.source);
  params.set("agent", conversation.agent);
  return `/chats/${encodeURIComponent(conversation.runId)}/trace?${params.toString()}`;
}

export interface ConversationToolsDrawerProps {
  open: boolean;
  onClose: () => void;
  conversation: ConversationRef;
  agent?: Agent;
  initialTab?: ConversationToolTab;
  onOpenConversation?: (ref: ConversationRef) => void;
}

const SOURCE_BAR_COLORS: Record<string, string> = {
  user: "bg-sky-500",
  agent: "bg-emerald-500",
  thinking: "bg-violet-500",
  tool_input: "bg-amber-500",
  tool_output: "bg-rose-500",
};

function chatHref(runId: string, source?: string): string {
  const base = `/chats/${encodeURIComponent(runId)}`;
  return source ? `${base}?node=${encodeURIComponent(source)}` : base;
}

function formatTimestamp(ms?: number | null): string {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return "";
  }
}

// ---- Tab 1: Goals --------------------------------------------------------------------------

function GoalsTab({ conversation }: { conversation: ConversationRef }) {
  const cache = useQueryClient();
  const key = agentGoalsKey(conversation.source, conversation.agent, conversation.runId);
  const goalsQuery = useQuery({
    queryKey: key,
    queryFn: ({ signal }) =>
      loadAgentGoals(conversation.agent, conversation.runId, conversation.source, signal),
  });

  const [newGoalText, setNewGoalText] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [closingId, setClosingId] = useState<string | null>(null);
  const [closingOutcome, setClosingOutcome] = useState<"met" | "given_up">("met");
  const [closingNote, setClosingNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const goals = goalsQuery.data?.goals ?? [];
  const openGoals = goals.filter((g) => g.state === "open");
  const closedGoals = goals.filter((g) => g.state !== "open");

  const handleAddGoal = async () => {
    const trimmed = newGoalText.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await setAgentGoal(conversation.agent, conversation.runId, trimmed, {
        source: conversation.source,
      });
      cache.setQueryData(key, next);
      setNewGoalText("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to save goal.");
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEdit = async (goalId: string) => {
    const trimmed = editingText.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await setAgentGoal(conversation.agent, conversation.runId, trimmed, {
        goal: goalId,
        source: conversation.source,
      });
      cache.setQueryData(key, next);
      setEditingId(null);
      setEditingText("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to update goal.");
    } finally {
      setBusy(false);
    }
  };

  const handleCloseGoal = async (goal: AgentGoal, as: "met" | "given_up", note = "") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await closeAgentGoal(goal.id, as, {
        note: note.trim(),
        source: conversation.source,
      });
      cache.setQueryData(key, next);
      setClosingId(null);
      setClosingNote("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to close goal.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          void handleAddGoal();
        }}
      >
        <label htmlFor="conv-new-goal" className="text-xs font-medium">
          Add goal for this conversation
        </label>
        <div className="flex gap-2">
          <Input
            id="conv-new-goal"
            size="sm"
            disabled={busy}
            placeholder="What would make this conversation done?"
            value={newGoalText}
            onChange={(e) => setNewGoalText(e.target.value)}
          />
          <Button
            type="submit"
            size="sm"
            disabled={busy || !newGoalText.trim()}
            disabledReason={busy ? "Saving…" : "Enter a goal description first"}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Add
          </Button>
        </div>
      </form>

      {error && (
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/5 text-destructive rounded-lg border px-3 py-2 text-xs"
        >
          {error}
        </div>
      )}

      {goalsQuery.isPending ? (
        <p className="text-muted-foreground flex items-center gap-2 text-xs">
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          Loading goals…
        </p>
      ) : goalsQuery.isError ? (
        <p role="alert" className="text-destructive text-xs">
          {goalsQuery.error instanceof Error ? goalsQuery.error.message : "Failed to load goals."}
        </p>
      ) : goals.length === 0 ? (
        <div className="rounded-lg border border-dashed p-6 text-center">
          <Target className="text-muted-foreground mx-auto size-6 opacity-60" aria-hidden="true" />
          <p className="mt-2 text-xs font-medium">No goals on this conversation</p>
          <p className="text-muted-foreground mt-1 text-xs">
            Goals keep the agent focused and nudge it until met or abandoned.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {openGoals.length > 0 && (
            <div className="space-y-2">
              <p className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
                Open ({openGoals.length})
              </p>
              {openGoals.map((goal) => (
                <Card key={goal.id} className="gap-2.5 p-3 shadow-none">
                  {editingId === goal.id ? (
                    <div className="space-y-2">
                      <Textarea
                        rows={2}
                        disabled={busy}
                        aria-label="Edit goal text"
                        value={editingText}
                        onChange={(e) => setEditingText(e.target.value)}
                      />
                      <div className="flex justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setEditingId(null);
                            setEditingText("");
                          }}
                        >
                          Cancel
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          disabled={busy || !editingText.trim()}
                          disabledReason={busy ? "Saving…" : "Goal cannot be empty"}
                          onClick={() => void handleSaveEdit(goal.id)}
                        >
                          Save
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-sm leading-snug">{goal.text}</p>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label="Edit goal"
                          disabled={busy}
                          disabledReason="Action in progress"
                          onClick={() => {
                            setEditingId(goal.id);
                            setEditingText(goal.text);
                          }}
                        >
                          <Pencil className="size-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <Badge variant="warning">Open</Badge>
                        {goal.set_by === "agent" && <Badge variant="muted">Self-set</Badge>}
                        {(goal.nudges ?? 0) > 1 && (
                          <Badge variant="outline">Asked {goal.nudges}×</Badge>
                        )}
                      </div>
                      {closingId === goal.id ? (
                        <div className="space-y-2 border-t pt-2">
                          <Input
                            size="sm"
                            disabled={busy}
                            placeholder={
                              closingOutcome === "met"
                                ? "Optional evidence (what proved it met)…"
                                : "Optional reason for abandoning…"
                            }
                            value={closingNote}
                            onChange={(e) => setClosingNote(e.target.value)}
                          />
                          <div className="flex justify-end gap-1.5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setClosingId(null);
                                setClosingNote("");
                              }}
                            >
                              Cancel
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant={closingOutcome === "met" ? "default" : "destructive"}
                              disabled={busy}
                              disabledReason="Closing goal…"
                              onClick={() =>
                                void handleCloseGoal(goal, closingOutcome, closingNote)
                              }
                            >
                              Confirm {closingOutcome === "met" ? "achieved" : "abandoned"}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-1.5 border-t pt-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            disabledReason="Action in progress"
                            onClick={() => {
                              setClosingId(goal.id);
                              setClosingOutcome("met");
                              setClosingNote("");
                            }}
                          >
                            <CheckCircle2 className="size-3.5" aria-hidden="true" />
                            Achieved (Met)
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            disabledReason="Action in progress"
                            onClick={() => {
                              setClosingId(goal.id);
                              setClosingOutcome("given_up");
                              setClosingNote("");
                            }}
                          >
                            <XCircle className="size-3.5" aria-hidden="true" />
                            Abandon
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </Card>
              ))}
            </div>
          )}

          {closedGoals.length > 0 && (
            <div className="space-y-2">
              <p className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
                Closed ({closedGoals.length})
              </p>
              {closedGoals.map((goal) => (
                <Card key={goal.id} className="bg-muted/20 gap-1.5 p-3 shadow-none">
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-muted-foreground text-xs leading-snug line-through">
                      {goal.text}
                    </p>
                    <Badge variant={goal.state === "met" ? "success" : "muted"}>
                      {goal.state === "met" ? "Achieved" : "Abandoned"}
                    </Badge>
                  </div>
                  {goal.note && (
                    <p className="text-muted-foreground text-xs leading-snug">{goal.note}</p>
                  )}
                </Card>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---- Tab 2: Review -------------------------------------------------------------------------

export function reviewerAgentOptions(agents: readonly Agent[]): ChoiceOption[] {
  return [...agents]
    .filter(isLaunchable)
    .sort((a, b) => {
      const aDefault = a.name === "adi-agent";
      const bDefault = b.name === "adi-agent";
      if (aDefault !== bDefault) return aDefault ? -1 : 1;
      return (
        Number(Boolean(b.starred)) - Number(Boolean(a.starred)) ||
        (a.displayName ?? a.name).localeCompare(b.displayName ?? b.name) ||
        a.name.localeCompare(b.name)
      );
    })
    .map((agent) => {
      const label = agent.displayName?.trim() || agent.name;
      const details: string[] = [];
      if (label !== agent.name) details.push(agent.name);
      if (agent.name === "adi-agent") details.push("default");
      if (agent.project) details.push(agent.project);
      return {
        value: agent.name,
        label,
        description: details.length > 0 ? details.join(" · ") : undefined,
        keywords: [
          agent.name,
          ...(agent.displayName ? [agent.displayName] : []),
          ...(agent.project ? [agent.project] : []),
          ...(agent.name === "adi-agent" ? ["default"] : []),
        ],
      };
    });
}

function ReviewTab({
  conversation,
  onOpenConversation,
}: {
  conversation: ConversationRef;
  onOpenConversation?: (ref: ConversationRef) => void;
}) {
  const [reviewer, setReviewer] = useState<ChoiceOption | null>(null);
  const [focus, setFocus] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<AgentReviewStarted | null>(null);

  const agentsQuery = useQuery({
    queryKey: chatQueryKeys.agents(conversation.source),
    queryFn: ({ signal }) => getAgents(signal, conversation.source),
    staleTime: 30_000,
    retry: false,
    initialData: () => savedAgents(conversation.source)?.data,
    initialDataUpdatedAt: () => savedAgents(conversation.source)?.savedAt,
  });

  const reviewerOptions = useMemo(
    () => reviewerAgentOptions(agentsQuery.data ?? []),
    [agentsQuery.data],
  );

  useEffect(() => {
    setReviewer(null);
  }, [conversation.source]);

  useEffect(() => {
    setFocus("");
  }, [conversation.source, conversation.agent, conversation.runId]);

  const handleStartReview = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await reviewAgentRun(conversation.agent, conversation.runId, {
        reviewer: reviewer?.value.trim() || undefined,
        focus: focus.trim() || undefined,
        source: conversation.source,
      });
      setStarted(res);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to start run review.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card className="gap-3 p-4 shadow-none">
        <div className="space-y-1">
          <h4 className="text-sm font-semibold">Workflow &amp; session review</h4>
          <p className="text-muted-foreground text-xs leading-relaxed">
            Writes a full session dossier — system prompt, tool trace, failures, repeats, and peer
            run patterns — and launches a reviewing agent (default:{" "}
            <code className="font-mono">adi-agent</code>) to analyze what should be hardened or
            turned into a tool.
          </p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="conv-reviewer-input" className="text-xs font-medium">
            Reviewer agent (optional)
          </label>
          <Autocomplete
            id="conv-reviewer-input"
            size="sm"
            options={reviewerOptions}
            value={reviewer}
            onValueChange={setReviewer}
            disabled={busy}
            placeholder="adi-agent (default)"
            emptyMessage={agentsQuery.isLoading ? "Loading agents…" : "No matching agents."}
            clearLabel="Reset to default reviewer"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="conv-review-focus" className="text-xs font-medium">
            Review focus area (optional)
          </label>
          <Textarea
            id="conv-review-focus"
            rows={3}
            disabled={busy}
            placeholder="e.g. Why did it loop on auth errors, or which repeated steps should become a tool?"
            value={focus}
            onChange={(e) => setFocus(e.target.value)}
          />
        </div>

        <Button
          type="button"
          size="sm"
          disabled={busy}
          disabledReason="Preparing review dossier…"
          onClick={() => void handleStartReview()}
        >
          {busy ? (
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <FileSearch className="size-3.5" aria-hidden="true" />
          )}
          {busy ? "Launching review…" : "Start run review"}
        </Button>
      </Card>

      {error && (
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/5 text-destructive rounded-lg border px-3 py-2 text-xs"
        >
          {error}
        </div>
      )}

      {started && (
        <Card
          data-slot="review-started-card"
          className="border-emerald-500/30 gap-3 p-4 shadow-none"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="text-success size-4" aria-hidden="true" />
            <p className="text-sm font-semibold">Review started</p>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
            <dt className="text-muted-foreground">Reviewer</dt>
            <dd className="font-mono">{started.reviewer}</dd>
            {started.run_id && (
              <>
                <dt className="text-muted-foreground">Review run</dt>
                <dd className="font-mono break-all">{started.run_id}</dd>
              </>
            )}
            <dt className="text-muted-foreground">Dossier</dt>
            <dd className="font-mono break-all">{started.dossier}</dd>
          </dl>
          {started.run_id && (
            <div className="pt-1">
              {onOpenConversation ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() =>
                    onOpenConversation({
                      agent: started.reviewer,
                      runId: started.run_id,
                      source: conversation.source,
                    })
                  }
                >
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                  Open review chat
                </Button>
              ) : (
                <Button asChild size="sm">
                  <Link to={chatHref(started.run_id, conversation.source)}>
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                    Open review chat
                  </Link>
                </Button>
              )}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}

// ---- Tab 3: Tokens -------------------------------------------------------------------------

function TokensTab({ conversation }: { conversation: ConversationRef }) {
  const tokensQuery = useQuery({
    queryKey: runTokensKey(conversation.source, conversation.agent, conversation.runId),
    queryFn: ({ signal }) =>
      loadRunTokens(conversation.agent, conversation.runId, conversation.source, signal),
  });

  const data = tokensQuery.data;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold">Context token breakdown</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={tokensQuery.isFetching}
          disabledReason="Recounting tokens…"
          onClick={() => void tokensQuery.refetch()}
        >
          <RefreshCw
            className={cn("size-3.5", tokensQuery.isFetching && "animate-spin")}
            aria-hidden="true"
          />
          Recount
        </Button>
      </div>

      {tokensQuery.isPending && !data ? (
        <p className="text-muted-foreground flex items-center gap-2 text-xs">
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          Tokenizing transcript…
        </p>
      ) : tokensQuery.isError && !data ? (
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/5 text-destructive rounded-lg border px-3 py-2 text-xs"
        >
          {tokensQuery.error instanceof Error
            ? tokensQuery.error.message
            : "Failed to load token breakdown."}
        </div>
      ) : data ? (
        <div className="space-y-4">
          <Card className="gap-3 p-4 shadow-none">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <p className="text-lg font-semibold tabular-nums">
                  ≈{formatTokenCount(data.total)} tokens
                </p>
                <p className="text-muted-foreground text-[11px]">
                  Estimated with <code className="font-mono">{data.encoding}</code>
                  {data.truncated ? " · recent end only" : ""}
                </p>
              </div>
              {data.wasted > 0 && (
                <Badge variant="warning">
                  {formatTokenCount(data.wasted)} repeated (
                  {tokenSharePercent(data.wasted, data.total)}%)
                </Badge>
              )}
            </div>

            {/* Proportional stacked bar */}
            {data.total > 0 && data.by_source.length > 0 && (
              <div className="bg-muted flex h-2.5 overflow-hidden rounded-full">
                {data.by_source.map((split) => {
                  const pct = (split.tokens / data.total) * 100;
                  if (pct < 0.5) return null;
                  return (
                    <div
                      key={split.source}
                      style={{ width: `${pct}%` }}
                      title={`${tokenSourceLabel(split.source)}: ${split.tokens.toLocaleString()} tokens (${Math.round(pct)}%)`}
                      className={cn("h-full", SOURCE_BAR_COLORS[split.source] ?? "bg-primary")}
                    />
                  );
                })}
              </div>
            )}

            {/* Breakdown list */}
            {data.by_source.length > 0 && (
              <ul className="space-y-1.5 text-xs">
                {data.by_source.map((split) => (
                  <li key={split.source} className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-2 rounded-full",
                          SOURCE_BAR_COLORS[split.source] ?? "bg-primary",
                        )}
                      />
                      <span>{tokenSourceLabel(split.source)}</span>
                    </span>
                    <span className="font-mono tabular-nums">
                      {split.tokens.toLocaleString()} ({tokenSharePercent(split.tokens, data.total)}
                      %)
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {/* Exact repeats */}
          {data.repeats.length > 0 && (
            <div className="space-y-2">
              <p className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
                Exact repeats · {formatTokenCount(data.wasted)} wasted tokens
              </p>
              {data.repeats.map((rep, idx) => (
                <Card key={idx} className="gap-1.5 p-3 shadow-none">
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
                    <span className="font-semibold tabular-nums">
                      {formatTokenCount(rep.wasted)} tok wasted · {rep.count}×
                    </span>
                    <Badge variant="outline">{repeatShapeLabel(rep.shape)}</Badge>
                  </div>
                  <p className="bg-muted/40 rounded px-2 py-1 font-mono text-[11px] break-all">
                    {rep.preview}
                  </p>
                  {rep.hint && <p className="text-muted-foreground text-[11px]">{rep.hint}</p>}
                </Card>
              ))}
            </div>
          )}

          {/* Near duplicates */}
          {data.near_duplicates.length > 0 && (
            <div className="space-y-2">
              <p className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">
                Near duplicates ({data.near_duplicates.length})
              </p>
              {data.near_duplicates.map((dup, idx) => (
                <Card key={idx} className="gap-1.5 p-3 shadow-none">
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
                    <span className="font-semibold tabular-nums">
                      {formatTokenCount(dup.wasted)} tok · {dup.count}×
                    </span>
                    <span className="text-muted-foreground font-mono text-[11px]">
                      ≈{formatTokenCount(dup.tokens)} each
                    </span>
                  </div>
                  <p className="bg-muted/40 rounded px-2 py-1 font-mono text-[11px] break-all">
                    {dup.preview}
                  </p>
                </Card>
              ))}
            </div>
          )}

          {data.repeats.length === 0 && data.near_duplicates.length === 0 && (
            <p className="text-muted-foreground text-xs">Nothing was sent twice.</p>
          )}
        </div>
      ) : null}
    </div>
  );
}

// ---- Tab 4: Prompt -------------------------------------------------------------------------

function PromptTab({ conversation }: { conversation: ConversationRef }) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const promptsQuery = useQuery({
    queryKey: agentPromptsKey(conversation.source, conversation.agent),
    queryFn: ({ signal }) =>
      loadAgentPrompts(conversation.agent, { source: conversation.source, signal }),
  });

  // Also try reading compiled prompt sections for this run (succeeds for runs with materialized prompt).
  const compiledQuery = useQuery<AgentSimState | null>({
    queryKey: [
      "agent-compiled-prompt",
      conversation.source ?? "",
      conversation.agent,
      conversation.runId,
    ],
    queryFn: async ({ signal }) => {
      try {
        return await simulatePrompt(
          conversation.agent,
          conversation.runId,
          conversation.source,
          signal,
        );
      } catch {
        return null;
      }
    },
    retry: false,
  });

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1500);
    });
  };

  const compiled = compiledQuery.data;
  const prompts = promptsQuery.data?.prompts ?? [];

  return (
    <div className="space-y-4">
      {compiled && (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold">Composed system prompt sections</span>
            <Badge variant="secondary" className="font-mono text-[11px]">
              {compiled.tokens.length.toLocaleString()} tok · {compiled.encoding}
            </Badge>
          </div>
          {compiled.sections.length > 0 ? (
            <div className="space-y-2">
              {compiled.sections.map((section, idx) => {
                const sectionText = compiled.tokens
                  .slice(section.from, section.to)
                  .map((t) => t.text)
                  .join("");
                const copyId = `sec-${idx}`;
                return (
                  <Card key={`${section.label}-${idx}`} className="gap-2 p-3 shadow-none">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium">{section.label}</span>
                      <div className="flex items-center gap-1.5">
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {Math.max(0, section.to - section.from)} tok
                        </Badge>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`Copy ${section.label}`}
                          onClick={() => copyText(copyId, sectionText)}
                        >
                          {copiedKey === copyId ? (
                            <Check className="size-3.5" aria-hidden="true" />
                          ) : (
                            <Copy className="size-3.5" aria-hidden="true" />
                          )}
                        </Button>
                      </div>
                    </div>
                    <pre className="bg-muted/30 max-h-48 overflow-auto rounded border p-2 font-mono text-[11px] whitespace-pre-wrap">
                      {sectionText}
                    </pre>
                  </Card>
                );
              })}
            </div>
          ) : (
            <pre className="bg-muted/30 max-h-64 overflow-auto rounded-lg border p-3 font-mono text-xs whitespace-pre-wrap">
              {compiled.prompt}
            </pre>
          )}
        </div>
      )}

      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold">
            Recent prompts for <span className="font-mono">{conversation.agent}</span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={promptsQuery.isFetching}
            disabledReason="Refreshing prompts…"
            onClick={() => void promptsQuery.refetch()}
          >
            <RefreshCw
              className={cn("size-3.5", promptsQuery.isFetching && "animate-spin")}
              aria-hidden="true"
            />
          </Button>
        </div>

        {promptsQuery.isPending ? (
          <p className="text-muted-foreground flex items-center gap-2 text-xs">
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            Loading prompts…
          </p>
        ) : promptsQuery.isError ? (
          <p role="alert" className="text-destructive text-xs">
            {promptsQuery.error instanceof Error
              ? promptsQuery.error.message
              : "Failed to load prompts."}
          </p>
        ) : prompts.length === 0 ? (
          <div className="rounded-lg border border-dashed p-5 text-center">
            <FileText
              className="text-muted-foreground mx-auto size-6 opacity-60"
              aria-hidden="true"
            />
            <p className="mt-2 text-xs font-medium">No recorded prompts yet</p>
          </div>
        ) : (
          <div className="space-y-2">
            {prompts.map((entry, idx) => {
              const copyId = `prompt-${idx}`;
              return (
                <Card key={`${entry.at}-${idx}`} className="gap-1.5 p-3 shadow-none">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="text-muted-foreground">{formatTimestamp(entry.at)}</span>
                    <div className="flex items-center gap-1.5">
                      {(entry.times ?? 1) > 1 && <Badge variant="outline">{entry.times}×</Badge>}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label="Copy prompt"
                        onClick={() => copyText(copyId, entry.text)}
                      >
                        {copiedKey === copyId ? (
                          <Check className="size-3.5" aria-hidden="true" />
                        ) : (
                          <Copy className="size-3.5" aria-hidden="true" />
                        )}
                      </Button>
                    </div>
                  </div>
                  <pre className="bg-muted/30 max-h-40 overflow-auto rounded border p-2 font-mono text-xs break-words whitespace-pre-wrap">
                    {entry.text}
                  </pre>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

// ---- Tab 5: Terminal (PTY) -----------------------------------------------------------------

function TerminalTab({ conversation, open }: { conversation: ConversationRef; open: boolean }) {
  const [peek, setPeek] = useState<PtyAgentPeek | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inputText, setInputText] = useState("");
  const preRef = useRef<HTMLPreElement>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    if (!open) return;
    let active = true;
    let timer: number | undefined;

    const poll = async () => {
      try {
        const snapshot = await peekPtyAgent(conversation.agent, conversation.source);
        if (!active) return;
        setPeek(snapshot);
        setError(null);
      } catch (cause) {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : "Failed to peek PTY agent.");
      } finally {
        if (active) {
          setLoading(false);
          timer = window.setTimeout(() => void poll(), 1500);
        }
      }
    };

    setLoading(true);
    void poll();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [open, conversation.agent, conversation.source]);

  useEffect(() => {
    const el = preRef.current;
    if (el && pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [peek?.output]);

  const handleSend = async (text: string, key: string) => {
    if ((!text && !key) || busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await sendPtyAgentKeys(conversation.agent, text, key, conversation.source);
      setPeek(next);
      if (text) setInputText("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to send keys.");
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await stopPtyAgent(conversation.agent, conversation.source);
      const next = await peekPtyAgent(conversation.agent, conversation.source);
      setPeek(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to stop agent.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs font-semibold">{conversation.agent}</span>
          {peek && (
            <Badge variant={peek.running ? "success" : "muted"}>
              {peek.running ? "Running" : "Stopped"}
            </Badge>
          )}
        </div>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={busy || !peek?.running}
          disabledReason={busy ? "Stopping…" : "No live session running"}
          onClick={() => void handleStop()}
        >
          <Square className="size-3" aria-hidden="true" />
          Stop
        </Button>
      </div>

      {peek?.attach && (
        <p className="text-muted-foreground font-mono text-[11px] break-all">{peek.attach}</p>
      )}

      {error && (
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/5 text-destructive flex items-center gap-2 rounded-lg border px-3 py-2 text-xs"
        >
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {loading && !peek ? (
        <p className="text-muted-foreground flex items-center gap-2 text-xs">
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          Connecting to terminal…
        </p>
      ) : (
        <pre
          ref={preRef}
          data-slot="pty-terminal-output"
          onScroll={() => {
            const el = preRef.current;
            if (!el) return;
            pinnedRef.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 8;
          }}
          className="h-80 overflow-auto rounded-lg border bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-100 whitespace-pre-wrap"
        >
          {peek?.output || (peek?.running ? "(waiting for output…)" : "(session not running)")}
        </pre>
      )}

      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSend(inputText, "");
        }}
      >
        <Input
          size="sm"
          mono
          disabled={busy || !peek?.running}
          aria-label="Send text to PTY agent"
          placeholder="Type text to send…"
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
        />
        <Button
          type="submit"
          size="sm"
          disabled={busy || !peek?.running || !inputText}
          disabledReason={
            !peek?.running
              ? "Session is not running"
              : busy
                ? "Sending…"
                : "Type text before sending"
          }
        >
          <Send className="size-3.5" aria-hidden="true" />
          Send
        </Button>
      </form>

      <div className="flex flex-wrap gap-1.5">
        {PTY_SPECIAL_KEYS.map((item) => (
          <Button
            key={item.key}
            type="button"
            variant="outline"
            size="sm"
            className="font-mono text-xs"
            title={`Send ${item.label} (${item.key})`}
            disabled={busy || !peek?.running}
            disabledReason={!peek?.running ? "Session is not running" : "Sending key…"}
            onClick={() => void handleSend("", item.key)}
          >
            {item.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

// ---- Main Drawer ---------------------------------------------------------------------------

export function ConversationToolsDrawer({
  open,
  onClose,
  conversation,
  agent,
  initialTab = "goals",
  onOpenConversation,
}: ConversationToolsDrawerProps) {
  const navigate = useNavigate();
  const isPty = Boolean(agent?.caps?.interactive || agent?.backend?.startsWith("pty:"));
  const [tab, setTab] = useState<ConversationToolTab>(initialTab);
  const panelRef = useRef<HTMLElement>(null);

  useFocusTrap(panelRef, open);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const tabs = useMemo(
    () => [
      { id: "goals" as const, label: "Goals", icon: Target },
      { id: "review" as const, label: "Review", icon: FileSearch },
      { id: "tokens" as const, label: "Tokens", icon: Coins },
      { id: "prompt" as const, label: "Prompt", icon: FileText },
      {
        id: "timeline" as const,
        label: "Timeline",
        title: "Execution Timeline (timings, spawns, waits, problems)",
        icon: ChartGantt,
      },
      {
        id: "terminal" as const,
        label: isPty ? "Terminal" : "PTY",
        icon: Terminal,
      },
    ],
    [isPty],
  );

  if (!open) return null;

  const isTimeline = tab === "timeline";

  return (
    <div
      data-slot="conversation-tools-drawer"
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={`Tools for ${conversation.agent}`}
    >
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/40 backdrop-blur-[1px]"
        aria-hidden="true"
        onClick={onClose}
      />

      {/* Drawer panel */}
      <aside
        ref={panelRef}
        data-slot="conversation-tools-panel"
        className={cn(
          "bg-background relative z-10 flex h-full w-full flex-col border-l shadow-2xl transition-[max-width] duration-200",
          isTimeline ? "max-w-5xl" : "max-w-lg",
        )}
      >
        <header className="flex items-center justify-between gap-2 border-b px-4 py-3">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold">
              Conversation tools · <span className="font-mono">{conversation.agent}</span>
            </h2>
            <p className="text-muted-foreground truncate font-mono text-[11px]">
              {conversation.runId}
              {conversation.source ? ` · ${conversation.source}` : ""}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close drawer"
            onClick={onClose}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </header>

        {/* Tabs */}
        <div
          role="tablist"
          aria-label="Conversation tools"
          className="flex items-center gap-1 overflow-x-auto border-b px-3 py-2"
          onKeyDown={(event) => {
            const buttons = Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'),
            );
            handleRovingFocusKeyDown(event, buttons, {
              orientation: "horizontal",
              onSelectIndex: (idx) => {
                const next = tabs[idx];
                if (next) setTab(next.id);
              },
            });
          }}
        >
          {tabs.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                tabIndex={active ? 0 : -1}
                data-tab={item.id}
                title={"title" in item ? item.title : undefined}
                aria-selected={active}
                onClick={() => setTab(item.id)}
                className={cn(
                  "focus-visible:ring-ring inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2",
                  active
                    ? "bg-secondary text-secondary-foreground"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <Icon className="size-3.5" aria-hidden="true" />
                {item.label}
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div
          className={cn("min-h-0 flex-1", isTimeline ? "overflow-hidden" : "overflow-y-auto p-4")}
        >
          {tab === "goals" && <GoalsTab conversation={conversation} />}
          {tab === "review" && (
            <ReviewTab conversation={conversation} onOpenConversation={onOpenConversation} />
          )}
          {tab === "tokens" && <TokensTab conversation={conversation} />}
          {tab === "prompt" && <PromptTab conversation={conversation} />}
          {tab === "timeline" && (
            <TraceTimelineView
              runId={conversation.runId}
              agent={conversation.agent}
              source={conversation.source}
              onOpenFullPage={() => {
                onClose();
                navigate(conversationTraceHref(conversation));
              }}
              onOpenChat={
                onOpenConversation
                  ? (targetAgent, targetRunId) => {
                      onClose();
                      onOpenConversation({
                        agent: targetAgent,
                        runId: targetRunId,
                        source: conversation.source,
                      });
                    }
                  : undefined
              }
            />
          )}
          {tab === "terminal" && <TerminalTab conversation={conversation} open={open} />}
        </div>
      </aside>
    </div>
  );
}
