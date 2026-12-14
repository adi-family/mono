import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowUpRight,
  Bot,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
  Square,
  Star,
} from "lucide-react";
import { Controller, useForm } from "react-hook-form";
import { Link } from "react-router-dom";
import {
  Button,
  ChatComposer,
  ChatMessage,
  ChatMessageContent,
  ChatQueue,
  ChatQueuedMessage,
  ChatThread,
  ChatWaitingStatus,
} from "@design-system/ui";

import findAgentStarImage from "../assets/find-agent-star.png";
import { AgentAvatar } from "../components/AgentAvatar";
import { ChatMarkdown } from "../components/ChatMarkdown";
import { ChatMicrophone } from "../components/ChatMicrophone";
import { NewChatSetup } from "../components/NewChatSetup";
import { ChatTitle } from "../components/ChatTitle";

import { AppChatAttachments, appChatTranscriptEntries } from "../components/AppChatTranscript";
import { queuedTurns, type AgentAsk, type AgentAwait, type AgentTurn } from "../lib/app-chat";
import { formatAwait } from "../lib/app-chat-awaits";
import { startMcpOAuth } from "../lib/agents";
import { useChatComposer } from "../lib/app-chat-composer";
import { useChatList } from "../lib/app-chat-list";
import { useChatSelection } from "../lib/app-chat-selection";
import { useChatThread } from "../lib/app-chat-thread";
import { sameConversation } from "../lib/app-chat-sources";
import { appConversationHref } from "../lib/app-chat-transcript";
import { useChatPreferences } from "../lib/chat-preferences";

type PendingQuestionValues = {
  answers: { selected: string[]; text: string }[];
};

