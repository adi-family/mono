import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  ArrowUpRight,
  ChevronRight,
  File,
  Folder,
  FolderOpen,
  LoaderCircle,
  RefreshCw,
  Save,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Badge, Button, Card, CardContent, CardHeader, CodeEditor, cn } from "@design-system/ui";

import { fileNameOf } from "../../../lib/files";
import {
  buildFileBreadcrumbs,
  codeLanguageForPath,
  formatBytes,
  formatUnixDate,
  joinRelPath,
  loadProjectFiles,
  projectFilesKey,
} from "../../../lib/projects";
import { LoadProblem } from "../shared";
import { LeaveFileDialog } from "../shared/SettingsPrimitives";
import { useProjectFileEditor } from "../useProjectFileEditor";
import { RefusedSave, refusedReason } from "./RefusedSave";

export function ProjectFilesTab({
  source,
  projectId,
  machine,
  onNotice,
  onError,
}: {
  source?: string;
  projectId: string;
  machine: string;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const cache = useQueryClient();
  const [dir, setDir] = useState("");
  const editor = useProjectFileEditor({
    source,
    projectId,
    onSaved(path) {
      void cache.invalidateQueries({ queryKey: projectFilesKey(source, projectId, dir) });
      onNotice(`Saved “${path}”.`);
    },
    onError,
  });
  const { file: openFile, dirty, saving, refused } = editor;

  const filesQuery = useQuery({
    queryKey: projectFilesKey(source, projectId, dir),
    queryFn: loadProjectFiles(source, projectId, dir),
    retry: false,
  });

  const breadcrumbs = useMemo(() => buildFileBreadcrumbs(projectId, dir), [projectId, dir]);

  return (
    <div className="space-y-5">
      <Card data-slot="project-files-card" className="gap-4 py-4 shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <FolderOpen className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
            <nav
              aria-label="Project directory breadcrumb"
              className="flex flex-wrap items-center gap-1 text-sm"
            >
              {breadcrumbs.map((crumb, idx) => {
                const isLast = idx === breadcrumbs.length - 1;
                return (
                  <span key={crumb.path || "__root__"} className="inline-flex items-center gap-1">
                    {idx > 0 && (
                      <ChevronRight className="text-muted-foreground size-3.5" aria-hidden="true" />
                    )}
                    {isLast ? (
                      <span className="font-mono font-medium">{crumb.label}</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setDir(crumb.path)}
                        className="text-muted-foreground hover:text-foreground cursor-pointer font-mono underline-offset-4 hover:underline"
                      >
                        {crumb.label}
                      </button>
                    )}
                  </span>
                );
              })}
            </nav>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void filesQuery.refetch()}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Reload
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link to={`/files/projects/${encodeURIComponent(projectId)}`}>
                Open in Files
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 px-4">
          {filesQuery.isPending ? (
            <p className="text-muted-foreground flex items-center gap-2 py-6 text-sm">
              <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
              Loading files…
            </p>
          ) : filesQuery.isError && !filesQuery.data ? (
            <LoadProblem subject="project files" machine={machine} query={filesQuery} />
          ) : !filesQuery.data ||
            (filesQuery.data.entries.length === 0 && filesQuery.data.parent == null) ? (
            <p className="text-muted-foreground rounded-lg border border-dashed py-8 text-center text-sm">
              This project directory is empty.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-left text-sm">
                <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                  <tr>
                    <th className="px-3 py-2 font-medium">Name</th>
                    <th className="px-3 py-2 font-medium">Size</th>
                    <th className="px-3 py-2 font-medium">Modified</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {filesQuery.data.parent !== null && filesQuery.data.parent !== undefined && (
                    <tr className="hover:bg-accent/30">
                      <td className="px-3 py-2">
                        <button
                          type="button"
                          onClick={() => setDir(filesQuery.data.parent ?? "")}
                          className="inline-flex cursor-pointer items-center gap-2 font-mono text-sm underline-offset-4 hover:underline"
                        >
                          <ArrowUp className="text-muted-foreground size-4" aria-hidden="true" />
                          ..
                        </button>
                      </td>
                      <td className="text-muted-foreground px-3 py-2 text-xs">—</td>
                      <td className="text-muted-foreground px-3 py-2 text-xs">—</td>
                    </tr>
                  )}
                  {[...filesQuery.data.entries]
                    .sort((a, b) => {
                      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
                      return a.name.localeCompare(b.name);
                    })
                    .map((entry) => {
                      const entryPath = joinRelPath(filesQuery.data.path, entry.name);
                      const isCurrent = openFile?.path === entryPath;
                      return (
                        <tr
                          key={entryPath}
                          className={cn(
                            "transition-colors",
                            isCurrent ? "bg-accent/50" : "hover:bg-accent/30",
                          )}
                        >
                          <td className="px-3 py-2">
                            <button
                              type="button"
                              onClick={() => {
                                if (entry.is_dir) setDir(entryPath);
                                else editor.open(entryPath);
                              }}
                              className="inline-flex cursor-pointer items-center gap-2 font-mono text-sm underline-offset-4 hover:underline"
                            >
                              {entry.is_dir ? (
                                <Folder
                                  className="text-muted-foreground size-4 shrink-0"
                                  aria-hidden="true"
                                />
                              ) : (
                                <File
                                  className="text-muted-foreground size-4 shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              <span>
                                {entry.name}
                                {entry.is_dir ? "/" : ""}
                              </span>
                            </button>
                          </td>
                          <td className="text-muted-foreground px-3 py-2 font-mono text-xs tabular-nums">
                            {entry.is_dir ? "—" : formatBytes(entry.size)}
                          </td>
                          <td className="text-muted-foreground px-3 py-2 text-xs tabular-nums">
                            {formatUnixDate(entry.modified)}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          )}

          {/* Inline File Editor */}
          {openFile && (
            <div data-slot="project-file-editor" className="space-y-3 rounded-lg border p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <code className="font-mono text-sm font-medium break-all">{openFile.path}</code>
                  <Badge variant={dirty ? "warning" : "muted"}>
                    {dirty ? "Unsaved changes" : "Saved"}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={openFile.loading || saving}
                    disabledReason="Wait for file operation to finish."
                    onClick={() => editor.open(openFile.path)}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    Reload
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={openFile.loading || saving || !dirty || refused}
                    disabledReason={
                      refused ? refusedReason : dirty ? "Saving file…" : "No unsaved changes."
                    }
                    onClick={() => void editor.save()}
                  >
                    <Save className="size-3.5" aria-hidden="true" />
                    {saving ? "Saving…" : "Save"}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={editor.close}>
                    <X className="size-3.5" aria-hidden="true" />
                    Close
                  </Button>
                </div>
              </div>
              <RefusedSave editor={editor} />
              {openFile.loading ? (
                <p className="text-muted-foreground py-6 text-sm">Loading file…</p>
              ) : (
                <CodeEditor
                  aria-label={`Edit ${openFile.path}`}
                  label={openFile.path}
                  language={codeLanguageForPath(openFile.path)}
                  rows={16}
                  value={openFile.buffer}
                  onValueChange={editor.edit}
                />
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {openFile && <LeaveFileDialog editor={editor} name={fileNameOf(openFile.path)} />}
    </div>
  );
}
