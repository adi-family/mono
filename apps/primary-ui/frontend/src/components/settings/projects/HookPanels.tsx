import { Code2, FileText, RefreshCw, Save, X } from "lucide-react";

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CodeEditor,
} from "@design-system/ui";

import { fileNameOf } from "../../../lib/files";
import { formatUnixDate, type ProjectHookLog } from "../../../lib/projects";
import type { FileEditor } from "../useProjectFileEditor";
import { RefusedSave, refusedReason } from "./RefusedSave";

export function hookStatusBadge(
  status: string,
  exitCode?: number | null,
): {
  label: string;
  variant: "success" | "warning" | "destructive" | "muted";
} {
  if (status === "ok") return { label: "Ok", variant: "success" };
  if (status === "running") return { label: "Running…", variant: "warning" };
  if (status === "never") return { label: "Never ran", variant: "muted" };
  return {
    label: exitCode !== null && exitCode !== undefined ? `Failed (${exitCode})` : "Failed",
    variant: "destructive",
  };
}

export function HookLogCard({
  hookName,
  hookLog,
  onClose,
}: {
  hookName: string;
  hookLog: ProjectHookLog | null;
  onClose: () => void;
}) {
  return (
    <Card data-slot="hook-log-panel" className="gap-3 py-4 shadow-none">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
        <div className="flex flex-wrap items-center gap-2">
          <FileText className="text-muted-foreground size-4" aria-hidden="true" />
          <CardTitle className="text-base">Hook log — {hookName}</CardTitle>
          {hookLog && (
            <Badge variant={hookStatusBadge(hookLog.status, hookLog.exit_code).variant}>
              {hookStatusBadge(hookLog.status, hookLog.exit_code).label}
            </Badge>
          )}
          {hookLog?.ran_at && (
            <span className="text-muted-foreground text-xs">
              last run {formatUnixDate(hookLog.ran_at)}
            </span>
          )}
        </div>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          <X className="size-3.5" aria-hidden="true" />
          Close
        </Button>
      </CardHeader>
      <CardContent className="px-4">
        {!hookLog ? (
          <p className="text-muted-foreground py-4 text-sm">Loading hook log…</p>
        ) : !hookLog.ran ? (
          <p className="text-muted-foreground rounded-lg border border-dashed py-6 text-center text-sm">
            This hook has never run — its log is empty.
          </p>
        ) : (
          <pre className="bg-muted/50 max-h-80 overflow-auto rounded-lg border p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
            {hookLog.output || "(no output)"}
          </pre>
        )}
      </CardContent>
    </Card>
  );
}

export function HookEditorCard({ editor }: { editor: FileEditor }) {
  const { file: hookFile, dirty: hookDirty, saving: hookSaving, refused: hookRefused } = editor;
  if (!hookFile) return null;

  return (
    <Card data-slot="hook-editor-panel" className="gap-3 py-4 shadow-none">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
        <div className="flex flex-wrap items-center gap-2">
          <Code2 className="text-muted-foreground size-4" aria-hidden="true" />
          <CardTitle className="text-base">
            Hook — <code className="font-mono text-sm">{hookFile.path}</code>
          </CardTitle>
          <Badge variant={hookDirty ? "warning" : "muted"}>
            {hookDirty ? "Unsaved changes" : "Saved"}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={hookFile.loading || hookSaving}
            disabledReason="Wait for hook editor action to finish."
            onClick={() => editor.open(hookFile.path)}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            Reload
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={hookFile.loading || hookSaving || !hookDirty || hookRefused}
            disabledReason={
              hookRefused
                ? refusedReason
                : hookDirty
                  ? "Saving hook script…"
                  : "No unsaved changes."
            }
            onClick={() => void editor.save()}
          >
            <Save className="size-3.5" aria-hidden="true" />
            {hookSaving ? "Saving…" : "Save"}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={editor.close}>
            <X className="size-3.5" aria-hidden="true" />
            Close
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 px-4">
        <RefusedSave editor={editor} />
        {hookFile.loading ? (
          <p className="text-muted-foreground py-6 text-sm">Loading hook script…</p>
        ) : (
          <CodeEditor
            aria-label={`Hook script ${fileNameOf(hookFile.path)}`}
            label={`${hookFile.path} · runs as sh -c`}
            language="sh"
            rows={14}
            value={hookFile.buffer}
            onValueChange={editor.edit}
          />
        )}
      </CardContent>
    </Card>
  );
}
