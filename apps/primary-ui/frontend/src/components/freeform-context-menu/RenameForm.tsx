import { Button } from "@design-system/ui";

export function RenameAppForm({
  originalName,
  draftName,
  onDraftNameChange,
  onSave,
  onClose,
}: {
  originalName: string;
  draftName: string;
  onDraftNameChange: (value: string) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  return (
    <form
      className="space-y-2 p-2"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      <label className="block text-xs font-medium" htmlFor="freeform-custom-name">
        Custom name
      </label>
      <input
        id="freeform-custom-name"
        data-slot="freeform-rename-input"
        type="text"
        value={draftName}
        onChange={(event) => onDraftNameChange(event.target.value)}
        placeholder={originalName}
        className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-sm outline-none focus-visible:ring-2"
      />
      <p className="text-muted-foreground text-[11px]">Leave empty to restore “{originalName}”.</p>
      <div className="flex justify-end gap-1">
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" size="sm" data-slot="freeform-rename-save">
          Save
        </Button>
      </div>
    </form>
  );
}

export function RenameFolderForm({
  draftName,
  onDraftNameChange,
  onSave,
  onClose,
}: {
  draftName: string;
  onDraftNameChange: (value: string) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  return (
    <form
      className="space-y-2 p-2"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      <label className="block text-xs font-medium" htmlFor="freeform-folder-rename">
        Folder name
      </label>
      <input
        id="freeform-folder-rename"
        data-slot="freeform-rename-input"
        type="text"
        value={draftName}
        onChange={(event) => onDraftNameChange(event.target.value)}
        placeholder="New folder"
        className="border-input bg-background focus-visible:ring-ring w-full rounded-md border px-2 py-1 text-sm outline-none focus-visible:ring-2"
      />
      <div className="flex justify-end gap-1">
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" size="sm" data-slot="freeform-rename-save">
          Save
        </Button>
      </div>
    </form>
  );
}
