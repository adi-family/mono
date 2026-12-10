import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Activity as ActivityIcon,
  Archive,
  ArrowUpRight,
  Bell,
  BookOpen,
  Bot,
  Check,
  ChevronDown,
  CircleCheck,
  CircleX,
  Flag,
  ListTree,
  Pencil,
  Play,
  RotateCcw,
  Square,
  Timer,
  Trash2,
  Workflow,
} from "lucide-react";
import {
  Button,
  ChatMessage,
  ChatMessageContent,
  ChatToolCall,
  ChatToolCode,
  ChatToolOutput,
  ChatTypingIndicator,
} from "@design-system/ui";
import {
  attachmentUrl,
  getSteps,
  sentWithPrevious,
  type AgentPeek,
  type AgentStep,
  type AgentTurn,
  type Conversation,
  type ConversationRef,
} from "../lib/app-chat";
import {
  activityStatus,
  platformNote,
  toolArguments,
  toolCode,
  toolDisplayName,
  toolSummary,
  transcriptParts,
  type EventStep,
  type PlatformNote,
} from "../lib/app-chat-transcript";
import { groupErrorCount } from "../lib/app-chat-activity";
import {
  eventDisplayMode,
  readChatPreferences,
  type ChatPreferences,
} from "../lib/chat-preferences";
import { ChatMarkdown } from "./ChatMarkdown";

export interface AppChatTranscriptProps {
  conversation: ConversationRef;
  snapshot: AgentPeek;
  conversations: Conversation[];
  onOpenConversation: (ref: ConversationRef) => void;
  /** Offers an edit button on sent messages; the handler resets the chat to that message. */
  onEditMessage?: (turn: AgentTurn) => void;
  /** Set while a reset is in flight, when no other message can be edited. */
  editDisabledReason?: string;
  /** Transcript compaction preferences; defaults to the browser's saved preferences. */
  preferences?: ChatPreferences;
}

type ActivityProps = Pick<
  AppChatTranscriptProps,
  "conversation" | "conversations" | "onOpenConversation"
> & { turn: number; stats?: AgentPeek["stats"]; preferences: ChatPreferences };
type ToolStep = Extract<AgentStep, { kind: "tool" }>;
type FoldedStep = Extract<AgentStep, { kind: "calls" }>;

