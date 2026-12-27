import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  CornerDownRight,
  Folder,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";

import { Button, Card, SettingsSection } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import {
  archiveProject,
  filterProjects,
  formatRenameSummary,
  formatUnixDate,
  isProjectArchived,
  loadProjects,
  parseProjectTab,
  projectHref,
  projectsKey,
  projectTreeRows,
  removeProject,
  renameProject,
  unarchiveProject,
  type Project,
  type ProjectsState,
} from "../../lib/projects";
import { settingsProjectsKey } from "../../lib/settings-api";
import { useSettingsSource } from "../../lib/settings-source";
import { PageLoader } from "../PageLoader";
import { ConfirmDialog } from "./ConfirmDialog";
import { ProjectCreateForm } from "./projects/ProjectCreateForm";
import { ProjectDetailView } from "./projects/ProjectDetailView";
import { RenameProjectDialog } from "./projects/RenameProjectDialog";
import { Disclosure, LoadProblem, Messages } from "./shared";

function ProjectsSection({ source }: { source?: string }) {
  const cache = useQueryClient();
  const [params] = useSearchParams();
  const selectedProjectId = params.get("project")?.trim() || null;
  const activeTab = parseProjectTab(params.get("tab"));
  const machine = source ? sourceName(source) : "this machine";

  const query = useQuery({
    queryKey: projectsKey(source),
    queryFn: loadProjects(source),
    refetchInterval: 30_000,
    retry: false,
  });

  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);

  // Rename & delete dialogs
  const [renameTarget, setRenameTarget] = useState<Project | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  function syncProjectsState(state: ProjectsState) {
    cache.setQueryData(projectsKey(source), state);
    cache.setQueryData(
      settingsProjectsKey(source),
      state.projects.filter((p) => !isProjectArchived(p)),
    );
  }

  if (selectedProjectId) {
    return (
      <ProjectDetailView
        key={selectedProjectId}
        source={source}
        machine={machine}
        projectId={selectedProjectId}
        tab={activeTab}
        onSyncProjects={syncProjectsState}
      />
    );
  }

  const allProjects = query.data?.projects ?? [];
  const activeProjects = allProjects.filter((p) => !isProjectArchived(p));
  const archivedProjects = allProjects.filter((p) => isProjectArchived(p));

  const filteredActive = filterProjects(activeProjects, search);
  const filteredArchived = filterProjects(archivedProjects, search);
  const activeRows = projectTreeRows(filteredActive);
  const archivedRows = projectTreeRows(filteredArchived);
  const parentTreeOptions = [
    { value: "", label: "None (top level)" },
    ...projectTreeRows(activeProjects).map(({ depth, project }) => ({
      value: project.id,
      label: `${"\u00a0\u00a0".repeat(depth)}${project.name} (${project.id})`,
    })),
  ];

  async function handleArchive(project: Project) {
    setBusyKey(`archive:${project.id}`);
    setError(null);
    setNotice(null);
    try {
      const next = await archiveProject(source, project.id);
      syncProjectsState(next);
      setNotice(`Archived “${project.name}”.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to archive project.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUnarchive(project: Project) {
    setBusyKey(`unarchive:${project.id}`);
    setError(null);
    setNotice(null);
    try {
      const next = await unarchiveProject(source, project.id);
      syncProjectsState(next);
      setNotice(`Restored “${project.name}”.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to restore project.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmRename(newId: string) {
    if (!renameTarget) return;
    setBusyKey(`rename:${renameTarget.id}`);
    setRenameError(null);
    setError(null);
    try {
      const report = await renameProject(source, { id: renameTarget.id, new_id: newId });
      syncProjectsState(report.projects);
      const summary = formatRenameSummary(report);
      setNotice(summary.notice);
      if (summary.warning) setError(summary.warning);
      setRenameTarget(null);
    } catch (cause) {
      setRenameError(cause instanceof Error ? cause.message : "Failed to rename project.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setBusyKey(`remove:${deleteTarget.id}`);
    setDeleteError(null);
    try {
      const next = await removeProject(source, deleteTarget.id);
      syncProjectsState(next);
      setNotice(`Deleted project “${deleteTarget.name}”.`);
      setDeleteTarget(null);
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : "Failed to delete project.");
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <SettingsSection
      data-slot="settings-projects"
      title="Projects"
      description="Registered project workspaces, nested sub-projects, Hive services, lifecycle hooks, and project-scoped files."
      actions={
        <Button
          type="button"
          data-slot="project-new"
          variant={showCreate ? "outline" : "default"}
          onClick={() => setShowCreate((open) => !open)}
        >
          {showCreate ? (
            <>
              <X className="size-4" aria-hidden="true" />
              Close form
            </>
          ) : (
            <>
              <Plus className="size-4" aria-hidden="true" />
              New project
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
        slotPrefix="projects"
      />

      {showCreate && (
        <ProjectCreateForm
          source={source}
          parentTreeOptions={parentTreeOptions}
          onCreated={(next, projectName) => {
            syncProjectsState(next);
            setShowCreate(false);
            setNotice(`Created project “${projectName}”.`);
          }}
          onCancel={() => setShowCreate(false)}
        />
      )}

      {query.isPending ? (
        <PageLoader variant="compact" label="Loading projects…" />
      ) : query.isError && !query.data ? (
        <LoadProblem subject="projects" machine={machine} query={query} />
      ) : activeProjects.length === 0 && archivedProjects.length === 0 ? (
        <div
          data-slot="projects-empty"
          className="rounded-xl border border-dashed px-6 py-14 text-center"
        >
          <Folder className="text-muted-foreground mx-auto mb-4 size-6" aria-hidden="true" />
          <h4 className="font-medium">No projects on {machine} yet</h4>
          <p className="text-muted-foreground mx-auto mt-2 max-w-sm text-sm leading-relaxed">
            Register a project to organize workspaces, Hive services, hooks, agents, and secrets.
          </p>
          <Button type="button" className="mt-5" onClick={() => setShowCreate(true)}>
            <Plus className="size-4" aria-hidden="true" />
            New project
          </Button>
        </div>
      ) : (
        <div className="space-y-5">
          {/* Search bar */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="focus-within:ring-ring flex min-w-48 flex-1 items-center gap-2 rounded-lg border px-3 focus-within:ring-2 sm:max-w-72">
              <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
              <input
                aria-label="Search projects"
                placeholder="Search projects…"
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
            <p role="status" className="text-muted-foreground text-xs sm:ml-auto">
              {search.trim()
                ? `${activeRows.length} of ${activeProjects.length}`
                : activeProjects.length}{" "}
              active {activeProjects.length === 1 ? "project" : "projects"}
            </p>
          </div>

          {/* Active projects tree */}
          {activeRows.length > 0 ? (
            <Card className="gap-0 p-0 shadow-none">
              <ul aria-label="Active projects" className="divide-y">
                {activeRows.map(({ depth, project }) => {
                  const rowBusy = busyKey !== null;
                  return (
                    <li
                      key={project.id}
                      data-slot="project-row"
                      data-project={project.id}
                      className="px-4 py-3"
                    >
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                        <div
                          className="min-w-0 flex-1 basis-64"
                          style={{ paddingLeft: `${depth * 20}px` }}
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            {depth > 0 && (
                              <CornerDownRight
                                className="text-muted-foreground size-3.5 shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            <Link
                              to={projectHref(project.id)}
                              className="focus-visible:ring-ring rounded-sm text-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2"
                            >
                              {project.name}
                            </Link>
                            <code className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 font-mono text-xs">
                              {project.id}
                            </code>
                          </div>
                          {project.description && (
                            <p className="text-muted-foreground mt-1 text-sm">
                              {project.description}
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <span className="text-muted-foreground mr-1 text-xs tabular-nums">
                            {formatUnixDate(project.created_at)}
                          </span>
                          <Button asChild size="sm" variant="outline">
                            <Link to={projectHref(project.id)}>Open</Link>
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={rowBusy}
                            disabledReason="Wait for current action to finish."
                            onClick={() => {
                              setRenameError(null);
                              setRenameTarget(project);
                            }}
                          >
                            <Pencil className="size-3.5" aria-hidden="true" />
                            Rename
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={rowBusy}
                            disabledReason="Wait for current action to finish."
                            onClick={() => void handleArchive(project)}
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
                {activeProjects.length === 0 ? "No active projects" : "No projects match"}
              </h4>
              {search.trim() && (
                <Button
                  type="button"
                  variant="outline"
                  className="mt-4"
                  onClick={() => setSearch("")}
                >
                  Clear search
                </Button>
              )}
            </div>
          )}

          {/* Archived projects */}
          {archivedProjects.length > 0 && (
            <Disclosure
              title="Archived projects"
              summary={`${archivedProjects.length} archived`}
              slot="projects-archived"
              contentClassName="p-0"
            >
              {archivedRows.length === 0 ? (
                <p className="text-muted-foreground px-4 py-6 text-center text-sm">
                  No archived projects match “{search}”.
                </p>
              ) : (
                <ul aria-label="Archived projects" className="divide-y">
                  {archivedRows.map(({ depth, project }) => {
                    const rowBusy = busyKey !== null;
                    return (
                      <li
                        key={project.id}
                        data-slot="project-archived-row"
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="min-w-0 flex-1" style={{ paddingLeft: `${depth * 20}px` }}>
                          <div className="flex flex-wrap items-center gap-2">
                            {depth > 0 && (
                              <CornerDownRight
                                className="text-muted-foreground size-3.5 shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            <Link
                              to={projectHref(project.id)}
                              className="text-muted-foreground text-sm font-medium underline-offset-4 hover:underline"
                            >
                              {project.name}
                            </Link>
                            <code className="text-muted-foreground font-mono text-xs">
                              {project.id}
                            </code>
                          </div>
                          <p className="text-muted-foreground mt-0.5 text-xs">
                            Archived {formatUnixDate(project.archived_at ?? project.created_at)}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={rowBusy}
                            disabledReason="Wait for current action to finish."
                            onClick={() => void handleUnarchive(project)}
                          >
                            <RotateCcw className="size-3.5" aria-hidden="true" />
                            Restore
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="text-destructive hover:text-destructive"
                            disabled={rowBusy}
                            disabledReason="Wait for current action to finish."
                            onClick={() => {
                              setDeleteError(null);
                              setDeleteTarget(project);
                            }}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                            Delete
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Disclosure>
          )}
        </div>
      )}

      {renameTarget && (
        <RenameProjectDialog
          project={{ id: renameTarget.id, name: renameTarget.name }}
          busy={busyKey === `rename:${renameTarget.id}`}
          error={renameError}
          onConfirm={(newId) => void handleConfirmRename(newId)}
          onClose={() => {
            setRenameTarget(null);
            setRenameError(null);
          }}
        />
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={`Delete project “${deleteTarget.name}”?`}
          confirmLabel="Delete permanently"
          busy={busyKey === `remove:${deleteTarget.id}`}
          error={deleteError}
          onConfirm={() => void handleConfirmDelete()}
          onClose={() => {
            setDeleteTarget(null);
            setDeleteError(null);
          }}
        >
          <p>
            Permanently deletes project <code className="font-mono">{deleteTarget.id}</code>. This
            action cannot be undone.
          </p>
        </ConfirmDialog>
      )}
    </SettingsSection>
  );
}

export function ProjectsSettings() {
  const [source] = useSettingsSource();
  return <ProjectsSection key={source ?? ""} source={source} />;
}
