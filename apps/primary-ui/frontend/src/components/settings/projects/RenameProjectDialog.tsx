import { useEffect, useRef, useState, type FormEvent } from "react";

import { Button, Field, Input } from "@design-system/ui";

import { validateProjectSlug } from "../../../lib/projects";

export function RenameProjectDialog({
  project,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  project: { id: string; name: string };
  busy: boolean;
  error: string | null;
  onConfirm: (newId: string) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [slug, setSlug] = useState(project.id);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      dialog?.close();
    };
  }, []);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = slug.trim();
    const problem = validateProjectSlug(trimmed);
    if (problem) {
      setLocalError(problem);
      return;
    }
    if (trimmed === project.id) {
      onClose();
      return;
    }
    setLocalError(null);
    onConfirm(trimmed);
  }

  return (
    <dialog
      ref={dialogRef}
      data-slot="project-rename-dialog"
      aria-label={`Rename slug for ${project.name}`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 max-h-[90dvh] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border p-6 shadow-xl backdrop:bg-black/50"
    >
      <h2 className="mb-2 text-lg font-semibold">Rename project slug</h2>
      <p className="text-muted-foreground mb-4 text-sm leading-relaxed">
        New slug for <span className="text-foreground font-medium">“{project.name}”</span>.
        Everything filed under it — sub-projects, tools, agents, triggers, secrets, database, and
        knowledge bases — moves with it.
      </p>
      <form className="space-y-4" onSubmit={handleSubmit}>
        <Field
          label="New slug"
          hint="Letters, digits, '.', '-' or '_' only."
          error={localError ?? error}
        >
          {(control) => (
            <Input
              {...control}
              mono
              autoFocus
              value={slug}
              onChange={(event) => {
                setSlug(event.target.value);
                setLocalError(null);
              }}
            />
          )}
        </Field>
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            disabledReason="Wait for rename to finish."
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={busy || !slug.trim()}
            disabledReason={busy ? "Renaming project…" : "Enter a new slug."}
          >
            {busy ? "Renaming…" : "Rename"}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
