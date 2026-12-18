import { ConfirmDialog } from "../settings/ConfirmDialog";
import type {
  EditKnowledgeNoteInput,
  KnowledgeAgentOption,
  KnowledgeBaseDto,
  KnowledgeLevel,
  KnowledgeNoteDto,
  KnowledgeProviderDto,
  NewKnowledgeBaseInput,
  NewKnowledgeNoteInput,
} from "../../lib/knowledge";
import type { SimilarityScope } from "../../lib/knowledge-similarity";
import type { SettingsProject } from "../../lib/settings-api";
import { BaseFormDialog } from "./BaseFormDialog";
import { NoteFormDialog } from "./NoteFormDialog";

export type NoteDialogState =
  { mode: "create"; baseId: string } | { mode: "edit"; note: KnowledgeNoteDto } | null;

export function KnowledgeDialogs({
  source,
  noteDialog,
  baseDialogLevel,
  deleteBaseTarget,
  deleteNoteTarget,
  baseById,
  projects,
  agents,
  providers,
  similarityScope,
  busy,
  error,
  labelForBase,
  onChangeSimilarityScope,
  onOpenExistingNote,
  onCreateNote,
  onEditNote,
  onCloseNoteDialog,
  onCreateBase,
  onCloseBaseDialog,
  onConfirmDeleteBase,
  onCloseDeleteBase,
  onConfirmDeleteNote,
  onCloseDeleteNote,
}: {
  source?: string;
  noteDialog: NoteDialogState;
  baseDialogLevel: KnowledgeLevel | null;
  deleteBaseTarget: KnowledgeBaseDto | null;
  deleteNoteTarget: KnowledgeNoteDto | null;
  baseById: ReadonlyMap<string, KnowledgeBaseDto>;
  projects: readonly SettingsProject[];
  agents: readonly KnowledgeAgentOption[];
  providers: readonly KnowledgeProviderDto[];
  similarityScope: SimilarityScope;
  busy: boolean;
  error: string | null;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onChangeSimilarityScope: (next: SimilarityScope) => void;
  onOpenExistingNote: (baseId: string, noteId: string) => void;
  onCreateNote: (input: NewKnowledgeNoteInput) => Promise<boolean>;
  onEditNote: (input: EditKnowledgeNoteInput) => Promise<boolean>;
  onCloseNoteDialog: () => void;
  onCreateBase: (input: NewKnowledgeBaseInput) => Promise<boolean>;
  onCloseBaseDialog: () => void;
  onConfirmDeleteBase: (base: KnowledgeBaseDto) => Promise<void>;
  onCloseDeleteBase: () => void;
  onConfirmDeleteNote: (note: KnowledgeNoteDto) => Promise<void>;
  onCloseDeleteNote: () => void;
}) {
  return (
    <>
      {noteDialog && (
        <NoteFormDialog
          source={source}
          mode={noteDialog.mode}
          baseId={noteDialog.mode === "create" ? noteDialog.baseId : noteDialog.note.base}
          baseLabel={labelForBase(
            baseById.get(noteDialog.mode === "create" ? noteDialog.baseId : noteDialog.note.base),
            noteDialog.mode === "create" ? noteDialog.baseId : noteDialog.note.base,
          )}
          baseById={baseById}
          labelForBase={labelForBase}
          similarityScope={similarityScope}
          onChangeSimilarityScope={onChangeSimilarityScope}
          onOpenExistingNote={onOpenExistingNote}
          note={noteDialog.mode === "edit" ? noteDialog.note : undefined}
          busy={busy}
          error={error}
          onCreate={onCreateNote}
          onEdit={onEditNote}
          onClose={onCloseNoteDialog}
        />
      )}

      {baseDialogLevel && (
        <BaseFormDialog
          defaultLevel={baseDialogLevel}
          projects={projects}
          agents={agents}
          providers={providers}
          busy={busy}
          error={error}
          onCreate={onCreateBase}
          onClose={onCloseBaseDialog}
        />
      )}

      {deleteBaseTarget && (
        <ConfirmDialog
          title={`Delete ${labelForBase(deleteBaseTarget)}?`}
          confirmLabel="Delete base"
          busy={busy}
          error={error}
          onConfirm={() => onConfirmDeleteBase(deleteBaseTarget)}
          onClose={onCloseDeleteBase}
        >
          This permanently deletes <span className="font-mono">{deleteBaseTarget.id}</span> and all{" "}
          {deleteBaseTarget.notes} {deleteBaseTarget.notes === 1 ? "note" : "notes"} inside it.
        </ConfirmDialog>
      )}

      {deleteNoteTarget && (
        <ConfirmDialog
          title={`Delete “${deleteNoteTarget.title || deleteNoteTarget.id}”?`}
          confirmLabel="Delete note"
          busy={busy}
          error={error}
          onConfirm={() => onConfirmDeleteNote(deleteNoteTarget)}
          onClose={onCloseDeleteNote}
        >
          This permanently removes <span className="font-mono">{deleteNoteTarget.id}</span> from{" "}
          <span className="font-mono">{deleteNoteTarget.base}</span>.
        </ConfirmDialog>
      )}
    </>
  );
}
