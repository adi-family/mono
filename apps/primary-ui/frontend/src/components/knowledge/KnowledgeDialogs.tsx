import { ConfirmDialog } from "../settings/ConfirmDialog";
import { sourceKey } from "../../lib/app-chat-sources";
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
  | { mode: "create"; source?: string; baseId: string }
  | { mode: "edit"; note: KnowledgeNoteDto }
  | null;

export type BaseDialogState = { level: KnowledgeLevel; source?: string } | null;

const emptyBaseMap: ReadonlyMap<string, KnowledgeBaseDto> = new Map();

export function KnowledgeDialogs({
  availableSources,
  noteDialog,
  baseDialog,
  deleteBaseTarget,
  deleteNoteTarget,
  baseByIdBySource,
  projectsBySource,
  agentsBySource,
  providersBySource,
  similarityScope,
  busy,
  error,
  labelForBase,
  onChangeSimilarityScope,
  onOpenExistingNote,
  onCreateNote,
  onEditNote,
  onCloseNoteDialog,
  onChangeBaseDialogSource,
  onCreateBase,
  onCloseBaseDialog,
  onConfirmDeleteBase,
  onCloseDeleteBase,
  onConfirmDeleteNote,
  onCloseDeleteNote,
}: {
  availableSources: readonly (string | undefined)[];
  noteDialog: NoteDialogState;
  baseDialog: BaseDialogState;
  deleteBaseTarget: KnowledgeBaseDto | null;
  deleteNoteTarget: KnowledgeNoteDto | null;
  baseByIdBySource: ReadonlyMap<string, ReadonlyMap<string, KnowledgeBaseDto>>;
  projectsBySource: ReadonlyMap<string, readonly SettingsProject[]>;
  agentsBySource: ReadonlyMap<string, readonly KnowledgeAgentOption[]>;
  providersBySource: ReadonlyMap<string, readonly KnowledgeProviderDto[]>;
  similarityScope: SimilarityScope;
  busy: boolean;
  error: string | null;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onChangeSimilarityScope: (next: SimilarityScope) => void;
  onOpenExistingNote: (source: string | undefined, baseId: string, noteId: string) => void;
  onCreateNote: (source: string | undefined, input: NewKnowledgeNoteInput) => Promise<boolean>;
  onEditNote: (source: string | undefined, input: EditKnowledgeNoteInput) => Promise<boolean>;
  onCloseNoteDialog: () => void;
  onChangeBaseDialogSource: (source?: string) => void;
  onCreateBase: (source: string | undefined, input: NewKnowledgeBaseInput) => Promise<boolean>;
  onCloseBaseDialog: () => void;
  onConfirmDeleteBase: (base: KnowledgeBaseDto) => Promise<void>;
  onCloseDeleteBase: () => void;
  onConfirmDeleteNote: (note: KnowledgeNoteDto) => Promise<void>;
  onCloseDeleteNote: () => void;
}) {
  const noteSource = noteDialog?.mode === "edit" ? noteDialog.note.node : noteDialog?.source;
  const noteBaseById = baseByIdBySource.get(sourceKey(noteSource)) ?? emptyBaseMap;

  const baseSource = baseDialog?.source;
  const baseSourceKey = sourceKey(baseSource);

  return (
    <>
      {noteDialog && (
        <NoteFormDialog
          source={noteSource}
          mode={noteDialog.mode}
          baseId={noteDialog.mode === "create" ? noteDialog.baseId : noteDialog.note.base}
          baseLabel={labelForBase(
            noteBaseById.get(
              noteDialog.mode === "create" ? noteDialog.baseId : noteDialog.note.base,
            ),
            noteDialog.mode === "create" ? noteDialog.baseId : noteDialog.note.base,
          )}
          baseById={noteBaseById}
          labelForBase={labelForBase}
          similarityScope={similarityScope}
          onChangeSimilarityScope={onChangeSimilarityScope}
          onOpenExistingNote={(baseId, noteId) => onOpenExistingNote(noteSource, baseId, noteId)}
          note={noteDialog.mode === "edit" ? noteDialog.note : undefined}
          busy={busy}
          error={error}
          onCreate={(input) => onCreateNote(noteSource, input)}
          onEdit={(input) => onEditNote(noteSource, input)}
          onClose={onCloseNoteDialog}
        />
      )}

      {baseDialog && (
        <BaseFormDialog
          source={baseSource}
          availableSources={availableSources}
          onSourceChange={onChangeBaseDialogSource}
          defaultLevel={baseDialog.level}
          projects={projectsBySource.get(baseSourceKey) ?? []}
          agents={agentsBySource.get(baseSourceKey) ?? []}
          providers={providersBySource.get(baseSourceKey) ?? []}
          busy={busy}
          error={error}
          onCreate={(input) => onCreateBase(baseSource, input)}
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
