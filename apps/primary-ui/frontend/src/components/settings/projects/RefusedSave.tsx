import { Button } from "@design-system/ui";

import type { FileEditor } from "../useProjectFileEditor";

/** Why Save is off while `RefusedSave` asks. */
export const refusedReason = "Choose below what to do about the change on disk.";

/** Says that the open file is no longer what was opened, and asks which version is to stay. */
export function RefusedSave({ editor }: { editor: FileEditor }) {
  const { file, refused } = editor;
  if (!file || !refused) return null;
  const gone = file.original === null;
  return (
    <div data-slot="project-file-refused" className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <p role="alert" className="text-muted-foreground text-sm">
        This file {gone ? "was moved or deleted" : "changed on disk"} since it was opened, so your
        changes were not saved.
      </p>
      <Button type="button" size="sm" variant="outline" onClick={() => void editor.save()}>
        Save anyway
      </Button>
      {!gone && (
        <Button type="button" size="sm" variant="outline" onClick={() => editor.open(file.path)}>
          Load the version on disk
        </Button>
      )}
    </div>
  );
}
