import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  Check,
  Code2,
  Copy,
  Link2,
  LoaderCircle,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useSearchParams } from "react-router-dom";

import { PageLoader } from "../PageLoader";

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CodeEditor,
  Field,
  Input,
  Select,
  SettingsSection,
  Textarea,
  cn,
} from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import { copyText } from "../../lib/copy-text";
import { loadSettingsProjects, settingsProjectsKey } from "../../lib/settings-api";
import { useSettingsSource } from "../../lib/settings-source";
import {
  archiveTool,
  createTool,
  filterTools,
  formatToolExitStatus,
  isToolArchived,
  linkTool,
  loadTools,
  parseToolScopeFilter,
  readToolScript,
  removeTool,
  runTool,
  shortToolId,
  sortTools,
  splitToolArgs,
  toolCodeLanguage,
  toolScopeFilterValue,
  toolScopes,
  toolsKey,
  toolSourceKind,
  unarchiveTool,
  writeToolScript,
  type ToolDto,
  type ToolRunResult,
  type ToolScopeFilter,
  type ToolsState,
} from "../../lib/tools";
import { ConfirmDialog } from "./ConfirmDialog";
import { Disclosure, LoadProblem, Messages } from "./shared";

const RUNTIME_OPTIONS = [
  { value: "sh", label: "sh — Shell script" },
  { value: "ts", label: "ts — TypeScript (bun)" },
] as const;

const LINK_RUNTIME_OPTIONS = [
  { value: "", label: "Auto-detect from extension" },
  ...RUNTIME_OPTIONS,
] as const;

type EditorState = {
  id: string;
  name: string;
  runtime: string;
  path: string;
  original: string;
  buffer: string;
  loading: boolean;
  saving: boolean;
  error: string | null;
};

type RunPanelState = {
  id: string;
  name: string;
  binName: string;
  argsText: string;
  stdinText: string;
  running: boolean;
  result: ToolRunResult | null;
  error: string | null;
};

