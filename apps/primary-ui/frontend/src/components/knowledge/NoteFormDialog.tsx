import { useEffect, useRef } from "react";
import { useForm, useWatch } from "react-hook-form";
import { Button } from "@design-system/ui";

import { smartPasteAdiTextIntoTextarea } from "../../lib/adi-refs";
import {
  parseTagInput,
  type EditKnowledgeNoteInput,
  type KnowledgeBaseDto,
  type KnowledgeNoteDto,
  type NewKnowledgeNoteInput,
} from "../../lib/knowledge";
import type { SimilarityScope } from "../../lib/knowledge-similarity";
import { AuthoringSimilarNotes } from "./AuthoringSimilarNotes";

interface NoteFormValues {
  title: string;
  body: string;
  tags: string;
  source: string;
}

export function NoteFormDialog({
  source,
  mode,
  baseId,
  baseLabel,
  baseById,
  labelForBase,
  similarityScope,
  onChangeSimilarityScope,
  onOpenExistingNote,
  note,
  busy,
  error,
  onCreate,
  onEdit,
  onClose,
}: {
  source?: string;
  mode: "create" | "edit";
  baseId: string;
  baseLabel: string;
  baseById: ReadonlyMap<string, KnowledgeBaseDto>;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  similarityScope: SimilarityScope;
  onChangeSimilarityScope: (next: SimilarityScope) => void;
  onOpenExistingNote?: (baseId: string, noteId: string) => void;
  note?: KnowledgeNoteDto;
  busy: boolean;
  error?: string | null;
  onCreate: (input: NewKnowledgeNoteInput) => Promise<boolean>;
  onEdit: (input: EditKnowledgeNoteInput) => Promise<boolean>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const {
    control,
    register,
    handleSubmit,
    setError,
    setValue,
    formState: { errors },
  } = useForm<NoteFormValues>({
    defaultValues:
      mode === "edit" && note
        ? {
            title: note.title,
            body: note.body,
            tags: (note.tags ?? []).join(", "),
            source: note.source ?? "",
          }
        : {
            title: "",
            body: "",
            tags: "",
            source: "",
          },
  });

  useEffect(() => {
    const dialog = ref.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const watchedTitle = useWatch({ control, name: "title" }) ?? "";
  const watchedBody = useWatch({ control, name: "body" }) ?? "";
  const watchedTags = useWatch({ control, name: "tags" }) ?? "";

  const heading = mode === "edit" ? `Edit note` : `New note in ${baseLabel}`;

  const onSubmit = handleSubmit(async (values) => {
    const title = values.title.trim();
    const body = values.body.trimEnd();
    if (!title && !body.trim()) {
      setError("title", { message: "Add a title or a body." });
      return;
    }
    const tags = parseTagInput(values.tags);
    const source = values.source.trim();
    const ok =
      mode === "edit" && note
        ? await onEdit({
            base: baseId,
            id: note.id,
            title,
            body,
            tags,
            source,
          })
        : await onCreate({
            base: baseId,
            title,
            body,
            tags,
            source: source || undefined,
          });
    if (ok) onClose();
  });

  const inputClass =
    "border-input bg-background focus-visible:ring-ring/50 w-full rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2";

  return (
    <dialog
      ref={ref}
      data-slot="knowledge-note-dialog"
      aria-label={heading}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 max-h-[90dvh] w-[calc(100vw-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border p-6 shadow-xl backdrop:bg-black/50"
    >
      <div className="mb-4">
        <h2 className="text-lg font-semibold">{heading}</h2>
        <p className="text-muted-foreground mt-0.5 font-mono text-xs">
          {baseId}
          {mode === "edit" && note ? ` · ${note.id}` : ""}
        </p>
      </div>
      <form onSubmit={onSubmit} className="space-y-4">
        <label className="block space-y-1.5 text-xs">
          <span className="text-muted-foreground font-medium">Title</span>
          <input
            autoFocus
            type="text"
            placeholder="Short, descriptive title"
            className={inputClass}
            {...register("title")}
          />
          {errors.title && (
            <span role="alert" className="text-destructive block text-xs">
              {errors.title.message}
            </span>
          )}
        </label>

        <label className="block space-y-1.5 text-xs">
          <span className="text-muted-foreground font-medium">Body</span>
          <textarea
            rows={10}
            placeholder="Write the note in Markdown (paste ADI links to insert [[adi:...]] refs)…"
            className={`${inputClass} resize-y font-mono text-[13px] leading-relaxed`}
            {...register("body")}
            onPaste={(event) => {
              const next = smartPasteAdiTextIntoTextarea(event.clipboardData, event.currentTarget);
              if (next !== null) {
                event.preventDefault();
                setValue("body", next, { shouldDirty: true });
              }
            }}
          />
        </label>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1.5 text-xs">
            <span className="text-muted-foreground font-medium">Tags</span>
            <input
              type="text"
              placeholder="ops, billing, runbook"
              className={`${inputClass} font-mono`}
              {...register("tags")}
            />
          </label>
          <label className="block space-y-1.5 text-xs">
            <span className="text-muted-foreground font-medium">Source</span>
            <input
              type="text"
              placeholder="URL, file path, or run id (optional)"
              className={`${inputClass} font-mono`}
              {...register("source")}
            />
          </label>
        </div>

        <AuthoringSimilarNotes
          source={source}
          baseId={baseId}
          editingNote={mode === "edit" ? note : undefined}
          title={watchedTitle}
          body={watchedBody}
          tags={watchedTags}
          scope={similarityScope}
          busy={busy}
          baseById={baseById}
          labelForBase={labelForBase}
          onChangeScope={onChangeSimilarityScope}
          onOpenExistingNote={
            onOpenExistingNote
              ? (targetBaseId, targetNoteId) => {
                  onClose();
                  onOpenExistingNote(targetBaseId, targetNoteId);
                }
              : undefined
          }
        />

        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            disabledReason="Wait for the note to finish saving."
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={busy}
            disabledReason="Saving the note."
            data-slot="knowledge-note-submit"
          >
            {busy ? "Saving…" : mode === "edit" ? "Save changes" : "Add note"}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
