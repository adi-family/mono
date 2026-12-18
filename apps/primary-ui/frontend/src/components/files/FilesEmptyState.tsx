import { useState, type FormEvent } from "react";
import { CornerDownLeft, FolderOpen } from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@design-system/ui";

import { normalizeFilePath } from "../../lib/files";

export function InvalidFilePathView() {
  return (
    <main
      data-slot="files-page"
      aria-label="Files"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <p role="alert" className="text-destructive text-sm">
        Invalid file path. Paths must stay inside the ADI store.
      </p>
      <Button asChild size="sm" variant="outline">
        <Link to="/files">Back to Files</Link>
      </Button>
    </main>
  );
}

export function FilesEmptyState({ onOpenPath }: { onOpenPath: (normalized: string) => void }) {
  const [quickPath, setQuickPath] = useState("");
  const [quickError, setQuickError] = useState<string | null>(null);

  function openQuickPath(event: FormEvent) {
    event.preventDefault();
    const normalized = normalizeFilePath(quickPath);
    if (normalized === null) {
      setQuickError("Path must stay inside the ADI store.");
      return;
    }
    if (!normalized) {
      setQuickError("Enter a relative file path.");
      return;
    }
    setQuickError(null);
    onOpenPath(normalized);
  }

  return (
    <main
      data-slot="files-page"
      aria-label="Files"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-4 p-6 text-center"
    >
      <div className="bg-muted flex size-12 items-center justify-center rounded-xl">
        <FolderOpen aria-hidden="true" className="text-muted-foreground size-6" />
      </div>
      <div className="space-y-1">
        <h2 className="text-sm font-medium">No file open</h2>
        <p className="text-muted-foreground max-w-sm text-xs leading-relaxed">
          Pick a file from the sidebar or enter a store path below. Supports PPTX, XLSX, DOCX, DOCS,
          Markdown, CSV, TSV, SQLite, and code files.
        </p>
      </div>
      <form onSubmit={openQuickPath} className="w-full max-w-sm space-y-1.5">
        <div className="border-input bg-background focus-within:border-ring focus-within:ring-ring/50 flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 focus-within:ring-2">
          <input
            type="text"
            data-slot="files-empty-path-input"
            aria-label="File path"
            placeholder="e.g. samples/budget.xlsx"
            value={quickPath}
            onChange={(event) => {
              setQuickPath(event.target.value);
              if (quickError) setQuickError(null);
            }}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent font-mono text-xs outline-none"
          />
          <Button type="submit" size="sm" variant="secondary" className="h-6 px-2 text-xs">
            Open
            <CornerDownLeft aria-hidden="true" className="size-3" />
          </Button>
        </div>
        {quickError && (
          <p role="alert" className="text-destructive text-left text-xs">
            {quickError}
          </p>
        )}
      </form>
    </main>
  );
}
