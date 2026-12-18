import { ArrowUpRight, Bell, Bot, Check, ChevronDown, Flag } from "lucide-react";

import { ChatToolOutput } from "@design-system/ui";

import type { AgentTurn, ConversationRef } from "../../lib/app-chat";
import type { PlatformNote } from "../../lib/app-chat-transcript";
import { ChatMarkdown } from "../ChatMarkdown";
import { AppChatAttachments } from "./AppChatAttachments";

export function PlatformNoteRow({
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
