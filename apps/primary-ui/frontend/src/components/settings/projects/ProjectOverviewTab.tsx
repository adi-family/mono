import { useMemo, useState, type FormEvent } from "react";
import { ArrowUp, ArrowUpRight, FolderPlus } from "lucide-react";
import { Link } from "react-router-dom";

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Field,
  Input,
} from "@design-system/ui";

import {
  buildProjectQuickLinks,
  createProject,
  formatUnixDate,
  isProjectArchived,
  projectHref,
  type ProjectDetail,
  type ProjectsState,
} from "../../../lib/projects";
import { Fact } from "../shared";

export function ProjectOverviewTab({
  source,
  detail,
  onCreatedSubproject,
  onError,
}: {
  source?: string;
  detail: ProjectDetail;
  onCreatedSubproject: (state: ProjectsState, name: string) => void;
  onError: (msg: string) => void;
}) {
  const [subName, setSubName] = useState("");
  const [busy, setBusy] = useState(false);

  const quickLinks = useMemo(() => buildProjectQuickLinks(detail.id), [detail.id]);
  const servicesLine = detail.has_hive
    ? `${detail.services.length} in .adi/hive.yaml`
    : "no .adi/hive.yaml yet";

  async function handleAddSubproject(event: FormEvent) {
    event.preventDefault();
    const trimmed = subName.trim();
    if (!trimmed) {
      onError("A sub-project name is required.");
      return;
    }
    setBusy(true);
    try {
      const next = await createProject(source, {
        name: trimmed,
        description: null,
        parent: detail.id,
      });
      setSubName("");
      onCreatedSubproject(next, trimmed);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "Failed to create sub-project.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      {/* Metadata card */}
      <Card data-slot="project-overview-card" className="gap-4 py-4 shadow-none">
        <CardHeader className="px-4">
          <CardTitle className="text-base">Overview</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 px-4">
          {detail.description && (
            <p className="text-muted-foreground text-sm leading-relaxed">{detail.description}</p>
          )}
          <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Fact label="Slug">
              <code className="font-mono text-xs">{detail.id}</code>
            </Fact>
            <Fact label="Directory">
              <code className="font-mono text-xs">~/.adi/mono/projects/{detail.id}</code>
            </Fact>
            {detail.parent && (
              <Fact label="Parent">
                <Link
                  to={projectHref(detail.parent)}
                  className="text-primary inline-flex items-center gap-1 font-mono text-xs underline-offset-4 hover:underline"
                >
                  <ArrowUp className="size-3" aria-hidden="true" />
                  {detail.parent}
                </Link>
              </Fact>
            )}
            <Fact label="Created">{formatUnixDate(detail.created_at)}</Fact>
            {detail.archived_at ? (
              <Fact label="Archived">{formatUnixDate(detail.archived_at)}</Fact>
            ) : null}
            <Fact label="Services">{servicesLine}</Fact>
          </dl>
        </CardContent>
      </Card>

      {/* Quick navigation links */}
      <Card data-slot="project-quick-links" className="gap-3 py-4 shadow-none">
        <CardHeader className="px-4">
          <CardTitle className="text-base">Scoped views</CardTitle>
        </CardHeader>
        <CardContent className="px-4">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {quickLinks.map((item) => (
              <Link
                key={item.id}
                to={item.to}
                className="hover:bg-accent/50 focus-visible:ring-ring flex items-center justify-between gap-2 rounded-lg border px-3 py-2.5 transition-colors outline-none focus-visible:ring-2"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium">{item.label}</p>
                  <p className="text-muted-foreground truncate text-xs">{item.description}</p>
                </div>
                <ArrowUpRight
                  className="text-muted-foreground size-3.5 shrink-0"
                  aria-hidden="true"
                />
              </Link>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Sub-projects */}
      <Card data-slot="project-subprojects" className="gap-4 py-4 shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
          <CardTitle className="text-base">Sub-projects</CardTitle>
          <span className="text-muted-foreground text-xs">Nested directly under this project</span>
        </CardHeader>
        <CardContent className="space-y-4 px-4">
          {detail.subprojects.length === 0 ? (
            <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-5 text-center text-sm">
              No sub-projects yet — create one below.
            </p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {detail.subprojects.map((sub) => (
                <li
                  key={sub.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Link
                      to={projectHref(sub.id)}
                      className="text-sm font-medium underline-offset-4 hover:underline"
                    >
                      {sub.name}
                    </Link>
                    <code className="text-muted-foreground font-mono text-xs">{sub.id}</code>
                    {isProjectArchived(sub) ? (
                      <Badge variant="muted">Archived</Badge>
                    ) : (
                      <Badge variant="success">Active</Badge>
                    )}
                  </div>
                  <span className="text-muted-foreground text-xs">
                    {formatUnixDate(sub.created_at)}
                  </span>
                </li>
              ))}
            </ul>
          )}

          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => void handleAddSubproject(e)}
          >
            <Field label="Quick add sub-project" className="min-w-48 flex-1">
              {(control) => (
                <Input
                  {...control}
                  placeholder="My sub-project"
                  value={subName}
                  onChange={(event) => setSubName(event.target.value)}
                />
              )}
            </Field>
            <Button
              type="submit"
              disabled={busy || !subName.trim()}
              disabledReason={busy ? "Creating sub-project…" : "Enter a sub-project name."}
            >
              <FolderPlus className="size-4" aria-hidden="true" />
              {busy ? "Adding…" : "Add sub-project"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
