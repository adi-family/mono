import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArrowLeft, ArrowUp, LoaderCircle, Pencil, RotateCcw, Trash2 } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";

import { Badge, Button, SettingsSection, cn } from "@design-system/ui";

import {
  archiveProject,
  formatRenameSummary,
  isProjectArchived,
  loadProjectDetail,
  PROJECT_TABS,
  projectDetailKey,
  projectHref,
  removeProject,
  renameProject,
  unarchiveProject,
  type ProjectsState,
  type ProjectTab,
} from "../../../lib/projects";
import { ConfirmDialog } from "../ConfirmDialog";
import { LoadProblem, Messages } from "../shared";
import { ProjectFilesTab } from "./ProjectFilesTab";
import { ProjectOverviewTab } from "./ProjectOverviewTab";
import { ProjectServicesTab } from "./ProjectServicesTab";
import { ProjectWorkspacesTab } from "./ProjectWorkspacesTab";
import { RenameProjectDialog } from "./RenameProjectDialog";

export function ProjectDetailView({
  source,
  machine,
  projectId,
  tab,
  onSyncProjects,
}: {
  source?: string;
  machine: string;
  projectId: string;
  tab: ProjectTab;
  onSyncProjects: (state: ProjectsState) => void;
}) {
  const navigate = useNavigate();
  const cache = useQueryClient();

  const detailQuery = useQuery({
    queryKey: projectDetailKey(source, projectId),
    queryFn: loadProjectDetail(source, projectId),
    retry: false,
  });

  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showRename, setShowRename] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [showDelete, setShowDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    setNotice(null);
    setError(null);
  }, [projectId]);

  async function reloadDetail() {
    await cache.invalidateQueries({ queryKey: projectDetailKey(source, projectId) });
  }

  async function handleArchiveToggle(archived: boolean) {
    setBusyAction("archive");
    setError(null);
    setNotice(null);
    try {
      const next = archived
        ? await unarchiveProject(source, projectId)
        : await archiveProject(source, projectId);
      onSyncProjects(next);
      await reloadDetail();
      setNotice(archived ? `Restored project “${projectId}”.` : `Archived project “${projectId}”.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to update project status.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRename(newId: string) {
    setBusyAction("rename");
    setRenameError(null);
    setError(null);
    try {
      const report = await renameProject(source, { id: projectId, new_id: newId });
      onSyncProjects(report.projects);
      const summary = formatRenameSummary(report);
      setShowRename(false);
      navigate(projectHref(report.id, tab), { replace: true });
      setNotice(summary.notice);
      if (summary.warning) setError(summary.warning);
    } catch (cause) {
      setRenameError(cause instanceof Error ? cause.message : "Failed to rename project.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDelete() {
    setBusyAction("delete");
    setDeleteError(null);
    try {
      const next = await removeProject(source, projectId);
      onSyncProjects(next);
      setShowDelete(false);
      navigate(projectHref(), { replace: true });
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : "Failed to delete project.");
    } finally {
      setBusyAction(null);
    }
  }

  const detail = detailQuery.data;
  const archived = detail ? isProjectArchived(detail) : false;

  return (
    <SettingsSection
      data-slot="settings-project-detail"
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          <Button asChild variant="ghost" size="sm" className="-ml-2">
            <Link to={projectHref()}>
              <ArrowLeft className="size-4" aria-hidden="true" />
              Projects
            </Link>
          </Button>
          <span>{detail?.name ?? projectId}</span>
          <Badge variant="outline" className="font-mono">
            {projectId}
          </Badge>
          {archived && <Badge variant="muted">Archived</Badge>}
        </span>
      }
      actions={
        detail && (
          <div className="flex flex-wrap items-center gap-1.5">
            {detail.parent && (
              <Button asChild size="sm" variant="outline">
                <Link to={projectHref(detail.parent)}>
                  <ArrowUp className="size-3.5" aria-hidden="true" />
                  {detail.parent}
                </Link>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setRenameError(null);
                setShowRename(true);
              }}
            >
              <Pencil className="size-3.5" aria-hidden="true" />
              Rename slug
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busyAction !== null}
              disabledReason="Wait for current action to finish."
              onClick={() => void handleArchiveToggle(archived)}
            >
              {archived ? (
                <>
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  Restore
                </>
              ) : (
                <>
                  <Archive className="size-3.5" aria-hidden="true" />
                  Archive
                </>
              )}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              onClick={() => {
                setDeleteError(null);
                setShowDelete(true);
              }}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              Delete
            </Button>
          </div>
        )
      }
    >
      <Messages
        actions={{
          notice,
          error,
          clear: (message) => (message === "notice" ? setNotice(null) : setError(null)),
        }}
        slotPrefix="project-detail"
      />

      {/* Tab strip */}
      <nav
        aria-label="Project detail sections"
        data-slot="project-tabs"
        className="mb-5 flex flex-wrap gap-1 border-b pb-2"
      >
        {PROJECT_TABS.map((item) => {
          const active = tab === item.id;
          return (
            <Link
              key={item.id}
              to={projectHref(projectId, item.id)}
              aria-current={active ? "page" : undefined}
              className={cn(
                "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                active
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>

      {detailQuery.isPending ? (
        <p className="text-muted-foreground flex items-center gap-2 py-10 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
          Loading project…
        </p>
      ) : detailQuery.isError && !detail ? (
        <LoadProblem subject={`project ${projectId}`} machine={machine} query={detailQuery} />
      ) : detail ? (
        <>
          {tab === "overview" && (
            <ProjectOverviewTab
              source={source}
              detail={detail}
              onCreatedSubproject={(next, subName) => {
                onSyncProjects(next);
                void reloadDetail();
                setNotice(`Created sub-project “${subName}”.`);
              }}
              onError={setError}
            />
          )}
          {tab === "services" && (
            <ProjectServicesTab
              source={source}
              detail={detail}
              onDetailUpdated={(next) =>
                cache.setQueryData(projectDetailKey(source, projectId), next)
              }
              onReload={reloadDetail}
              onNotice={setNotice}
              onError={setError}
            />
          )}
          {tab === "workspaces" && (
            <ProjectWorkspacesTab
              source={source}
              projectId={detail.id}
              machine={machine}
              onNotice={setNotice}
              onError={setError}
            />
          )}
          {tab === "files" && (
            <ProjectFilesTab
              source={source}
              projectId={detail.id}
              machine={machine}
              onNotice={setNotice}
              onError={setError}
            />
          )}
        </>
      ) : null}

      {showRename && detail && (
        <RenameProjectDialog
          project={{ id: detail.id, name: detail.name }}
          busy={busyAction === "rename"}
          error={renameError}
          onConfirm={(newId) => void handleRename(newId)}
          onClose={() => {
            setShowRename(false);
            setRenameError(null);
          }}
        />
      )}

      {showDelete && detail && (
        <ConfirmDialog
          title={`Delete project “${detail.name}”?`}
          confirmLabel="Delete permanently"
          busy={busyAction === "delete"}
          error={deleteError}
          onConfirm={() => void handleDelete()}
          onClose={() => {
            setShowDelete(false);
            setDeleteError(null);
          }}
        >
          <p>
            Permanently deletes project <code className="font-mono">{detail.id}</code>. This action
            cannot be undone.
          </p>
        </ConfirmDialog>
      )}
    </SettingsSection>
  );
}