function PendingMcpAuth({
  item,
  source,
  cancelling,
  onCancel,
}: {
  item: AgentAwait;
  source?: string;
  cancelling: boolean;
  onCancel: () => void;
}) {
  const auth = item.mcpAuth;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!auth) return null;

  const label = auth.serverName?.trim() || auth.server;
  const scopeLabel = auth.agent ? `for ${auth.agent}` : "global";

  async function handleSignIn() {
    if (!auth) return;
    setBusy(true);
    setError(null);
    try {
      const started = await startMcpOAuth(auth.server, auth.agent ?? undefined, source);
      window.open(started.authorize_url, "_blank", "noopener");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <div
      data-slot="chat-mcp-auth"
      className="mb-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/30 bg-primary/5 px-3.5 py-2.5 text-sm"
    >
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">
          Sign in to {label}{" "}
          <span className="text-muted-foreground font-normal text-xs">({scopeLabel})</span>
        </p>
        {item.note.trim() && (
          <p className="text-muted-foreground mt-0.5 text-xs">{item.note.trim()}</p>
        )}
        {error && (
          <p role="alert" className="text-destructive mt-1 text-xs">
            {error}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          disabled={busy || cancelling}
          disabledReason={
            cancelling ? "Cancelling login request." : "Waiting for sign-in to finish."
          }
          onClick={() => void handleSignIn()}
        >
          {busy ? (
            <>
              <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
              Waiting for sign-in…
            </>
          ) : (
            <>
              <ExternalLink aria-hidden="true" className="size-3.5" />
              Sign in to {label}
            </>
          )}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={cancelling}
          disabledReason="Cancelling login request."
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

function PendingQuestion({
  ask,
  onAnswer,
}: {
  ask: AgentAsk;
  onAnswer: (id: string, replies: string[]) => Promise<void>;
}) {
  const id = useId();
  const {
    control,
    register,
    handleSubmit,
    watch,
    setError,
    clearErrors,
    formState: { isSubmitting: sending, errors },
  } = useForm<PendingQuestionValues>({
    defaultValues: { answers: ask.questions.map(() => ({ selected: [], text: "" })) },
  });
  const inFlight = useRef(false);
  const answers = watch("answers");
  const replies = answers.map(({ selected, text }) =>
    [...selected, text.trim()].filter(Boolean).join(", "),
  );
  const hasAnswer = replies.some((reply) => reply.length > 0);
  const error = errors.root?.message ?? null;

  const submit = handleSubmit(async (values) => {
    const nextReplies = values.answers.map(({ selected, text }) =>
      [...selected, text.trim()].filter(Boolean).join(", "),
    );
    if (!nextReplies.some((reply) => reply.length > 0) || inFlight.current) return;
    inFlight.current = true;
    clearErrors("root");
    try {
      await onAnswer(ask.id, nextReplies);
    } catch (cause) {
      setError("root", {
        type: "server",
        message:
          cause instanceof Error ? cause.message : "Your answer could not be sent. Try again.",
      });
    } finally {
      inFlight.current = false;
    }
  });

  return (
    <form
      data-slot="app-chat-question"
      className="min-w-0 space-y-4 rounded-xl border p-4"
      aria-label={ask.headline || "Agent question"}
      aria-busy={sending || undefined}
      onSubmit={submit}
    >
      {ask.headline && <p className="text-sm font-medium">{ask.headline}</p>}
      {ask.note && (
        <p className="text-muted-foreground text-sm whitespace-pre-wrap wrap-anywhere">
          {ask.note}
        </p>
      )}
      <p className="text-muted-foreground text-xs">
        Answer any questions you like. Choose an option, write your own answer, or combine both.
      </p>
      {ask.questions.map((question, index) => (
        <fieldset key={index} className="min-w-0 space-y-2" disabled={sending}>
          <legend className="mb-2 text-sm font-medium">
            {question.header && (
              <span className="text-muted-foreground mr-2 text-xs">{question.header}</span>
            )}
            {question.question || "Your answer"}
          </legend>
          <Controller
            control={control}
            name={`answers.${index}.selected`}
            render={({ field }) => (
              <>
                {question.options.map((option) => (
                  <label
                    key={option.label}
                    className="flex cursor-pointer items-start gap-2 rounded-md px-1 py-1 text-sm"
                  >
                    <input
                      className="accent-primary mt-1 shrink-0"
                      type={question.multi_select ? "checkbox" : "radio"}
                      name={`${id}-${index}`}
                      onClick={() => {
                        if (!question.multi_select && field.value.includes(option.label)) {
                          field.onChange([]);
                        }
                      }}
                      checked={field.value.includes(option.label)}
                      onChange={(event) =>
                        field.onChange(
                          question.multi_select
                            ? event.target.checked
                              ? [...field.value, option.label]
                              : field.value.filter((label) => label !== option.label)
                            : event.target.checked
                              ? [option.label]
                              : [],
                        )
                      }
                    />
                    <span className="min-w-0 wrap-anywhere">
                      <span>{option.label}</span>
                      {option.description && (
                        <span className="text-muted-foreground mt-0.5 block text-xs leading-relaxed">
                          {option.description}
                        </span>
                      )}
                    </span>
                  </label>
                ))}
              </>
            )}
          />
          <label className="block space-y-1.5 text-xs" htmlFor={`${id}-${index}-reply`}>
            <span className="text-muted-foreground">
              {question.options.length ? "Your answer or additional details" : "Your answer"}
            </span>
            <textarea
              data-slot="app-chat-answer-input"
              id={`${id}-${index}-reply`}
              rows={2}
              {...register(`answers.${index}.text`)}
              className="border-input bg-background focus-visible:ring-ring/50 field-sizing-content max-h-36 min-h-16 w-full resize-none rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2"
            />
          </label>
        </fieldset>
      ))}
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      <Button
        data-slot="app-chat-answer-submit"
        type="submit"
        size="sm"
        disabled={sending || !hasAnswer}
        disabledReason={
          sending ? "Your answer is being sent." : "Answer at least one question before sending."
        }
      >
        {sending && (
          <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
        )}
        Send answer
      </Button>
    </form>
  );
}

function SidebarFindAgentArrow({ anchorRef }: { anchorRef: RefObject<HTMLDivElement | null> }) {
  const [coords, setCoords] = useState<{
    x1: number;
    y1: number;
    cx1: number;
    cy1: number;
    cx2: number;
    cy2: number;
    x2: number;
    y2: number;
  } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const card = anchorRef.current;
      const target = document.querySelector<HTMLElement>('[data-slot="app-find-agent"]');
      if (!card || !target) {
        setCoords(null);
        return;
      }
      const cardRect = card.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      if (targetRect.width === 0 || targetRect.height === 0 || targetRect.right >= cardRect.left) {
        setCoords(null);
        return;
      }
      const x1 = cardRect.left - 16;
      const y1 = Math.min(cardRect.bottom - 28, targetRect.top - 24);
      const x2 = targetRect.right + 14;
      const y2 = targetRect.top + targetRect.height / 2;
      const dx = Math.max(48, (x1 - x2) * 0.45);
      setCoords({
        x1,
        y1,
        cx1: x1 - dx,
        cy1: y1 + (y2 - y1) * 0.2,
        cx2: x2 + dx,
        cy2: y2,
        x2,
        y2,
      });
    };

    measure();
    const raf = window.requestAnimationFrame(measure);
    const observer = new ResizeObserver(measure);
    if (anchorRef.current) observer.observe(anchorRef.current);
    const target = document.querySelector<HTMLElement>('[data-slot="app-find-agent"]');
    if (target) observer.observe(target);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.cancelAnimationFrame(raf);
      observer.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [anchorRef]);

  if (!coords) return null;

  const { x1, y1, cx1, cy1, cx2, cy2, x2, y2 } = coords;
  const path = `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`;
  const arrowHead = `M ${x2 + 11} ${y2 - 6.5} L ${x2} ${y2} L ${x2 + 11} ${y2 + 6.5}`;

  return createPortal(
    <svg
      aria-hidden="true"
      data-slot="app-empty-find-agent-arrow"
      className="pointer-events-none fixed inset-0 z-40 h-full w-full overflow-visible text-amber-500"
    >
      <path
        d={path}
        fill="none"
        stroke="currentColor"
        strokeWidth={2.25}
        strokeLinecap="round"
        strokeDasharray="6 5"
      />
      <path
        d={arrowHead}
        fill="none"
        stroke="currentColor"
        strokeWidth={2.25}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>,
    document.body,
  );
}

export function Interface() {
  const {
    agents,
    newChatAgents,
    agentsLoading,
    active,
    agent,
    group,
    filter,
    selectionKey,
    activeSource,
    openConversation,
  } = useChatSelection();
  const {
    snapshot,
    isLoadingConversation,
    conversationError,
    actionError,
    isStopping,
    refresh,
    stopResponse,
    submitAnswer,
    loadEarlier,
    isLoadingEarlier,
    cancelQueued,
    isCancellingQueued,
    cancelWaiting,
    cancellingWaits,
    isRewinding,
  } = useChatThread();
  const { conversations, isLoading, renameChat, starChat } = useChatList();
  const [preferences] = useChatPreferences();
  const {
    draft,
    setDraft,
    appendDraft,
    images,
    addImages,
    removeImage,
    imageError,
    pendingSend,
    sendError,
    sendMessage,
    editMessage,
    openingRecent,
  } = useChatComposer();
  const composerArea = useRef<HTMLDivElement>(null);
  const emptyGuideRef = useRef<HTMLDivElement>(null);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const selected = agents.find((item) => item.name === agent);
  const activeAgent = active
    ? (agents.find((item) => item.name === active.agent && item.source === active.source) ??
      agents.find((item) => item.name === active.agent))
    : selected;
  const conversation = active && conversations.find((item) => sameConversation(item, active));
  const title = active
    ? conversation?.title || "Thread"
    : pendingSend?.isNewThread
      ? pendingSend.text.trim().slice(0, 64) || "New thread"
      : selected
        ? (selected.displayName ?? selected.name)
        : "New thread";
  const running =
    (active !== null && (snapshot?.running ?? conversation?.running ?? false)) ||
    Boolean(pendingSend?.isNewThread);
  const ask = snapshot?.pending_question;
  const queued = snapshot ? queuedTurns(snapshot) : [];
  const loading = active ? isLoadingConversation && !snapshot : isLoading && !agents.length;
  const disabledReason = !agent
    ? "Choose an agent to start a chat."
    : loading
      ? "The chat is loading."
      : active && !snapshot
        ? "Load this conversation before sending a message."
        : active && snapshot?.answerable === false
          ? "This conversation does not accept replies."
          : !active && selected?.caps?.answerable === false
            ? "Choose an agent that accepts chat messages."
            : !active && (!selected || selected.runnable === false)
              ? "This agent cannot start a new chat."
              : ask
                ? "Answer the agent’s question to continue."
                : "";

  useEffect(() => {
    if (!openingRecent) document.title = `${title} — ADI`;
  }, [title, openingRecent]);

  function retry() {
    void refresh().catch(() => {});
  }

  async function edit(turn: AgentTurn) {
    if (!(await editMessage(turn))) return;
    const input = composerArea.current?.querySelector("textarea");
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  }

  const showNoStarredAgents =
    group === "agent" &&
    filter === "starred" &&
    !agentsLoading &&
    !newChatAgents.some((item) => item.starred);

  if (showNoStarredAgents)
    return (
      <main
        data-slot="app-chat"
        data-empty="no-starred-agents"
        aria-label="ADI chat"
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-10"
      >
        <div
          ref={emptyGuideRef}
          className="mx-auto flex w-full max-w-md flex-col items-center space-y-6 text-center"
        >
          <div className="flex size-12 items-center justify-center rounded-full bg-amber-500/10 text-amber-500">
            <Star aria-hidden="true" className="size-6" />
          </div>
          <div className="space-y-2">
            <h1 className="text-lg font-semibold">No agents starred yet</h1>
            <p className="text-muted-foreground text-sm leading-relaxed">
              To see agents in your sidebar, star the ones you want to work with. Your starred list
              is personal to you and keeps your workspace focused.
            </p>
          </div>
          <img
            src={findAgentStarImage}
            alt="Find agent dialog showing the star button next to an agent"
            className="border-border/80 w-full rounded-xl border shadow-sm"
          />
          <ol className="border-border/80 bg-card/40 w-full space-y-3 rounded-xl border p-4 text-left text-xs leading-relaxed">
            <li className="flex items-start gap-2.5">
              <span className="bg-muted text-foreground flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold">
                1
              </span>
              <span className="text-muted-foreground pt-0.5">
                Click <strong className="text-foreground font-medium">Find agent</strong> in the
                bottom-left of the sidebar to browse available agents across your machines.
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <span className="bg-muted text-foreground flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold">
                2
              </span>
              <span className="text-muted-foreground pt-0.5">
                Click the <strong className="text-foreground font-medium">star</strong> next to any
                agent to pin it to your sidebar.
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <span className="bg-muted text-foreground flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold">
                3
              </span>
              <span className="text-muted-foreground pt-0.5">
                Drag starred agents in the sidebar to arrange them in your preferred order.
              </span>
            </li>
          </ol>
        </div>
        <SidebarFindAgentArrow anchorRef={emptyGuideRef} />
      </main>
    );

  // The newest conversation is on its way in: an empty pane, not a new-chat screen that would flash.
  if (openingRecent)
    return (
      <main
        data-slot="app-chat"
        data-opening="true"
        aria-label="ADI chat"
        aria-busy="true"
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col"
      />
    );

  return (
    <main
      data-slot="app-chat"
      aria-label="ADI chat"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col"
    >
      <header className="flex min-w-0 shrink-0 items-center justify-between gap-3 border-b px-3 py-2 sm:px-4">
        <Button asChild variant="ghost" size="icon" className="shrink-0 md:hidden">
          <Link to="/interface" aria-label="Back to chats">
            <ArrowLeft aria-hidden="true" className="size-5" />
          </Link>
        </Button>
        {(active || selected) && (
          <AgentAvatar
            avatar={activeAgent?.avatar}
            source={active ? active.source : selected?.source}
            size="md"
          />
        )}
        <div className="min-w-0 flex-1">
          <ChatTitle
            key={selectionKey}
            title={title}
            conversation={active}
            onRename={renameChat}
            starred={conversation?.starred === true}
            onStar={starChat}
          />
          {active ? (
            <p className="text-muted-foreground mt-0.5 truncate text-xs">
              {active.agent}
              {active.source ? ` · ${active.source}` : ""}
            </p>
          ) : (
            selected && (
              <p className="text-muted-foreground mt-0.5 truncate text-xs">
                New thread{selected.source ? ` · ${selected.source}` : ""}
              </p>
            )
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {active && running && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Stop response"
              disabled={isStopping}
              disabledReason="The response is being stopped."
              onClick={() => {
                void stopResponse();
              }}
            >
              {isStopping ? (
                <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              ) : (
                <Square className="size-3 fill-current" aria-hidden="true" />
              )}
            </Button>
          )}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Refresh chat"
            disabled={isLoading}
            disabledReason="The chat is loading."
            onClick={retry}
          >
            <RefreshCw
              className={`size-3.5${isLoading ? " motion-safe:animate-spin" : ""}`}
              aria-hidden="true"
            />
          </Button>
          {active && (
            <Button asChild size="icon" variant="ghost" className="hidden md:inline-flex">
              <a
                href={appConversationHref(active)}
                target="_blank"
                rel="noreferrer"
                aria-label="Open in ADI"
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>
            </Button>
          )}
        </div>
      </header>

      {/* A refresh that fails over a loaded transcript goes to the event log; only a user's own action reports here. */}
      {(actionError || sendError) && (
        <p role="alert" className="text-destructive shrink-0 px-4 py-2 text-xs sm:px-5">
          {sendError || actionError}
        </p>
      )}

      {(active && snapshot) || (!active && pendingSend?.isNewThread) ? (
        <ChatThread
          key={selectionKey}
          label="Chat messages"
          aria-live="off"
          contentClassName="mx-auto w-full max-w-4xl"
        >
          {active && snapshot ? (
            <>
              {snapshot.total_turns > snapshot.turns.length && (
                <div key="earlier" className="flex justify-center">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={loadEarlier}
                    disabled={isLoadingEarlier}
                    disabledReason="Earlier messages are loading."
                  >
                    {isLoadingEarlier ? "Loading earlier messages…" : "Load earlier messages"}
                  </Button>
                </div>
              )}
              {appChatTranscriptEntries({
                conversation: active,
                snapshot,
                conversations,
                onOpenConversation: openConversation,
                onEditMessage: (turn) => {
                  void edit(turn);
                },
                editDisabledReason: isRewinding
                  ? "The chat is being reset to an earlier message."
                  : undefined,
                preferences,
              })}
              {pendingSend && !pendingSend.isNewThread && (
                <ChatMessage key="optimistic-reply" from="user">
                  <div className="min-w-0">
                    {pendingSend.text && (
                      <ChatMessageContent className="whitespace-normal">
                        <ChatMarkdown source={active.source}>{pendingSend.text}</ChatMarkdown>
                      </ChatMessageContent>
                    )}
                  </div>
                </ChatMessage>
              )}
              {ask && (
                <PendingQuestion
                  key={`${selectionKey}:${ask.id}`}
                  ask={ask}
                  onAnswer={submitAnswer}
                />
              )}
            </>
          ) : (
            pendingSend && (
              <>
                <ChatMessage key="optimistic-start-user" from="user">
                  <div className="min-w-0">
                    {pendingSend.text && (
                      <ChatMessageContent className="whitespace-normal">
                        <ChatMarkdown source={pendingSend.source}>{pendingSend.text}</ChatMarkdown>
                      </ChatMessageContent>
                    )}
                  </div>
                </ChatMessage>
                <ChatMessage
                  key="optimistic-start-assistant"
                  from="assistant"
                  className="w-full"
                  data-pending="true"
                >
                  <div className="text-muted-foreground flex items-center gap-2 text-xs">
                    <LoaderCircle
                      className="size-3.5 motion-safe:animate-spin"
                      aria-hidden="true"
                    />
                    Starting thread…
                  </div>
                </ChatMessage>
              </>
            )
          )}
        </ChatThread>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-y-auto px-6 py-8 text-center">
          {loading ? (
            <p role="status" className="text-muted-foreground text-sm">
              {active ? "Loading conversation…" : "Loading agents…"}
            </p>
          ) : active ? (
            <>
              {/* With no transcript to show, the failure is the content. */}
              <p className="text-muted-foreground text-sm">
                This conversation could not be loaded.
              </p>
              {conversationError && (
                <p role="alert" className="text-destructive max-w-md text-xs wrap-anywhere">
                  {conversationError}
                </p>
              )}
              <Button type="button" size="sm" variant="ghost" onClick={retry}>
                Retry
              </Button>
            </>
          ) : (
            <NewChatSetup />
          )}
        </div>
      )}

      <div
        ref={composerArea}
        className="mx-auto w-full max-w-4xl shrink-0 px-3 pb-3 pt-2 sm:px-4 sm:pb-4"
      >
        {(snapshot?.awaits ?? [])
          .filter((item) => Boolean(item.mcpAuth))
          .map((item) => (
            <PendingMcpAuth
              key={item.id}
              item={item}
              source={activeSource}
              cancelling={cancellingWaits.includes(item.id)}
              onCancel={() => {
                void cancelWaiting(item.id);
              }}
            />
          ))}
        <ChatWaitingStatus
          className="mb-2"
          items={(snapshot?.awaits ?? [])
            .filter((item) => !item.mcpAuth)
            .map((item) => {
              const formatted = formatAwait(item, activeSource);
              const { target } = formatted;
              return {
                id: formatted.id,
                label: formatted.label,
                summaryLabel: formatted.summaryLabel,
                detail: formatted.detail,
                meta: formatted.meta,
                ...(target
                  ? {
                      action: (
                        <button
                          type="button"
                          data-slot="chat-waiting-target"
                          className="bg-muted/60 hover:bg-muted text-foreground focus-visible:ring-ring/50 inline-flex items-center gap-1.5 rounded px-2 py-0.5 font-mono text-[11px] transition-colors outline-none focus-visible:ring-2"
                          onClick={() => openConversation(target)}
                        >
                          <Bot aria-hidden="true" className="size-3 shrink-0" />
                          <span>{target.agent}</span>
                          <span className="text-muted-foreground">{target.runId}</span>
                          <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
                        </button>
                      ),
                    }
                  : {}),
              };
            })}
          onCancel={(id) => {
            void cancelWaiting(id);
          }}
          cancellingIds={cancellingWaits}
        />
        {/* Only a server that batches its queue is said to: an older one still asks one message per turn. */}
        <ChatQueue
          count={queued.length}
          caption={snapshot?.caps.batches === true ? undefined : null}
          className="mb-2 max-h-52 overflow-y-auto"
        >
          {queued.map((turn, position) => (
            <ChatQueuedMessage
              key={`${selectionKey}:${turn.seq}`}
              data-queued="true"
              text={turn.text}
              label={turn.mode === "asap" ? "Queued · ASAP" : "Queued"}
              onCancel={() => cancelQueued(turn, position)}
              cancelling={isCancellingQueued(turn)}
            >
              <AppChatAttachments turn={turn} source={activeSource} />
            </ChatQueuedMessage>
          ))}
        </ChatQueue>
        {imageError && (
          <p role="alert" className="text-destructive mb-2 text-xs">
            {imageError}
          </p>
        )}
        <ChatComposer
          key={selectionKey}
          value={draft}
          onValueChange={setDraft}
          onSend={sendMessage}
          attachments={images}
          attachmentsBusy={images.some((image) => image.status === "uploading")}
          onFilesSelect={addImages}
          onAttachmentRemove={removeImage}
          disabled={Boolean(disabledReason) || voiceBusy}
          disabledReason={
            voiceBusy
              ? "Finish dictation before sending your message."
              : disabledReason || "The chat is unavailable."
          }
          placeholder={
            !active
              ? selected
                ? `Start a new thread with ${selected.displayName ?? selected.name}…`
                : "Start a new thread…"
              : running
                ? "Send a follow-up…"
                : "Write a message…"
          }
          sendLabel={!active ? "Start thread" : running ? "Queue message" : "Send message"}
        >
          <ChatMicrophone
            key={selectionKey}
            onText={appendDraft}
            disabledReason={disabledReason}
            onBusyChange={setVoiceBusy}
          />
        </ChatComposer>
      </div>
    </main>
  );
}
