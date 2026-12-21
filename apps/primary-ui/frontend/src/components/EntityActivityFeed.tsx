import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUp, ArrowUpRight, AtSign, Bot, LoaderCircle, Square, StickyNote } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";

import { Button, cn } from "@design-system/ui";

import { formatAdiRef, type AdiRef } from "../lib/adi-refs";
import {
  getAgents,
  savedAgents,
  startConversation,
  stopConversation,
  type Agent,
} from "../lib/app-chat";
import { chooseAgentName, isLaunchable } from "../lib/app-chat-model";
import { chatQueryKeys } from "../lib/app-chat-queries";
import { conversationHref } from "../lib/app-chat-transcript";
import {
  detectTrailingAtMention,
  filterMentionAgents,
  formatFullTimestamp,
  formatTimelineStamp,
  parseTaskAgentPrompt,
  promptReferencesEntity,
} from "../lib/tasks";
import { AgentAvatar } from "./AgentAvatar";
import { ChatMarkdown } from "./ChatMarkdown";
import { RichComposerInput } from "./RichComposerInput";

export interface EntityConversationSummary {
  agent: string;
  run_id: string;
  title: string;
  preview: string;
  turn_count?: number;
  last_activity: number;
  running: boolean;
}

/** Shared hook to fetch and index launchable agents on `source` with instant cache hydration. */
export function useSourceAgents(source?: string) {
  const agentsQuery = useQuery({
    queryKey: chatQueryKeys.agents(source),
    queryFn: ({ signal }) => getAgents(signal, source),
    staleTime: 30_000,
    retry: false,
    initialData: () => savedAgents(source)?.data,
    initialDataUpdatedAt: () => savedAgents(source)?.savedAt,
  });

  const agents = agentsQuery.data ?? [];
  const launchableAgents = useMemo(() => agents.filter(isLaunchable), [agents]);
  const agentsByName = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const a of agents) map.set(a.name, a);
    return map;
  }, [agents]);

  return { agents, launchableAgents, agentsByName };
}

/** Comment-style card representing a linked agent conversation in an entity's activity stream. */
export function ConversationCommentCard({
  conv,
  agent,
  source,
  dataSlot = "entity-conversation-link",
  onStopped,
}: {
  conv: EntityConversationSummary;
  agent: Agent | undefined;
  source?: string;
  dataSlot?: string;
  onStopped?: () => void;
}) {
  const navigate = useNavigate();
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState("");
  const href = conversationHref({ agent: conv.agent, runId: conv.run_id, source });
  const displayName = agent?.displayName ?? conv.agent;
  const trimmedTitle = conv.title.trim();
  const trimmedPreview = conv.preview.trim();
  const showPreview = Boolean(trimmedPreview && trimmedPreview !== trimmedTitle);

  useEffect(() => {
    if (!conv.running) {
      setStopping(false);
      setStopError("");
    }
  }, [conv.running]);

  async function handleStop(event: React.MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (stopping) return;
    setStopping(true);
    setStopError("");
    try {
      await stopConversation({ agent: conv.agent, runId: conv.run_id, source });
      onStopped?.();
    } catch (cause) {
      setStopError(cause instanceof Error ? cause.message : "Could not stop the run.");
    } finally {
      setStopping(false);
    }
  }

  return (
    <div
      data-slot={dataSlot}
      data-run-id={conv.run_id}
      role="article"
      aria-label={`Conversation with ${displayName}`}
      onClick={(event) => {
        const target = event.target as HTMLElement | null;
        if (target?.closest("a, button")) return;
        navigate(href);
      }}
      className="border-border bg-card/50 hover:border-foreground/20 hover:bg-muted/25 group/conv cursor-pointer rounded-xl border transition-colors"
    >
      <div className="border-border/60 flex items-center gap-2 border-b px-3 py-2">
        {agent?.avatar ? (
          <AgentAvatar avatar={agent.avatar} source={source} size="sm" />
        ) : (
          <span className="bg-muted text-muted-foreground inline-flex size-5 shrink-0 items-center justify-center rounded-full">
            <Bot aria-hidden="true" className="size-3" />
          </span>
        )}
        <Link to={href} className="text-foreground truncate text-xs font-semibold hover:underline">
          @{displayName}
        </Link>
        {conv.running && (
          <span className="inline-flex items-center gap-1 rounded-full bg-[#E8532A]/12 px-1.5 py-0.5 text-[10px] font-medium text-[#E8532A]">
            <span className="size-1.5 rounded-full bg-[#E8532A] motion-safe:animate-pulse" />
            Running
          </span>
        )}
        {conv.running && (
          <button
            type="button"
            data-slot="stop-conversation-run"
            disabled={stopping}
            onClick={(event) => void handleStop(event)}
            aria-label={`Stop ${displayName} run`}
            title="Stop running agent"
            className="border-border bg-background/80 text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive inline-flex h-5 items-center gap-1 rounded-md border px-1.5 text-[10px] font-medium transition-colors disabled:opacity-50"
          >
            {stopping ? (
              <LoaderCircle aria-hidden="true" className="size-2.5 motion-safe:animate-spin" />
            ) : (
              <Square aria-hidden="true" className="size-2.5 fill-current" />
            )}
            Stop
          </button>
        )}
        <span className="text-muted-foreground ml-auto flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
          {typeof conv.turn_count === "number" && (
            <span>
              {conv.turn_count} {conv.turn_count === 1 ? "turn" : "turns"}
            </span>
          )}
          <span title={formatFullTimestamp(conv.last_activity)}>
            {formatTimelineStamp(conv.last_activity)}
          </span>
          <Link
            to={href}
            aria-label={`Open conversation ${trimmedTitle}`}
            className="text-muted-foreground group-hover/conv:text-foreground inline-flex items-center transition-colors"
          >
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </Link>
        </span>
      </div>
      <div className="flex flex-col gap-1 px-3 py-2.5 text-[13px]">
        <div className="text-foreground line-clamp-2 leading-snug font-medium">
          <ChatMarkdown source={source}>{trimmedTitle}</ChatMarkdown>
        </div>
        {showPreview && (
          <div className="text-muted-foreground line-clamp-3 text-xs leading-relaxed">
            <ChatMarkdown source={source}>{trimmedPreview}</ChatMarkdown>
          </div>
        )}
        {stopError && (
          <p role="alert" className="text-destructive text-[11px]">
            {stopError}
          </p>
        )}
      </div>
    </div>
  );
}

