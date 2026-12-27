import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  MoreHorizontal,
  Network,
  Pencil,
  Plus,
  Sparkles,
  Tag,
  Trash2,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { ChatMarkdown } from "../ChatMarkdown";
import { copyAdiRef, formatAdiRef, type KnowledgeAdiRef } from "../../lib/adi-refs";
import { sourceName } from "../../lib/app-chat-sources";
import { copyText } from "../../lib/copy-text";
import {
  formatKnowledgeAge,
  formatKnowledgeTimestamp,
  isHttpUrl,
  type KnowledgeBaseDto,
  type KnowledgeNoteDto,
} from "../../lib/knowledge";
import type { SimilarityScope } from "../../lib/knowledge-similarity";
import { KnowledgeNoteActivityFeed } from "./KnowledgeNoteActivityFeed";
import { ScopeIcon } from "./ScopeIcon";
import { SimilarNotesSection } from "./SimilarNotesSection";

export function KnowledgeNoteDetail({
  source,
  multiSource = false,
  mobileVisible,
  selectedNote,
  noteBase,
  activeBase,
  baseById,
  isGlobalSearch,
  similarityScope,
  busy,
  labelForBase,
  onChangeSimilarityScope,
  onBackToNotes,
  onOpenBase,
  onOpenSimilarity,
  onReembed,
  onEditNote,
  onDeleteNote,
  onNewNote,
}: {
  source?: string;
  multiSource?: boolean;
  mobileVisible: boolean;
  selectedNote: KnowledgeNoteDto | null;
  noteBase: KnowledgeBaseDto | null;
  activeBase: KnowledgeBaseDto | null;
  baseById: ReadonlyMap<string, KnowledgeBaseDto>;
  isGlobalSearch: boolean;
  similarityScope: SimilarityScope;
  busy: boolean;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onChangeSimilarityScope: (next: SimilarityScope) => void;
  onBackToNotes: () => void;
  onOpenBase: (source: string | undefined, baseId: string, noteId?: string) => void;
  onOpenSimilarity: () => void;
  onReembed: (base: KnowledgeBaseDto) => void;
  onEditNote: (note: KnowledgeNoteDto) => void;
  onDeleteNote: (note: KnowledgeNoteDto) => void;
  onNewNote: (base: KnowledgeBaseDto) => void;
}) {
  const [noteMenuOpen, setNoteMenuOpen] = useState(false);
  const [copiedNoteId, setCopiedNoteId] = useState(false);
  const noteMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setNoteMenuOpen(false);
    setCopiedNoteId(false);
  }, [selectedNote?.base, selectedNote?.id]);

  useEffect(() => {
    if (!noteMenuOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !noteMenuRef.current?.contains(event.target)) {
        setNoteMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setNoteMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [noteMenuOpen]);

  const noteRef: KnowledgeAdiRef | null = selectedNote
    ? {
        kind: "knowledge",
        base: selectedNote.base,
        noteId: selectedNote.id,
        ...(source ? { source } : {}),
        ...(selectedNote.title ? { label: selectedNote.title } : {}),
      }
    : null;

  async function handleCopy(text: string) {
    const ok = await copyText(text);
    if (ok) {
      setCopiedNoteId(true);
      window.setTimeout(() => setCopiedNoteId(false), 1800);
    }
  }

  async function handleCopyRef() {
    if (!noteRef) return;
    const ok = await copyAdiRef(noteRef);
    if (ok) {
      setCopiedNoteId(true);
      window.setTimeout(() => setCopiedNoteId(false), 1800);
    }
  }

  return (
    <article
      data-region="note-view"
      aria-label="Note"
      className={cn(
        "min-h-0 min-w-0 flex-[3] flex-col overflow-y-auto px-6 py-6 lg:flex lg:px-8",
        mobileVisible ? "flex" : "hidden lg:flex",
      )}
    >
      {selectedNote ? (
        <div className="flex flex-col gap-5">
          {/* Top breadcrumb + actions */}
          <div className="text-muted-foreground flex items-center gap-2 text-[13px]">
            <button
              type="button"
              aria-label="Back to notes list"
              onClick={onBackToNotes}
              className="hover:bg-muted/60 hover:text-foreground inline-flex size-7 items-center justify-center rounded-md lg:hidden"
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
            </button>
            {noteBase ? (
              <button
                type="button"
                onClick={() => onOpenBase(noteBase.node, noteBase.id, selectedNote.id)}
                className="hover:text-foreground max-w-52 truncate transition-colors"
              >
                {labelForBase(noteBase, selectedNote.base)}
              </button>
            ) : (
              <span className="truncate">{selectedNote.base}</span>
            )}
            <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
            <span className="truncate font-mono text-xs">{selectedNote.id}</span>

            <div className="ml-auto flex shrink-0 items-center gap-1">
              {noteRef && (
                <button
                  type="button"
                  aria-label="Copy knowledge reference"
                  title={
                    copiedNoteId
                      ? "Copied reference"
                      : `Copy knowledge reference: ${formatAdiRef(noteRef)}`
                  }
                  data-slot="knowledge-copy-ref"
                  onClick={() => void handleCopyRef()}
                  className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-8 items-center justify-center rounded-md transition-colors"
                >
                  {copiedNoteId ? (
                    <Check
                      aria-hidden="true"
                      strokeWidth={1.8}
                      className="size-4 text-emerald-500"
                    />
                  ) : (
                    <Copy aria-hidden="true" strokeWidth={1.8} className="size-4" />
                  )}
                </button>
              )}
              <button
                type="button"
                aria-label="Edit note"
                title="Edit note"
                data-slot="knowledge-edit-note"
                onClick={() => onEditNote(selectedNote)}
                className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-8 items-center justify-center rounded-md transition-colors"
              >
                <Pencil aria-hidden="true" strokeWidth={1.8} className="size-4" />
              </button>
              <div ref={noteMenuRef} className="relative">
                <button
                  type="button"
                  aria-label="More actions"
                  aria-haspopup="menu"
                  aria-expanded={noteMenuOpen}
                  onClick={() => setNoteMenuOpen((open) => !open)}
                  className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-8 items-center justify-center rounded-md transition-colors"
                >
                  <MoreHorizontal aria-hidden="true" className="size-4" />
                </button>
                {noteMenuOpen && (
                  <div
                    role="menu"
                    className="bg-popover text-popover-foreground border-border absolute right-0 z-30 mt-1 w-48 rounded-md border p-1 shadow-md"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setNoteMenuOpen(false);
                        void handleCopyRef();
                      }}
                      className="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                    >
                      {copiedNoteId ? (
                        <Check aria-hidden="true" className="size-3.5 text-emerald-500" />
                      ) : (
                        <Copy aria-hidden="true" className="size-3.5" />
                      )}
                      Copy note reference
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setNoteMenuOpen(false);
                        void handleCopy(selectedNote.id);
                      }}
                      className="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                    >
                      <Copy aria-hidden="true" className="size-3.5 opacity-60" />
                      Copy note ID
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setNoteMenuOpen(false);
                        void handleCopy(`${selectedNote.base}/${selectedNote.id}`);
                      }}
                      className="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                    >
                      <Copy aria-hidden="true" className="size-3.5" />
                      Copy base / ID
                    </button>
                    <div role="separator" className="bg-border my-1 h-px" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setNoteMenuOpen(false);
                        onDeleteNote(selectedNote);
                      }}
                      className="text-destructive hover:bg-destructive/10 flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                      Delete note
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Note Title */}
          <h2 className="text-2xl leading-snug font-semibold tracking-tight">
            {selectedNote.title || selectedNote.id}
          </h2>

          {/* Metadata row */}
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
            {multiSource && (
              <span
                data-slot="knowledge-detail-source"
                className="inline-flex items-center gap-1.5"
              >
                <Network aria-hidden="true" strokeWidth={1.5} className="size-3.5 shrink-0" />
                {sourceName(source)}
              </span>
            )}
            <span className="inline-flex items-center gap-1.5 font-mono text-xs">
              <ScopeIcon level={noteBase?.level ?? "global"} className="size-3.5 shrink-0" />
              {selectedNote.base}
            </span>
            <span
              className="inline-flex items-center gap-1.5"
              title={formatKnowledgeTimestamp(selectedNote.updated_at || selectedNote.created_at)}
            >
              <Clock aria-hidden="true" strokeWidth={1.8} className="size-3.5 shrink-0" />
              {(() => {
                const age = formatKnowledgeAge(selectedNote.updated_at || selectedNote.created_at);
                return age === "now" ? "Updated just now" : `Updated ${age} ago`;
              })()}
            </span>
            {selectedNote.source &&
              (isHttpUrl(selectedNote.source) ? (
                <a
                  href={selectedNote.source}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:text-foreground inline-flex max-w-xs items-center gap-1.5 truncate underline underline-offset-3"
                >
                  <ExternalLink aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="truncate">{selectedNote.source}</span>
                </a>
              ) : (
                <span className="inline-flex max-w-xs items-center gap-1.5 truncate font-mono text-xs">
                  <ExternalLink aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="truncate">{selectedNote.source}</span>
                </span>
              ))}
            <span
              title={
                selectedNote.embedded
                  ? `Embedded (${selectedNote.chunks} ${selectedNote.chunks === 1 ? "chunk" : "chunks"}${selectedNote.model ? ` · ${selectedNote.model}` : ""})`
                  : "Not embedded yet — searchable by words only"
              }
              className={cn(
                "inline-flex items-center gap-1.5 text-xs",
                selectedNote.embedded ? "text-muted-foreground" : "text-warning",
              )}
            >
              <Sparkles aria-hidden="true" className="size-3.5 shrink-0" />
              {selectedNote.embedded ? "Embedded" : "Not embedded"}
            </span>
          </div>

          {/* Tags */}
          {(selectedNote.tags ?? []).length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Tag aria-hidden="true" className="text-muted-foreground mr-0.5 size-3.5" />
              {(selectedNote.tags ?? []).map((tag) => (
                <span
                  key={tag}
                  className="bg-muted text-muted-foreground rounded-md px-2 py-0.5 font-mono text-xs"
                >
                  {tag}
                </span>
              ))}
            </div>
          )}

          <div className="bg-border h-px" />

          {/* Note Body */}
          <div className="text-foreground/90 max-w-[680px] text-[15px] leading-relaxed">
            {selectedNote.body.trim() ? (
              <ChatMarkdown source={source}>{selectedNote.body}</ChatMarkdown>
            ) : (
              <p className="text-muted-foreground italic">This note has no body.</p>
            )}
          </div>

          <div className="bg-border mt-2 h-px max-w-[680px]" />

          {/* Embedding-based similar notes */}
          <SimilarNotesSection
            source={source}
            note={selectedNote}
            noteBase={noteBase}
            baseById={baseById}
            scope={similarityScope}
            busy={busy}
            labelForBase={labelForBase}
            onChangeScope={onChangeSimilarityScope}
            onOpenNote={(baseId, noteId) => onOpenBase(source, baseId, noteId)}
            onOpenSimilarity={onOpenSimilarity}
            onReembed={onReembed}
          />

          {noteRef && (
            <>
              <div className="bg-border mt-2 h-px max-w-[680px]" />
              <KnowledgeNoteActivityFeed
                note={selectedNote}
                noteBase={noteBase}
                noteRef={noteRef}
                source={source}
              />
            </>
          )}
        </div>
      ) : (
        <div className="text-muted-foreground flex flex-1 flex-col items-start justify-center gap-3 p-4">
          <p className="text-foreground text-lg font-medium">No note selected</p>
          <p className="max-w-md text-sm leading-relaxed">
            {activeBase
              ? activeBase.level === "agent"
                ? "This agent has no notes yet. Add one, or let the agent write its own while it works."
                : "Pick a note from the list, or add a new note to this knowledge base."
              : "Select a knowledge base or search across all bases."}
          </p>
          {activeBase && !isGlobalSearch && (
            <Button type="button" size="sm" onClick={() => onNewNote(activeBase)}>
              <Plus aria-hidden="true" className="size-3.5" />
              New note
            </Button>
          )}
        </div>
      )}
    </article>
  );
}