function ToolsSection({ source }: { source?: string }) {
  const cache = useQueryClient();
  const [params] = useSearchParams();
  const initialProject = params.get("project")?.trim() || null;
  const machine = source ? sourceName(source) : "this machine";

  const query = useQuery({
    queryKey: toolsKey(source),
    queryFn: loadTools(source),
    refetchInterval: 30_000,
    retry: false,
  });

  const projectsQuery = useQuery({
    queryKey: settingsProjectsKey(source),
    queryFn: loadSettingsProjects(source),
    staleTime: 30_000,
    retry: false,
  });

  const projects = projectsQuery.data ?? [];

  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [scope, setScope] = useState<ToolScopeFilter>(() =>
    initialProject ? { project: initialProject } : "all",
  );
  const [copiedBinDir, setCopiedBinDir] = useState(false);

  // Create / Link form
  const [showCreate, setShowCreate] = useState(false);
  const [createMode, setCreateMode] = useState<"owned" | "linked">("owned");
  const [formName, setFormName] = useState("");
  const [formRuntime, setFormRuntime] = useState("sh");
  const [formLinkRuntime, setFormLinkRuntime] = useState("");
  const [formPath, setFormPath] = useState("");
  const [formDescription, setFormDescription] = useState("");
  const [formProject, setFormProject] = useState(initialProject ?? "");
  const [formContent, setFormContent] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  // Script editor & run panel
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [runPanel, setRunPanel] = useState<RunPanelState | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ToolDto | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const topRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!copiedBinDir) return;
    const timer = setTimeout(() => setCopiedBinDir(false), 2000);
    return () => clearTimeout(timer);
  }, [copiedBinDir]);

  function applyToolsState(state: ToolsState) {
    cache.setQueryData(toolsKey(source), state);
  }

  function scrollToTop() {
    topRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  async function handleCopyBinDir(binDir: string) {
    const ok = await copyText(binDir);
    if (ok) {
      setCopiedBinDir(true);
    } else {
      setError("Could not copy PATH directory to clipboard.");
    }
  }

  async function handleCreateSubmit(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    setError(null);
    setNotice(null);

    const description = formDescription.trim() || null;
    const project = formProject.trim() || null;

    if (createMode === "linked") {
      const path = formPath.trim();
      if (!path) {
        setFormError("A file path is required to link an existing tool.");
        return;
      }
      setBusyKey("create");
      try {
        const next = await linkTool(source, {
          path,
          name: formName.trim() || null,
          runtime: formLinkRuntime.trim() || null,
          description,
          project,
        });
        applyToolsState(next);
        setFormName("");
        setFormPath("");
        setFormDescription("");
        setShowCreate(false);
        setNotice(`Linked tool from ${path}.`);
      } catch (cause) {
        setFormError(cause instanceof Error ? cause.message : "Failed to link tool.");
      } finally {
        setBusyKey(null);
      }
      return;
    }

    const name = formName.trim();
    if (!name) {
      setFormError("A tool name is required.");
      return;
    }
    setBusyKey("create");
    try {
      const next = await createTool(source, {
        name,
        runtime: formRuntime || "sh",
        description,
        project,
        content: formContent.trim() ? formContent : null,
      });
      applyToolsState(next);
      setFormName("");
      setFormDescription("");
      setFormContent("");
      setShowCreate(false);
      setNotice(`Created tool “${name}”.`);
    } catch (cause) {
      setFormError(cause instanceof Error ? cause.message : "Failed to create tool.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleArchive(tool: ToolDto) {
    setBusyKey(`archive:${tool.id}`);
    setError(null);
    setNotice(null);
    try {
      const next = await archiveTool(source, tool.id);
      applyToolsState(next);
      setNotice(`Archived “${tool.name}” and removed its .bin shim.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to archive tool.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUnarchive(tool: ToolDto) {
    setBusyKey(`unarchive:${tool.id}`);
    setError(null);
    setNotice(null);
    try {
      const next = await unarchiveTool(source, tool.id);
      applyToolsState(next);
      setNotice(`Restored “${tool.name}”.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to restore tool.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmRemove() {
    if (!confirmDelete) return;
    setBusyKey(`remove:${confirmDelete.id}`);
    setDeleteError(null);
    setNotice(null);
    try {
      const next = await removeTool(source, confirmDelete.id);
      applyToolsState(next);
      if (editor?.id === confirmDelete.id) setEditor(null);
      if (runPanel?.id === confirmDelete.id) setRunPanel(null);
      setNotice(`Deleted tool “${confirmDelete.name}”.`);
      setConfirmDelete(null);
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : "Failed to delete tool.");
    } finally {
      setBusyKey(null);
    }
  }

  async function openScriptEditor(tool: Pick<ToolDto, "id" | "name" | "runtime">) {
    setError(null);
    setEditor({
      id: tool.id,
      name: tool.name,
      runtime: tool.runtime,
      path: "",
      original: "",
      buffer: "",
      loading: true,
      saving: false,
      error: null,
    });
    scrollToTop();
    try {
      const script = await readToolScript(source, tool.id);
      setEditor((cur) =>
        cur && cur.id === tool.id
          ? {
              ...cur,
              path: script.path,
              runtime: script.runtime,
              original: script.content,
              buffer: script.content,
              loading: false,
              error: null,
            }
          : cur,
      );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not read tool script.";
      setEditor((cur) =>
        cur && cur.id === tool.id ? { ...cur, loading: false, error: message } : cur,
      );
    }
  }

  async function handleSaveScript() {
    if (!editor) return;
    setEditor((cur) => (cur ? { ...cur, saving: true, error: null } : cur));
    setError(null);
    setNotice(null);
    try {
      const saved = await writeToolScript(source, editor.id, editor.buffer);
      setEditor((cur) =>
        cur && cur.id === editor.id
          ? {
              ...cur,
              path: saved.path,
              runtime: saved.runtime,
              original: saved.content,
              buffer: saved.content,
              saving: false,
              error: null,
            }
          : cur,
      );
      setNotice(`Saved script for “${editor.name}”.`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Failed to save tool script.";
      setEditor((cur) => (cur ? { ...cur, saving: false, error: message } : cur));
    }
  }

  async function executeTool(
    tool: { id: string; name: string; bin_name: string },
    argsText: string,
    stdinText: string,
  ) {
    setError(null);
    setNotice(null);
    setRunPanel({
      id: tool.id,
      name: tool.name,
      binName: tool.bin_name,
      argsText,
      stdinText,
      running: true,
      result: null,
      error: null,
    });
    scrollToTop();
    try {
      const result = await runTool(source, {
        id: tool.id,
        args: splitToolArgs(argsText),
        stdin: stdinText.length > 0 ? stdinText : undefined,
      });
      applyToolsState(result.state);
      setRunPanel((cur) =>
        cur && cur.id === tool.id ? { ...cur, running: false, result, error: null } : cur,
      );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Failed to run tool.";
      setRunPanel((cur) =>
        cur && cur.id === tool.id ? { ...cur, running: false, error: message } : cur,
      );
    }
  }

  const allTools = useMemo(() => sortTools(query.data?.tools ?? []), [query.data?.tools]);
  const activeTools = useMemo(() => allTools.filter((t) => !isToolArchived(t)), [allTools]);
  const archivedTools = useMemo(() => allTools.filter((t) => isToolArchived(t)), [allTools]);

  const scopes = useMemo(() => toolScopes(activeTools, projects), [activeTools, projects]);
  const activeScope: ToolScopeFilter = scopes.some((s) => s.value === toolScopeFilterValue(scope))
    ? scope
    : "all";
  const shownActive = useMemo(
    () => filterTools(activeTools, search, activeScope, projects),
    [activeTools, search, activeScope, projects],
  );
  const filtered = !!search.trim() || activeScope !== "all";

  const projectOptions = useMemo(
    () => [
      { value: "", label: "Global (all projects)" },
      ...[...projects]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((p) => ({ value: p.id, label: `${p.name} (${p.id})` })),
    ],
    [projects],
  );

  const editorDirty = editor ? editor.buffer !== editor.original : false;

  return (
    <div ref={topRef}>
      <SettingsSection
        data-slot="settings-tools"
        title="Tools"
        description="User CLIs (sh / TypeScript scripts) exposed as .bin shims on agents' PATH. Owned scripts live in the store; linked tools reference existing files on disk."
        actions={
          <Button
            type="button"
            data-slot="tool-new"
            variant={showCreate ? "outline" : "default"}
            onClick={() => {
              setShowCreate((open) => !open);
              setFormError(null);
            }}
          >
            {showCreate ? (
              <>
                <X className="size-4" aria-hidden="true" />
                Close form
              </>
            ) : (
              <>
                <Plus className="size-4" aria-hidden="true" />
                New or link tool
              </>
            )}
          </Button>
        }
      >
        <Messages
          actions={{
            notice,
            error,
            clear: (message) => (message === "notice" ? setNotice(null) : setError(null)),
          }}
          slotPrefix="tools"
        />

        {/* PATH / bin_dir info */}
        {query.data?.bin_dir && (
          <div
            data-slot="tools-bin-dir"
            className="bg-muted/40 mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Terminal className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
              <span className="text-muted-foreground">Shim PATH directory:</span>
              <code className="bg-background rounded border px-1.5 py-0.5 font-mono text-[12px] break-all">
                {query.data.bin_dir}
              </code>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handleCopyBinDir(query.data.bin_dir)}
            >
              {copiedBinDir ? (
                <>
                  <Check className="size-3.5" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="size-3.5" aria-hidden="true" />
                  Copy path
                </>
              )}
            </Button>
          </div>
        )}

        {/* Run Tool Panel */}
        {runPanel && (
          <Card data-slot="tool-run-panel" className="mb-5 gap-4 py-4 shadow-none">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Play className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                <CardTitle className="text-base">Run — {runPanel.name}</CardTitle>
                <code className="text-muted-foreground font-mono text-xs">
                  .bin/{runPanel.binName}
                </code>
                {(() => {
                  const status = formatToolExitStatus(
                    runPanel.result?.exit_code,
                    runPanel.result ? runPanel.result.ok : null,
                    runPanel.running,
                  );
                  return <Badge variant={status.variant}>{status.label}</Badge>;
                })()}
              </div>
              <Button type="button" size="sm" variant="ghost" onClick={() => setRunPanel(null)}>
                <X className="size-3.5" aria-hidden="true" />
                Close
              </Button>
            </CardHeader>
            <CardContent className="space-y-3 px-4">
              <form
                className="space-y-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void executeTool(
                    { id: runPanel.id, name: runPanel.name, bin_name: runPanel.binName },
                    runPanel.argsText,
                    runPanel.stdinText,
                  );
                }}
              >
                <div className="flex flex-wrap items-end gap-2">
                  <Field
                    label="Arguments"
                    hint="Space-separated (supports single/double quotes)"
                    className="min-w-56 flex-1"
                  >
                    {(control) => (
                      <Input
                        {...control}
                        mono
                        placeholder="--flag value 'quoted arg'"
                        value={runPanel.argsText}
                        onChange={(event) =>
                          setRunPanel((cur) =>
                            cur ? { ...cur, argsText: event.target.value } : cur,
                          )
                        }
                      />
                    )}
                  </Field>
                  <Button
                    type="submit"
                    disabled={runPanel.running}
                    disabledReason="Tool is currently running."
                  >
                    {runPanel.running ? (
                      <>
                        <LoaderCircle
                          className="size-4 motion-safe:animate-spin"
                          aria-hidden="true"
                        />
                        Running…
                      </>
                    ) : (
                      <>
                        <Play className="size-4" aria-hidden="true" />
                        Run
                      </>
                    )}
                  </Button>
                </div>

                <Disclosure
                  title="Standard input (optional)"
                  summary={runPanel.stdinText ? `${runPanel.stdinText.length} chars` : "Empty"}
                  slot="tool-run-stdin"
                >
                  <Textarea
                    mono
                    rows={3}
                    aria-label="Standard input"
                    placeholder="Optional text piped to stdin…"
                    value={runPanel.stdinText}
                    onChange={(event) =>
                      setRunPanel((cur) => (cur ? { ...cur, stdinText: event.target.value } : cur))
                    }
                  />
                </Disclosure>
              </form>

              {runPanel.error && (
                <p role="alert" className="text-destructive rounded-lg border px-3 py-2 text-sm">
                  {runPanel.error}
                </p>
              )}

              {runPanel.result && (
                <div className="space-y-2">
                  {runPanel.result.stdout !== undefined || runPanel.result.stderr !== undefined ? (
                    <>
                      <div>
                        <p className="text-muted-foreground mb-1 text-xs font-medium">stdout</p>
                        <pre className="bg-muted/50 max-h-72 overflow-auto rounded-lg border p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
                          {runPanel.result.stdout || "(empty)"}
                        </pre>
                      </div>
                      {runPanel.result.stderr ? (
                        <div>
                          <p className="text-destructive mb-1 text-xs font-medium">stderr</p>
                          <pre className="bg-destructive/5 border-destructive/30 max-h-60 overflow-auto rounded-lg border p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
                            {runPanel.result.stderr}
                          </pre>
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <div>
                      <p className="text-muted-foreground mb-1 text-xs font-medium">
                        Output (stdout + stderr)
                      </p>
                      <pre
                        data-slot="tool-run-output"
                        className="bg-muted/50 max-h-80 overflow-auto rounded-lg border p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words"
                      >
                        {runPanel.result.output || "(no output)"}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* Script Editor Panel */}
        {editor && (
          <Card data-slot="tool-editor-panel" className="mb-5 gap-4 py-4 shadow-none">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Code2 className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                <CardTitle className="text-base">Script — {editor.name}</CardTitle>
                {editor.path && (
                  <span className="text-muted-foreground max-w-md truncate font-mono text-xs">
                    {editor.path}
                  </span>
                )}
                <Badge variant={editorDirty ? "warning" : "muted"}>
                  {editorDirty ? "Unsaved changes" : "Saved"}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={editor.loading || editor.saving}
                  disabledReason="Wait for script operation to finish."
                  onClick={() =>
                    void openScriptEditor({
                      id: editor.id,
                      name: editor.name,
                      runtime: editor.runtime,
                    })
                  }
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  Reload
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={editor.loading || editor.saving || !editorDirty || !!editor.error}
                  disabledReason={
                    editor.error
                      ? "Cannot save while the script failed to load."
                      : !editorDirty
                        ? "No unsaved changes."
                        : "Saving script…"
                  }
                  onClick={() => void handleSaveScript()}
                >
                  <Save className="size-3.5" aria-hidden="true" />
                  {editor.saving ? "Saving…" : "Save"}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setEditor(null)}>
                  <X className="size-3.5" aria-hidden="true" />
                  Close
                </Button>
              </div>
            </CardHeader>
            <CardContent className="px-4">
              {editor.loading ? (
                <p className="text-muted-foreground flex items-center gap-2 py-8 text-sm">
                  <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                  Loading script…
                </p>
              ) : editor.error ? (
                <div className="space-y-2 rounded-lg border p-4">
                  <p role="alert" className="text-destructive text-sm">
                    {editor.error}
                  </p>
                  <p className="text-muted-foreground text-xs leading-relaxed">
                    The tool script could not be read. For a linked tool, verify the target file
                    still exists at its original path.
                  </p>
                </div>
              ) : (
                <CodeEditor
                  aria-label={`Script for ${editor.name}`}
                  label={editor.path || `${editor.name}.${editor.runtime}`}
                  language={toolCodeLanguage(editor.runtime)}
                  rows={16}
                  value={editor.buffer}
                  onValueChange={(next) =>
                    setEditor((cur) => (cur ? { ...cur, buffer: next } : cur))
                  }
                />
              )}
            </CardContent>
          </Card>
        )}

        {/* Create / Link Tool Form */}
        {showCreate && (
          <Card data-slot="tool-create-form" className="mb-5 gap-4 py-4 shadow-none">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
              <CardTitle className="text-base">
                {createMode === "owned" ? "Create owned tool" : "Link existing file"}
              </CardTitle>
              <div
                role="group"
                aria-label="Tool source mode"
                className="bg-muted inline-flex rounded-md p-0.5"
              >
                <button
                  type="button"
                  onClick={() => {
                    setCreateMode("owned");
                    setFormError(null);
                  }}
                  className={cn(
                    "cursor-pointer rounded px-2.5 py-1 text-xs font-medium transition-colors",
                    createMode === "owned"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  New script
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCreateMode("linked");
                    setFormError(null);
                  }}
                  className={cn(
                    "cursor-pointer rounded px-2.5 py-1 text-xs font-medium transition-colors",
                    createMode === "linked"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Link file
                </button>
              </div>
            </CardHeader>
            <CardContent className="px-4">
              <form className="space-y-4" onSubmit={(event) => void handleCreateSubmit(event)}>
                <div className="grid gap-4 sm:grid-cols-2">
                  {createMode === "linked" ? (
                    <>
                      <Field
                        label="File path"
                        hint="Existing sh or ts script — linked in place, never copied."
                        className="sm:col-span-2"
                      >
                        {(control) => (
                          <Input
                            {...control}
                            mono
                            placeholder="/Users/you/scripts/deploy.ts"
                            value={formPath}
                            onChange={(event) => setFormPath(event.target.value)}
                          />
                        )}
                      </Field>
                      <Field label="Name (optional)" hint="Defaults to the file's stem.">
                        {(control) => (
                          <Input
                            {...control}
                            mono
                            placeholder="deploy"
                            value={formName}
                            onChange={(event) => setFormName(event.target.value)}
                          />
                        )}
                      </Field>
                      <Field label="Runtime">
                        {(control) => (
                          <Select
                            {...control}
                            options={LINK_RUNTIME_OPTIONS}
                            value={formLinkRuntime}
                            onValueChange={setFormLinkRuntime}
                          />
                        )}
                      </Field>
                    </>
                  ) : (
                    <>
                      <Field
                        label="Name"
                        hint="Also becomes the .bin/<name> shim agents run it by."
                      >
                        {(control) => (
                          <Input
                            {...control}
                            mono
                            placeholder="deploy"
                            value={formName}
                            onChange={(event) => setFormName(event.target.value)}
                          />
                        )}
                      </Field>
                      <Field label="Runtime">
                        {(control) => (
                          <Select
                            {...control}
                            options={RUNTIME_OPTIONS}
                            value={formRuntime}
                            onValueChange={setFormRuntime}
                          />
                        )}
                      </Field>
                    </>
                  )}

                  <Field label="Description">
                    {(control) => (
                      <Input
                        {...control}
                        placeholder="What this tool does"
                        value={formDescription}
                        onChange={(event) => setFormDescription(event.target.value)}
                      />
                    )}
                  </Field>

                  <Field label="Scope (project)">
                    {(control) => (
                      <Select
                        {...control}
                        options={projectOptions}
                        value={formProject}
                        onValueChange={setFormProject}
                      />
                    )}
                  </Field>
                </div>

                {createMode === "owned" && (
                  <Disclosure
                    title="Initial script content (optional)"
                    summary={formContent.trim() ? "Custom starter" : "Use runtime template"}
                  >
                    <CodeEditor
                      aria-label="Initial script content"
                      language={toolCodeLanguage(formRuntime)}
                      rows={8}
                      placeholder={
                        formRuntime === "ts"
                          ? "// Optional TypeScript starter (leave empty for default template)"
                          : "#!/usr/bin/env sh\n# Optional shell starter (leave empty for default template)"
                      }
                      value={formContent}
                      onValueChange={setFormContent}
                    />
                  </Disclosure>
                )}

                {formError && (
                  <p role="alert" className="text-destructive text-sm">
                    {formError}
                  </p>
                )}

                <div className="flex items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setShowCreate(false);
                      setFormError(null);
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    disabled={busyKey === "create"}
                    disabledReason="Saving tool…"
                  >
                    {createMode === "linked" ? (
                      <>
                        <Link2 className="size-4" aria-hidden="true" />
                        {busyKey === "create" ? "Linking…" : "Link tool"}
                      </>
                    ) : (
                      <>
                        <Plus className="size-4" aria-hidden="true" />
                        {busyKey === "create" ? "Creating…" : "Create tool"}
                      </>
                    )}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        )}

        {/* Loading / Error / List */}
        {query.isPending ? (
          <PageLoader variant="compact" label="Loading tools…" />
        ) : query.isError && !query.data ? (
          <LoadProblem subject="tools" machine={machine} query={query} />
        ) : activeTools.length === 0 && archivedTools.length === 0 ? (
          <div
            data-slot="tools-empty"
            className="rounded-xl border border-dashed px-6 py-14 text-center"
          >
            <Wrench className="text-muted-foreground mx-auto mb-4 size-6" aria-hidden="true" />
            <h4 className="font-medium">No tools on {machine} yet</h4>
            <p className="text-muted-foreground mx-auto mt-2 max-w-sm text-sm leading-relaxed">
              Create a shell or TypeScript script, or link an existing script from disk so agents
              can invoke it from PATH.
            </p>
            <Button type="button" className="mt-5" onClick={() => setShowCreate(true)}>
              <Plus className="size-4" aria-hidden="true" />
              New or link tool
            </Button>
          </div>
        ) : (
          <div className="space-y-5">
            {/* Filter bar */}
            <div className="flex flex-wrap items-center gap-3">
              <div className="focus-within:ring-ring flex min-w-48 flex-1 items-center gap-2 rounded-lg border px-3 focus-within:ring-2 sm:max-w-72">
                <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                <input
                  aria-label="Search tools"
                  placeholder="Search tools…"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  className="placeholder:text-muted-foreground h-8 w-full min-w-0 bg-transparent text-sm outline-none"
                />
                {search && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    className="focus-visible:ring-ring rounded-sm outline-none focus-visible:ring-2"
                    onClick={() => setSearch("")}
                  >
                    <X className="text-muted-foreground size-4" aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className="w-full sm:w-56">
                <Select
                  aria-label="Tool scope"
                  options={scopes.map((s) => ({
                    value: s.value,
                    label: `${s.label} (${s.count})`,
                  }))}
                  value={toolScopeFilterValue(activeScope)}
                  onValueChange={(next) => setScope(parseToolScopeFilter(next))}
                />
              </div>
              <p role="status" className="text-muted-foreground text-xs sm:ml-auto">
                {filtered ? `${shownActive.length} of ${activeTools.length}` : activeTools.length}{" "}
                active {activeTools.length === 1 ? "tool" : "tools"}
              </p>
            </div>

            {/* Active tools list */}
            {shownActive.length > 0 ? (
              <Card className="gap-0 p-0 shadow-none">
                <ul aria-label="Active tools" className="divide-y">
                  {shownActive.map((tool) => {
                    const sourceKind = toolSourceKind(tool);
                    const rowBusy = busyKey !== null;
                    return (
                      <li
                        key={tool.id}
                        data-slot="tool-row"
                        data-tool={tool.id}
                        className="px-4 py-3"
                      >
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                          <div className="min-w-0 flex-1 basis-64">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium text-sm">{tool.name}</span>
                              <Badge variant="outline" className="font-mono">
                                {tool.runtime}
                              </Badge>
                              <Badge
                                variant={
                                  sourceKind === "system"
                                    ? "default"
                                    : sourceKind === "linked"
                                      ? "secondary"
                                      : "muted"
                                }
                              >
                                {sourceKind}
                              </Badge>
                              <code
                                title={`adi-mono tools run ${tool.id}`}
                                className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 font-mono text-xs"
                              >
                                .bin/{tool.bin_name}
                              </code>
                              {tool.project && (
                                <Badge variant="secondary" className="font-mono">
                                  {tool.project}
                                </Badge>
                              )}
                            </div>
                            {tool.description && (
                              <p className="text-muted-foreground mt-1 text-sm">
                                {tool.description}
                              </p>
                            )}
                            <p className="text-muted-foreground mt-1 font-mono text-xs break-all">
                              {tool.path ? tool.path : `id: ${shortToolId(tool.id)}`}
                            </p>
                          </div>

                          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => void executeTool(tool, "", "")}
                            >
                              <Play className="size-3.5" aria-hidden="true" />
                              Run
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => void openScriptEditor(tool)}
                            >
                              <Code2 className="size-3.5" aria-hidden="true" />
                              Edit
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={rowBusy}
                              disabledReason="Wait for the current action to finish."
                              onClick={() => void handleArchive(tool)}
                            >
                              <Archive className="size-3.5" aria-hidden="true" />
                              Archive
                            </Button>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </Card>
            ) : (
              <div className="rounded-xl border border-dashed py-10 text-center">
                <h4 className="font-medium">
                  {activeTools.length === 0 ? "No active tools" : "No tools match your filter"}
                </h4>
                {filtered && (
                  <Button
                    type="button"
                    variant="outline"
                    className="mt-4"
                    onClick={() => {
                      setSearch("");
                      setScope("all");
                    }}
                  >
                    Reset filters
                  </Button>
                )}
              </div>
            )}

            {/* Archived tools */}
            {archivedTools.length > 0 && (
              <Disclosure
                title="Archived tools"
                summary={`${archivedTools.length} archived`}
                slot="tools-archived"
                contentClassName="p-0"
              >
                <ul aria-label="Archived tools" className="divide-y">
                  {archivedTools.map((tool) => {
                    const sourceKind = toolSourceKind(tool);
                    const rowBusy = busyKey !== null;
                    return (
                      <li
                        key={tool.id}
                        data-slot="tool-archived-row"
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-muted-foreground text-sm font-medium">
                              {tool.name}
                            </span>
                            <Badge variant="outline" className="font-mono">
                              {tool.runtime}
                            </Badge>
                            <Badge variant="muted">{sourceKind}</Badge>
                            {tool.project && (
                              <Badge variant="secondary" className="font-mono">
                                {tool.project}
                              </Badge>
                            )}
                          </div>
                          <p className="text-muted-foreground mt-0.5 font-mono text-xs break-all">
                            {tool.path ? tool.path : shortToolId(tool.id)}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={rowBusy}
                            disabledReason="Wait for the current action to finish."
                            onClick={() => void handleUnarchive(tool)}
                          >
                            <RotateCcw className="size-3.5" aria-hidden="true" />
                            Restore
                          </Button>
                          {!tool.system && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="text-destructive hover:text-destructive"
                              disabled={rowBusy}
                              disabledReason="Wait for the current action to finish."
                              onClick={() => {
                                setDeleteError(null);
                                setConfirmDelete(tool);
                              }}
                            >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                              Delete
                            </Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </Disclosure>
            )}
          </div>
        )}

        {confirmDelete && (
          <ConfirmDialog
            title={`Delete tool “${confirmDelete.name}”?`}
            confirmLabel="Delete permanently"
            busy={busyKey === `remove:${confirmDelete.id}`}
            error={deleteError}
            onConfirm={() => void handleConfirmRemove()}
            onClose={() => {
              setConfirmDelete(null);
              setDeleteError(null);
            }}
          >
            <p>
              Permanently deletes tool{" "}
              <code className="font-mono">{shortToolId(confirmDelete.id)}</code> and its manifest
              {confirmDelete.linked
                ? ". The linked target file on disk will not be touched."
                : " along with its owned script file. This cannot be undone."}
            </p>
          </ConfirmDialog>
        )}
      </SettingsSection>
    </div>
  );
}

export function ToolsSettings() {
  const [source] = useSettingsSource();
  return <ToolsSection key={source ?? ""} source={source} />;
}