export interface InlineAgentComposerProps {
  /** Reset key whenever the user switches to a different task/note/source. */
  resetKey: string;
  entityRef: AdiRef;
  source?: string;
  agents: readonly Agent[];
  launchableAgents: readonly Agent[];
  preferredAgent?: string | null;
  preferredBadgeLabel?: string;
  inputLabel: string;
  placeholderForAgent: (fallbackAgent: string) => string;
  dataSlot?: string;
  /** Direction for the @mention popover (`"below"` when composer is at top, `"above"` when at bottom). */
  menuPlacement?: "above" | "below";
  onStarted: (conversation: EntityConversationSummary) => void;
  /** Optional plain-note handler (e.g. append note to task details without dispatching an agent). */
  onAddNote?: (text: string) => Promise<void>;
  notePlaceholder?: string;
}

/**
 * Comment-style inline `@agent` prompt composer. Supports `@agent` autocomplete (caret-aware),
 * `[[adi:...]]` pasted chips and `[[` picker, Enter-to-run, automatic prepending of `entityRef`,
 * and an optional plain "Add note" mode when `onAddNote` is supplied.
 */
export function InlineAgentComposer({
  resetKey,
  entityRef,
  source,
  agents,
  launchableAgents,
  preferredAgent,
  preferredBadgeLabel = "Assigned",
  inputLabel,
  placeholderForAgent,
  dataSlot = "entity-comment-composer",
  menuPlacement = "below",
  onStarted,
  onAddNote,
  notePlaceholder = "Add a plain note or status update (no agent run)…",
}: InlineAgentComposerProps) {
  const [mode, setMode] = useState<"agent" | "note">("agent");
  const [draft, setDraft] = useState("");
  const [caretOffset, setCaretOffset] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const composerBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDraft("");
    setCaretOffset(0);
    setError("");
    setMentionDismissed(false);
    setMentionIndex(0);
    setMode("agent");
  }, [resetKey]);

  const effectiveMode = onAddNote ? mode : "agent";

  const fallbackAgent = useMemo(() => {
    const desired = preferredAgent?.trim() || undefined;
    return chooseAgentName(launchableAgents as Agent[], desired) || desired || "";
  }, [launchableAgents, preferredAgent]);

  const activeMention = useMemo(
    () =>
      effectiveMode === "agent" && !mentionDismissed
        ? detectTrailingAtMention(draft, caretOffset)
        : null,
    [effectiveMode, draft, caretOffset, mentionDismissed],
  );
  const mentionCandidates = useMemo(
    () => (activeMention ? filterMentionAgents(agents, activeMention.query, preferredAgent) : []),
    [activeMention, agents, preferredAgent],
  );
  const showMentionMenu = Boolean(activeMention && mentionCandidates.length > 0);
  const clampedMentionIndex =
    mentionCandidates.length > 0 ? Math.min(mentionIndex, mentionCandidates.length - 1) : 0;

  const handleDraftChange = (next: string) => {
    setDraft(next);
    setError("");
    setMentionDismissed(false);
    setMentionIndex(0);
  };

  function applyMention(agent: Agent) {
    const mention = detectTrailingAtMention(draft, caretOffset);
    let next: string;
    let nextCaret: number;
    if (mention) {
      const before = draft.slice(0, mention.start);
      const after = draft.slice(mention.end).replace(/^ /, "");
      const inserted = `@${agent.name} `;
      next = `${before}${inserted}${after}`;
      nextCaret = before.length + inserted.length;
    } else {
      next = `${draft ? `${draft.trimEnd()} ` : ""}@${agent.name} `;
      nextCaret = next.length;
    }
    setDraft(next);
    setCaretOffset(nextCaret);
    setError("");
    setMentionDismissed(true);
    setMentionIndex(0);
    requestAnimationFrame(() => {
      composerBoxRef.current
        ?.querySelector<HTMLElement>("[data-slot=chat-composer-input]")
        ?.focus({ preventScroll: true });
    });
  }

  const parsedPreview = useMemo(
    () =>
      effectiveMode === "agent" && draft.trim()
        ? parseTaskAgentPrompt(draft, agents, fallbackAgent)
        : null,
    [effectiveMode, draft, agents, fallbackAgent],
  );
  const resolvedAgentLabel =
    parsedPreview && parsedPreview.ok ? parsedPreview.agent : fallbackAgent;

  async function handleSubmit() {
    if (submitting) return;

    if (effectiveMode === "note" && onAddNote) {
      const trimmed = draft.trim();
      if (!trimmed) {
        setError("Write a note to save.");
        return;
      }
      setSubmitting(true);
      setError("");
      try {
        await onAddNote(trimmed);
        setDraft("");
        setCaretOffset(0);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not save the note.");
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const parsed = parseTaskAgentPrompt(draft, agents, fallbackAgent);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }

    setSubmitting(true);
    setError("");
    try {
      const includesEntity = promptReferencesEntity(parsed.prompt, entityRef);
      const message = includesEntity
        ? parsed.prompt
        : `${formatAdiRef(entityRef)}\n\n${parsed.prompt}`;

      const started = await startConversation(parsed.agent, message, { source });
      setDraft("");
      setCaretOffset(0);
      setMentionDismissed(false);

      onStarted({
        agent: started.agent,
        run_id: started.runId,
        title: parsed.prompt.slice(0, 120),
        preview: parsed.prompt,
        turn_count: 1,
        last_activity: Date.now(),
        running: true,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start the conversation.");
    } finally {
      setSubmitting(false);
    }
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLDivElement>): boolean {
    if (!showMentionMenu) return false;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setMentionIndex((idx) => (idx + 1) % mentionCandidates.length);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setMentionIndex((idx) => (idx - 1 + mentionCandidates.length) % mentionCandidates.length);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      const chosen = mentionCandidates[clampedMentionIndex];
      if (chosen) applyMention(chosen);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setMentionDismissed(true);
      return true;
    }
    return false;
  }

  const errorId = `${dataSlot}-error`;

  return (
    <div ref={composerBoxRef} className="relative">
      {showMentionMenu && (
        <div
          role="listbox"
          aria-label="Mention an agent"
          data-slot="entity-agent-mention-menu"
          className={cn(
            "bg-popover text-popover-foreground border-border absolute right-0 left-0 z-30 max-h-56 overflow-y-auto rounded-lg border p-1 shadow-lg",
            menuPlacement === "above" ? "bottom-full mb-1.5" : "top-full mt-1.5",
          )}
        >
          {mentionCandidates.map((agent, index) => {
            const active = index === clampedMentionIndex;
            const isPreferred =
              Boolean(preferredAgent) &&
              agent.name.toLowerCase() === preferredAgent!.trim().toLowerCase();
            return (
              <button
                key={agent.name}
                type="button"
                role="option"
                aria-selected={active}
                onMouseDown={(event) => {
                  event.preventDefault();
                  applyMention(agent);
                }}
                onMouseEnter={() => setMentionIndex(index)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                  active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                )}
              >
                {agent.avatar ? (
                  <AgentAvatar avatar={agent.avatar} source={source} size="sm" />
                ) : (
                  <span className="bg-muted text-muted-foreground inline-flex size-5 shrink-0 items-center justify-center rounded-full">
                    <Bot aria-hidden="true" className="size-3" />
                  </span>
                )}
                <span className="font-mono font-medium">@{agent.name}</span>
                {agent.displayName && agent.displayName !== agent.name && (
                  <span className="text-muted-foreground truncate">{agent.displayName}</span>
                )}
                {isPreferred && (
                  <span className="bg-muted text-muted-foreground ml-auto rounded px-1.5 py-0.5 text-[10px]">
                    {preferredBadgeLabel}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      <form
        data-slot={dataSlot}
        className="bg-background border-border focus-within:border-foreground/30 flex flex-col gap-1.5 rounded-xl border p-2.5 transition-colors"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        <RichComposerInput
          value={draft}
          onChange={handleDraftChange}
          onCaretChange={setCaretOffset}
          source={source}
          disabled={submitting}
          inputLabel={effectiveMode === "note" ? "Add a plain note" : inputLabel}
          placeholder={
            effectiveMode === "note" ? notePlaceholder : placeholderForAgent(fallbackAgent)
          }
          ariaDescribedBy={error ? errorId : ""}
          className="text-foreground max-h-40 min-h-10 w-full rounded-md px-1 py-0.5 text-[13px] leading-5 outline-none"
          sendOnEnter={true}
          onSubmitShortcut={() => {
            void handleSubmit();
          }}
          onKeyDownIntercept={handleComposerKeyDown}
        />

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            {onAddNote && (
              <div
                role="tablist"
                aria-label="Composer mode"
                className="bg-muted/70 inline-flex rounded-md p-0.5 text-[11px]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveMode === "agent"}
                  disabled={submitting}
                  onClick={() => {
                    setMode("agent");
                    setError("");
                  }}
                  className={cn(
                    "inline-flex h-5 items-center gap-1 rounded px-1.5 font-medium transition-colors",
                    effectiveMode === "agent"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Bot aria-hidden="true" className="size-3" />
                  Ask agent
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveMode === "note"}
                  disabled={submitting}
                  onClick={() => {
                    setMode("note");
                    setMentionDismissed(true);
                    setError("");
                  }}
                  className={cn(
                    "inline-flex h-5 items-center gap-1 rounded px-1.5 font-medium transition-colors",
                    effectiveMode === "note"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <StickyNote aria-hidden="true" className="size-3" />
                  Add note
                </button>
              </div>
            )}

            {effectiveMode === "agent" && (
              <button
                type="button"
                aria-label="Mention an agent"
                title="Insert @agent mention"
                disabled={submitting || launchableAgents.length === 0}
                onClick={() => {
                  const next = draft.endsWith(" ") || !draft ? `${draft}@` : `${draft} @`;
                  setDraft(next);
                  setCaretOffset(next.length);
                  setMentionDismissed(false);
                  setMentionIndex(0);
                  requestAnimationFrame(() => {
                    composerBoxRef.current
                      ?.querySelector<HTMLElement>("[data-slot=chat-composer-input]")
                      ?.focus({ preventScroll: true });
                  });
                }}
                className="text-muted-foreground hover:bg-muted/70 hover:text-foreground inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium transition-colors disabled:opacity-40"
              >
                <AtSign aria-hidden="true" className="size-3" />
                <span>{resolvedAgentLabel || "agent"}</span>
              </button>
            )}
            <span className="text-muted-foreground/75 hidden truncate text-[11px] sm:inline">
              {effectiveMode === "note"
                ? "Enter to save · Appends to details"
                : "Enter to run · [[ to link"}
            </span>
          </div>

          <Button
            type="submit"
            size="sm"
            className="h-7 shrink-0 gap-1 px-2.5 text-xs"
            aria-label={effectiveMode === "note" ? "Save note" : "Run agent"}
            disabled={
              submitting ||
              !draft.trim() ||
              (effectiveMode === "agent" && !resolvedAgentLabel && !draft.trim().startsWith("@"))
            }
            disabledReason={
              submitting
                ? effectiveMode === "note"
                  ? "Saving note…"
                  : "Starting conversation…"
                : !draft.trim()
                  ? effectiveMode === "note"
                    ? "Write a note to save."
                    : "Write a message to run an agent."
                  : "Choose an agent with @agent."
            }
          >
            {submitting ? (
              <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
            ) : effectiveMode === "note" ? (
              <StickyNote aria-hidden="true" className="size-3" />
            ) : (
              <ArrowUp aria-hidden="true" className="size-3.5" />
            )}
            <span>{effectiveMode === "note" ? "Save note" : "Run"}</span>
          </Button>
        </div>
      </form>

      {error && (
        <p id={errorId} role="alert" className="text-destructive mt-1.5 text-xs">
          {error}
        </p>
      )}
    </div>
  );
}