function ToolArguments({ name: tool, input }: { name: string; input: string }) {
  const all = toolArguments(input);
  // A tool that runs a program shows it as highlighted code; what remains are its options.
  const program = toolCode(tool);
  const code = program ? all.find((arg) => arg.name === program.argument) : undefined;
  const args = code ? all.filter((arg) => arg !== code) : all;
  if (!all.length) return null;
  return (
    <>
      {program && code && <ChatToolCode language={program.language}>{code.value}</ChatToolCode>}
      {args.length > 0 && (
        <dl className={`space-y-2 px-3 py-2 text-xs${code ? " border-t" : ""}`}>
          {args.map(({ name, value }) => {
            const lengthy = value.length > 400 || value.split("\n").length > 12;
            return (
              <div key={name}>
                <dt className="text-muted-foreground mb-0.5">{name}</dt>
                <dd
                  tabIndex={lengthy ? 0 : undefined}
                  role={lengthy ? "region" : undefined}
                  aria-label={lengthy ? `${name} argument` : undefined}
                  className="focus-visible:ring-ring/50 m-0 max-h-64 overflow-auto overscroll-x-contain rounded-sm font-mono whitespace-pre-wrap outline-none focus-visible:ring-2 focus-visible:ring-inset wrap-anywhere"
                >
                  {value}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
    </>
  );
}

/**
 * A call is drawn as the call it was, whatever it ran. An agent it launched is not folded into it:
 * the platform records that as its own `agent.started` event step, drawn as a row right after.
 */
function ToolActivity({ step }: ActivityProps & { step: ToolStep }) {
  const details = (
    <>
      <ToolArguments name={step.name} input={step.input} />
      {step.output && <ChatToolOutput>{step.output}</ChatToolOutput>}
      {!step.output && step.status === "running" && (
        <p className="text-muted-foreground px-3 py-2 text-xs">Waiting for output…</p>
      )}
    </>
  );
  const summary = toolSummary(step.name, step.input);
  return (
    <ChatToolCall
      {...summary}
      status={activityStatus(step.status)}
      statusLabels={{ cancelled: "No result returned" }}
    >
      {details}
    </ChatToolCall>
  );
}

/** One read of a run's calls: the run they belong to, and the request that answered them. */
type LoadedSteps = { run: string; key: string; steps: AgentStep[] };

function FoldedActivity({ step, ...props }: ActivityProps & { step: FoldedStep }) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<LoadedSteps | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef<LoadedSteps | null>(null);
  const failed = useRef<{ key: string; attempt: number } | null>(null);
  const { agent, runId, source } = props.conversation;
  const { turn } = props;
  const { from, to, count, status } = step;
  // Where a run starts is what it is; its end, size and status move with every call while it is
  // being written. They say when to read it again, never that the calls on screen are another run's.
  const runKey = JSON.stringify([source ?? "", agent, runId, turn, from]);
  const requestKey = JSON.stringify([runKey, to, count, status]);

  useEffect(() => {
    if (!open) return;
    if (failed.current?.key === requestKey && failed.current.attempt === attempt) return;
    setError(null);
    // A settled run reads the same every time; one that is running is read again when reopened.
    if (status !== "running" && latest.current?.key === requestKey) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const steps = await getSteps({ agent, runId, source }, turn, from, to, controller.signal);
        if (controller.signal.aborted) return;
        failed.current = null;
        latest.current = { run: runKey, key: requestKey, steps };
        setLoaded(latest.current);
        // Schedule after completion so slow reads never overlap. A failure stops this loop.
        if (status === "running")
          timer = setTimeout(() => {
            void load();
          }, 1000);
      } catch {
        if (controller.signal.aborted) return;
        failed.current = { key: requestKey, attempt };
        setError(
          latest.current?.run === runKey
            ? "Could not refresh activity details."
            : "Could not load activity details.",
        );
      }
    }
    void load();
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [open, attempt, runKey, requestKey, agent, runId, source, turn, from, to, status]);

  // The calls of an earlier read stay up until the next one answers. Swapping them for a loading
  // line, or for a failure, would build every row again and close the ones the reader had opened.
  const rawSteps = loaded?.run === runKey ? loaded.steps : null;
  const steps = rawSteps
    ? rawSteps.filter((item) => {
        if (item.kind === "event")
          return eventDisplayMode(props.preferences, item.type) !== "hidden";
        if (item.kind === "tool")
          return eventDisplayMode(props.preferences, "tool.call") !== "hidden";
        if (item.kind === "thinking")
          return eventDisplayMode(props.preferences, "thinking") !== "hidden";
        return true;
      })
    : null;
  const tools = steps?.filter((item) => item.kind === "tool");
  const errorCount = tools
    ? tools.filter((item) => item.status === "error").length
    : groupErrorCount(props.stats, turn, from, to);
  const groupStatus = errorCount && status !== "running" ? "error" : activityStatus(status);
  const names = [...new Set(step.tools.map(toolDisplayName))].join(", ");
  const actionCount = steps ? steps.length : step.count;
  const countLabel = `${actionCount} ${actionCount === 1 ? "action" : "actions"}`;
  const title = [countLabel, names].filter(Boolean).join(" · ");
  return (
    <ChatToolCall
      title={title}
      kind="actions"
      status={groupStatus}
      group={{ errorCount }}
      statusLabels={{ cancelled: "No result returned" }}
      open={open}
      onOpenChange={setOpen}
      className="border-border border-l-2 pl-3"
    >
      <div className="space-y-1 px-3 py-2">
        {/* Keyed by a call's place in the turn, so a refresh updates the rows already drawn. */}
        {steps?.map((item, index) => (
          <Activity key={from + index} {...props} step={item} />
        ))}
        {error ? (
          <p className="text-muted-foreground text-xs" role="alert">
            {error}{" "}
            <button
              type="button"
              onClick={() => setAttempt((value) => value + 1)}
              className="text-foreground focus-visible:ring-ring/50 rounded-sm underline underline-offset-2 outline-none focus-visible:ring-2"
            >
              Retry
            </button>
          </p>
        ) : !steps ? (
          <p className="text-muted-foreground text-xs" role="status">
            Loading activity…
          </p>
        ) : (
          !steps.length && (
            <p className="text-muted-foreground text-xs">No activity details available.</p>
          )
        )}
      </div>
    </ChatToolCall>
  );
}

function metaString(meta: Record<string, unknown> | undefined, key: string): string | null {
  const value = meta?.[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function formatUnixTime(unix: number): string {
  const d = new Date(unix * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function EventRow({
  step,
  conversation,
  onOpenConversation,
  inline = false,
}: {
  step: EventStep;
  conversation: ConversationRef;
  onOpenConversation: (ref: ConversationRef) => void;
  /** True when rendered inside an expanded compacted actions group (matches tool call rows without a left rule). */
  inline?: boolean;
}) {
  const meta = step.metadata;
  const iconClass = "text-muted-foreground size-3.5 shrink-0";
  let icon = <ActivityIcon aria-hidden="true" className={iconClass} />;
  let detail: string | null = null;
  let targetRef: ConversationRef | null = null;

  switch (step.type) {
    case "turn.started": {
      icon = <Play aria-hidden="true" className={iconClass} />;
      const unix = typeof meta?.unix === "number" ? meta.unix : null;
      detail = unix !== null ? formatUnixTime(unix) : metaString(meta, "at");
      break;
    }
    case "agent.started": {
      icon = <Bot aria-hidden="true" className={iconClass} />;
      const agent = metaString(meta, "agent");
      const runId = metaString(meta, "run_id");
      detail = runId ?? metaString(meta, "session");
      if (agent && runId) {
        targetRef = {
          agent,
          runId,
          ...(conversation.source ? { source: conversation.source } : {}),
        };
      }
      break;
    }
    case "agent.created":
    case "agent.updated":
      icon = <Bot aria-hidden="true" className={iconClass} />;
      break;
    case "agent.stopped":
      icon = <Square aria-hidden="true" className={iconClass} />;
      break;
    case "agent.deleted":
      icon = <Trash2 aria-hidden="true" className={iconClass} />;
      break;
    case "await.registered":
      icon = <Timer aria-hidden="true" className={iconClass} />;
      detail = metaString(meta, "id");
      break;
    case "workflow.started":
    case "workflow.created":
    case "workflow.enabled":
    case "workflow.disabled":
      icon = <Workflow aria-hidden="true" className={iconClass} />;
      detail = metaString(meta, "run_key");
      break;
    case "task.created":
    case "task.updated":
    case "task.completed":
    case "task.gave_up":
    case "task.archived":
    case "task.reopened":
    case "task.deleted": {
      const TaskIcon =
        step.type === "task.completed"
          ? CircleCheck
          : step.type === "task.gave_up"
            ? CircleX
            : step.type === "task.archived"
              ? Archive
              : step.type === "task.reopened"
                ? RotateCcw
                : step.type === "task.deleted"
                  ? Trash2
                  : ListTree;
      icon = <TaskIcon aria-hidden="true" className={iconClass} />;
      detail = metaString(meta, "id");
      break;
    }
    case "knowledge.created":
    case "knowledge.updated":
    case "knowledge.base_created":
      icon = <BookOpen aria-hidden="true" className={iconClass} />;
      detail = metaString(meta, "id") ?? metaString(meta, "base");
      break;
    case "knowledge.deleted":
    case "knowledge.base_deleted":
      icon = <Trash2 aria-hidden="true" className={iconClass} />;
      detail = metaString(meta, "id") ?? metaString(meta, "base");
      break;
  }

  const content = (
    <>
      {icon}
      <span className="truncate">{step.name}</span>
      {detail && (
        <span className="text-muted-foreground ml-auto shrink-0 pl-3 font-mono text-[11px]">
          {detail}
        </span>
      )}
      {targetRef && <ArrowUpRight aria-hidden="true" className={iconClass} />}
    </>
  );

  const baseClass = inline
    ? "text-muted-foreground flex w-full min-w-0 items-center gap-1.5 py-1 text-xs leading-5"
    : "border-border text-muted-foreground flex w-full items-center gap-2 border-l-2 py-1 pl-3 pr-2 text-xs";

  if (targetRef) {
    const ref = targetRef;
    return (
      <button
        type="button"
        data-slot="app-chat-event"
        data-type={step.type}
        className={`${baseClass} ${inline ? "hover:text-foreground rounded-sm" : "hover:bg-muted/50 hover:text-foreground rounded-r"} focus-visible:ring-ring/50 text-left transition-colors outline-none focus-visible:ring-2`}
        onClick={() => onOpenConversation(ref)}
      >
        {content}
      </button>
    );
  }

  return (
    <div data-slot="app-chat-event" data-type={step.type} className={baseClass}>
      {content}
    </div>
  );
}

function Activity({ step, ...props }: ActivityProps & { step: AgentStep }) {
  switch (step.kind) {
    case "tool":
      return <ToolActivity {...props} step={step} />;
    case "thinking":
      return (
        <ChatToolCall title="Thinking">
          <ChatToolOutput label="Thinking">{step.text}</ChatToolOutput>
        </ChatToolCall>
      );
    case "event":
      return (
        <EventRow
          step={step}
          conversation={props.conversation}
          onOpenConversation={props.onOpenConversation}
          inline
        />
      );
    case "calls":
      return <FoldedActivity {...props} step={step} />;
    default:
      return null;
  }
}

export function AppChatAttachments({ turn, source }: { turn: AgentTurn; source?: string }) {
  if (!turn.images.length) return null;
  return (
    <ul aria-label="Attachments" className="text-muted-foreground mt-2 space-y-1 text-xs">
      {turn.images.map((image) => (
        <li key={image.id} className="wrap-anywhere">
          <a
            href={attachmentUrl(image.id, source)}
            target="_blank"
            rel="noreferrer"
            className="focus-visible:ring-ring inline-block rounded-md outline-none focus-visible:ring-2"
          >
            {["image/png", "image/jpeg", "image/webp", "image/gif"].includes(image.media_type) ? (
              <img
                src={attachmentUrl(image.id, source)}
                alt={image.name || "Attached image"}
                loading="lazy"
                className="max-h-48 max-w-full rounded-md object-contain"
              />
            ) : (
              image.name || "Attached file"
            )}
          </a>
        </li>
      ))}
    </ul>
  );
}

function PlatformNoteRow({
  note,
  turn,
  source,
  compact = true,
  onOpenConversation,
}: {
  note: PlatformNote;
  turn: AgentTurn;
  source?: string;
  compact?: boolean;
  onOpenConversation: (ref: ConversationRef) => void;
}) {
  const iconClass = "size-3.5 shrink-0";
  const icon =
    note.kind === "await-woken" ? (
      <Bell aria-hidden="true" className={iconClass} />
    ) : note.kind === "ask-answered" ? (
      <Check aria-hidden="true" className={iconClass} />
    ) : (
      <Flag aria-hidden="true" className={iconClass} />
    );

  const wake = note.wake;
  const formattedPayload = wake?.payloadJson
    ? JSON.stringify(wake.payloadJson, null, 2)
    : (wake?.payload ?? null);
  const hasBody = Boolean(turn.text.trim()) || turn.images.length > 0;

  const header = (
    <>
      {icon}
      <span className="shrink-0 font-medium">{note.label}</span>
      {note.code && (
        <code className="text-foreground/80 min-w-0 shrink truncate font-mono text-[11px]">
          {note.code}
        </code>
      )}
      {note.qualifier && <span className="shrink-0">· {note.qualifier}</span>}
      {note.preview && <span className="min-w-0 flex-1 truncate opacity-80">· {note.preview}</span>}
      {note.id && (
        <span
          className={
            note.preview
              ? "shrink-0 pl-2 font-mono text-[11px]"
              : "ml-auto shrink-0 pl-2 font-mono text-[11px]"
          }
        >
          {note.id}
        </span>
      )}
    </>
  );

  if (!hasBody) {
    return (
      <div
        data-slot="app-chat-note"
        data-kind={note.kind}
        className="text-muted-foreground bg-foreground/5 flex w-full min-w-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-xs"
      >
        {header}
      </div>
    );
  }

  return (
    <details
      data-slot="app-chat-note"
      data-kind={note.kind}
      open={!compact || undefined}
      className="group/note bg-foreground/5 w-full min-w-0 rounded-md text-xs"
    >
      <summary className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex min-w-0 cursor-pointer list-none items-center gap-1.5 rounded-md px-3 py-1.5 outline-none focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
        {header}
        <ChevronDown
          aria-hidden="true"
          className={`${!note.preview && !note.id ? "ml-auto " : ""}size-3 shrink-0 opacity-60 transition-transform group-open/note:rotate-180`}
        />
      </summary>
      <div
        data-slot="app-chat-note-body"
        className="border-border/60 text-muted-foreground space-y-2.5 border-t px-3 py-2.5 text-xs"
      >
        {wake ? (
          <>
            {wake.explainHeadline && <p className="leading-relaxed">{wake.headline}</p>}
            {(note.targetRef || note.runMeta) && (
              <div className="flex flex-wrap items-center gap-2">
                {note.targetRef && (
                  <button
                    type="button"
                    data-slot="app-chat-note-target"
                    className="bg-muted/60 hover:bg-muted text-foreground focus-visible:ring-ring/50 inline-flex items-center gap-1.5 rounded px-2 py-0.5 font-mono text-[11px] transition-colors outline-none focus-visible:ring-2"
                    onClick={() => onOpenConversation(note.targetRef!)}
                  >
                    <Bot aria-hidden="true" className="size-3 shrink-0" />
                    <span>{note.targetRef.agent}</span>
                    <span className="text-muted-foreground">{note.targetRef.runId}</span>
                    <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
                  </button>
                )}
                {note.runMeta && <span className="text-[11px]">{note.runMeta}</span>}
              </div>
            )}
            {note.resultHead && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium">Result</div>
                <div className="bg-muted/20 text-foreground/90 rounded-md border px-3 py-2">
                  <ChatMarkdown source={source}>{note.resultHead}</ChatMarkdown>
                </div>
              </div>
            )}
            {wake.note && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium">Note</div>
                <ChatMarkdown source={source}>{wake.note}</ChatMarkdown>
              </div>
            )}
            {formattedPayload &&
              (note.resultHead ? (
                <details className="group/payload">
                  <summary className="hover:text-foreground focus-visible:ring-ring/50 inline-flex cursor-pointer list-none items-center gap-1 rounded py-0.5 text-[11px] font-medium outline-none focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
                    <span>Event payload</span>
                    <ChevronDown
                      aria-hidden="true"
                      className="size-3 opacity-60 transition-transform group-open/payload:rotate-180"
                    />
                  </summary>
                  <div className="mt-1 overflow-hidden rounded-md border">
                    <ChatToolOutput label="Event payload">{formattedPayload}</ChatToolOutput>
                  </div>
                </details>
              ) : (
                <div className="space-y-1">
                  <div className="text-[11px] font-medium">Event payload</div>
                  <div className="overflow-hidden rounded-md border">
                    <ChatToolOutput label="Event payload">{formattedPayload}</ChatToolOutput>
                  </div>
                </div>
              ))}
            {wake.checkOutput && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium">{wake.checkOutputLabel}</div>
                <div className="overflow-hidden rounded-md border">
                  <ChatToolOutput label={wake.checkOutputLabel}>{wake.checkOutput}</ChatToolOutput>
                </div>
              </div>
            )}
          </>
        ) : (
          turn.text && <ChatMarkdown source={source}>{turn.text}</ChatMarkdown>
        )}
        <AppChatAttachments turn={turn} source={source} />
      </div>
    </details>
  );
}

/** Pass these entries directly to ChatThread to let it control message direction. */
export function appChatTranscriptEntries({
  conversation,
  snapshot,
  conversations,
  onOpenConversation,
  onEditMessage,
  editDisabledReason,
  preferences,
}: AppChatTranscriptProps): ReactNode[] {
  const prefs = preferences ?? readChatPreferences();
  const entries: ReactNode[] = [];
  // An answer in flight belongs to the newest message, so nothing can be cut out from under it.
  const editable =
    onEditMessage &&
    snapshot.caps.rewind === true &&
    !snapshot.running &&
    !snapshot.turns.some((turn) => turn.pending);
  snapshot.turns.forEach((turn, index) => {
    if (turn.queued) return;
    const key = JSON.stringify([conversation.agent, conversation.runId, turn.seq]);
    if (turn.role === "user") {
      const note = platformNote(turn, conversation.source);
      if (note) {
        entries.push(
          <ChatMessage
            key={key}
            from="system"
            className="w-full justify-start self-start"
            data-queued={turn.queued || undefined}
          >
            <PlatformNoteRow
              key={`${key}:${prefs.compactPlatformNotes ? "compact" : "expanded"}`}
              note={note}
              turn={turn}
              source={conversation.source}
              compact={prefs.compactPlatformNotes}
              onOpenConversation={onOpenConversation}
            />
          </ChatMessage>,
        );
        return;
      }
      entries.push(
        <ChatMessage key={key} from="user" data-queued={turn.queued || undefined}>
          <div className="min-w-0">
            {turn.text && (
              <ChatMessageContent className="whitespace-normal">
                <ChatMarkdown source={conversation.source}>{turn.text}</ChatMarkdown>
              </ChatMessageContent>
            )}
            <AppChatAttachments turn={turn} source={conversation.source} />
          </div>
          {/* Messages sent as one batch reached the agent as one message: only the first can be cut back to. */}
          {editable && !sentWithPrevious(snapshot.turns, index) && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Edit message"
              title="Edit message"
              data-slot="chat-message-edit"
              className="text-muted-foreground shrink-0 self-end opacity-0 transition-opacity group-focus-within/chat-message:opacity-100 group-hover/chat-message:opacity-100 pointer-coarse:opacity-100"
              disabled={Boolean(editDisabledReason)}
              disabledReason={editDisabledReason ?? ""}
              onClick={() => onEditMessage(turn)}
            >
              <Pencil aria-hidden="true" className="size-3.5" />
            </Button>
          )}
        </ChatMessage>,
      );
      return;
    }
    const parts = transcriptParts(turn, (eventType) => eventDisplayMode(prefs, eventType));
    if (!parts.length && !turn.pending && !turn.images.length) return;
    entries.push(
      <ChatMessage
        key={key}
        from="assistant"
        className="w-full"
        data-pending={turn.pending || undefined}
      >
        <div className="min-w-0 flex-1 space-y-3">
          {parts.map((part) =>
            part.kind === "message" ? (
              <ChatMessageContent key={part.key} className="whitespace-normal">
                <ChatMarkdown source={conversation.source}>{part.text}</ChatMarkdown>
              </ChatMessageContent>
            ) : part.kind === "event" ? (
              <EventRow
                key={part.key}
                step={part.step}
                conversation={conversation}
                onOpenConversation={onOpenConversation}
              />
            ) : (
              <div key={part.key} className="min-w-0">
                {part.steps.map(({ step, index }) => (
                  <Activity
                    key={index}
                    conversation={conversation}
                    conversations={conversations}
                    onOpenConversation={onOpenConversation}
                    turn={turn.seq}
                    stats={snapshot.stats}
                    preferences={prefs}
                    step={step}
                  />
                ))}
              </div>
            ),
          )}
          <AppChatAttachments turn={turn} source={conversation.source} />
          {turn.pending && <ChatTypingIndicator label="Agent is responding" />}
        </div>
      </ChatMessage>,
    );
  });
  if (!entries.length && !snapshot.turns.some((turn) => turn.queued))
    entries.push(
      <ChatMessage key="empty" from={snapshot.output ? "assistant" : "system"} className="w-full">
        {snapshot.output ? (
          <ChatToolOutput label="Agent output">{snapshot.output}</ChatToolOutput>
        ) : (
          <ChatMessageContent>
            {snapshot.running ? "Working…" : "No messages yet."}
          </ChatMessageContent>
        )}
      </ChatMessage>,
    );
  return entries;
}

export function AppChatTranscript(props: AppChatTranscriptProps) {
  return appChatTranscriptEntries(props);
}
