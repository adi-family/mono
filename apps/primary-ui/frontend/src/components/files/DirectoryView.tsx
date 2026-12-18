import { useQuery } from "@tanstack/react-query";
import {
  Database,
  FileCode,
  FileSpreadsheet,
  FileText,
  Folder,
  LoaderCircle,
  Presentation,
} from "lucide-react";

import { Button } from "@design-system/ui";

import {
  fileKindForPath,
  formatFileSize,
  fsListKey,
  joinFilePath,
  languageForPath,
  listStoreDir,
} from "../../lib/files";

export function EntryIcon({ path, isDir }: { path: string; isDir: boolean }) {
  if (isDir) {
    return <Folder aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />;
  }
  const kind = fileKindForPath(path);
  if (kind === "xlsx" || kind === "csv" || kind === "tsv") {
    return <FileSpreadsheet aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />;
  }
  if (kind === "pptx") {
    return <Presentation aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />;
  }
  if (kind === "sqlite") {
    return <Database aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />;
  }
  const lang = languageForPath(path);
  return lang === "plain" ? (
    <FileText aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
  ) : (
    <FileCode aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
  );
}

/** Single-level directory view shown when the user navigates directly to a directory path. */
export function DirectoryView({
  source,
  dir,
  onOpenPath,
}: {
  source: string | undefined;
  dir: string;
  onOpenPath: (next: string) => void;
}) {
  const listing = useQuery({
    queryKey: fsListKey(source, dir),
    queryFn: ({ signal }) => listStoreDir(source, dir, signal),
    staleTime: 30_000,
    retry: false,
  });

  if (listing.isPending) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
          Loading folder…
        </p>
      </div>
    );
  }

  if (listing.isError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p role="alert" className="text-destructive max-w-md text-sm">
          {listing.error.message}
        </p>
        <Button type="button" size="sm" variant="outline" onClick={() => void listing.refetch()}>
          Retry
        </Button>
      </div>
    );
  }

  const entries = listing.data.entries;
  if (entries.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p className="text-muted-foreground text-sm">This folder is empty.</p>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
      <ul className="divide-border/60 mx-auto max-w-3xl divide-y rounded-lg border">
        {entries.map((entry) => {
          const target = joinFilePath(dir, entry.name);
          return (
            <li key={entry.name}>
              <button
                type="button"
                className="hover:bg-accent/60 focus-visible:ring-ring flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
                onClick={() => onOpenPath(target)}
              >
                <EntryIcon path={target} isDir={entry.is_dir} />
                <span className="min-w-0 flex-1 truncate font-mono text-xs">{entry.name}</span>
                {!entry.is_dir && (
                  <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                    {formatFileSize(entry.size)}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
