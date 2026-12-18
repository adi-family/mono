import { AlertTriangle, ArrowUpRight } from "lucide-react";

import {
  elementSpec,
  installHref,
  type MarketplaceApp,
  type MarketplaceElement,
} from "../../lib/marketplace";

export interface PackageConfirmationRequest {
  title: string;
  description: string;
  path: string;
  body: unknown;
}

export interface DashboardRow {
  id: string;
  host?: string | null;
  archived_at?: number | null;
}

export function PackageInstalledSection({
  app,
  source,
  address,
  elements,
  dashboards,
  busy,
  onAct,
  onOpenInstall,
  onRequestConfirmation,
}: {
  app: MarketplaceApp;
  source?: string;
  address: { marketplace: string; slug: string };
  elements: readonly MarketplaceElement[];
  dashboards: readonly DashboardRow[] | undefined;
  busy: boolean;
  onAct: (path: string, body: unknown) => Promise<boolean>;
  onOpenInstall: (element?: string, project?: string) => void;
  onRequestConfirmation: (req: PackageConfirmationRequest) => void;
}) {
  const dashboardOf = (element: MarketplaceElement) =>
    element.kind === "dashboards" && element.id
      ? dashboards?.find((row) => row.id === element.id)
      : undefined;

  function missingElementsFor(project: string | null | undefined, alreadySpecs: Set<string>) {
    const bundleSpecs = new Set(
      (app.bundle?.installs ?? [])
        .filter((b) => (b.project ?? null) === (project ?? null))
        .flatMap((b) => b.elements.map(elementSpec)),
    );
    return elements.filter((el) => {
      const spec = elementSpec(el);
      return spec !== "project" && !alreadySpecs.has(spec) && !bundleSpecs.has(spec);
    });
  }

  const bundleProjects = new Set(
    (app.bundle?.installs ?? []).map((b) => b.project).filter((p): p is string => !!p),
  );

  return (
    <section
      aria-label={source ? `Installed on ${source}` : "Installed here"}
      data-slot="marketplace-installed"
    >
      <h3>{source ? `Installed on ${source}` : "Installed here"}</h3>
      {app.installs
        .filter((copy) => !copy.project || !bundleProjects.has(copy.project))
        .map((copy) => {
          const href = installHref(copy.host, source);
          const missing = missingElementsFor(
            copy.project,
            new Set([`dashboards/${app.slug}`, `dashboards/${copy.id}`]),
          );
          return (
            <div key={copy.id} className="st-installed-card">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h4 className="text-[15px] font-semibold">{copy.name}</h4>
                  <p className="mt-1 text-[13px] text-[var(--st-ink-3)]">
                    {copy.id}
                    {copy.project ? ` · Project: ${copy.project_name ?? copy.project}` : ""} ·{" "}
                    {copy.started ? "Started" : "Not started"} · {copy.commit.slice(0, 9)}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {copy.started && href ? (
                    <a
                      className="st-btn st-btn-sm"
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open <ArrowUpRight className="size-3.5" />
                    </a>
                  ) : (
                    !copy.started && (
                      <button
                        type="button"
                        disabled={busy}
                        className="st-btn st-btn-sm"
                        onClick={() => void onAct("start", { id: copy.id })}
                      >
                        Start
                      </button>
                    )
                  )}
                  {copy.outdated && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        className="st-btn st-btn-sm"
                        onClick={() => void onAct("update", { id: copy.id, force: false })}
                      >
                        Update
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        className="st-btn st-btn-sm st-btn-ghost"
                        onClick={() =>
                          onRequestConfirmation({
                            title: "Force update",
                            description: `Reset ${copy.name} to the published commit? Local changes and commits will be lost.`,
                            path: "update",
                            body: { id: copy.id, force: true },
                          })
                        }
                      >
                        Force update…
                      </button>
                    </>
                  )}
                </div>
              </div>
              {missing.length > 0 && (
                <div className="st-installed-list pt-3">
                  <p className="mb-2 text-[12px] text-[var(--st-ink-3)]">
                    Not installed in {copy.project_name ?? copy.project ?? "this copy"} yet
                  </p>
                  <ul>
                    {missing.map((el) => {
                      const spec = elementSpec(el);
                      return (
                        <li key={spec} className="st-installed-row">
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-medium">{el.name}</p>
                            <p className="text-[12px] text-[var(--st-ink-3)]">{el.kind}</p>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            className="st-btn st-btn-sm"
                            aria-label={`Install ${el.name} into ${copy.project_name ?? copy.project ?? "this copy"}`}
                            onClick={() => {
                              if (copy.project) {
                                void onAct("install", {
                                  ...address,
                                  element: spec,
                                  name: "",
                                  start: true,
                                  project: copy.project,
                                  new_project: null,
                                });
                              } else {
                                onOpenInstall(spec);
                              }
                            }}
                          >
                            {copy.project
                              ? `Add to ${copy.project_name ?? copy.project}`
                              : "Install"}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          );
        })}

      {app.bundle?.installs.map((copy) => {
        const legacyDashboards = copy.project
          ? app.installs.filter(
              (d) =>
                d.project === copy.project &&
                !copy.elements.some((e) => e.kind === "dashboards" && e.id === d.id),
            )
          : [];
        const totalElements = copy.elements.length + legacyDashboards.length;
        const missing = missingElementsFor(
          copy.project,
          new Set([
            ...copy.elements.map(elementSpec),
            ...legacyDashboards.flatMap((d) => [`dashboards/${app.slug}`, `dashboards/${d.id}`]),
          ]),
        );
        const scopeLabel = copy.project_name ?? copy.project ?? "global scope";
        return (
          <div key={copy.project ?? "global"} className="st-installed-card">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h4 className="text-[15px] font-semibold">
                  {copy.project_name ?? copy.project ?? "Globally"}
                </h4>
                <p className="mt-1 text-[13px] text-[var(--st-ink-3)]">
                  {totalElements} {totalElements === 1 ? "element" : "elements"} ·{" "}
                  {copy.commit.slice(0, 9)}
                </p>
              </div>
              {copy.outdated && (
                <button
                  type="button"
                  disabled={busy}
                  className="st-btn st-btn-sm"
                  onClick={() =>
                    void onAct("bundle/update", {
                      ...address,
                      project: copy.project ?? null,
                      force: [],
                    })
                  }
                >
                  Update
                </button>
              )}
            </div>
            {copy.missing_secrets.length > 0 && (
              <div className="st-notice st-notice-err mt-3 flex items-start gap-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>Missing secrets: {copy.missing_secrets.join(", ")}</span>
              </div>
            )}
            <ul className="st-installed-list">
              {legacyDashboards.map((dash) => {
                const href = installHref(dash.host, source);
                return (
                  <li key={`legacy-${dash.id}`} className="st-installed-row">
                    <div>
                      <p className="text-sm font-medium">{dash.name}</p>
                      <p className="mt-0.5 text-[12px] text-[var(--st-ink-3)]">
                        {dash.id} · {dash.started ? "Started" : "Not started"} ·{" "}
                        {dash.commit.slice(0, 9)}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {dash.started && href ? (
                        <a
                          className="st-btn st-btn-sm"
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Open <ArrowUpRight className="size-3.5" />
                        </a>
                      ) : (
                        !dash.started && (
                          <button
                            type="button"
                            disabled={busy}
                            className="st-btn st-btn-sm"
                            onClick={() => void onAct("start", { id: dash.id })}
                          >
                            Start
                          </button>
                        )
                      )}
                      {dash.outdated && (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            className="st-btn st-btn-sm"
                            aria-label={`Update ${dash.name}`}
                            onClick={() => void onAct("update", { id: dash.id, force: false })}
                          >
                            Update
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            className="st-btn st-btn-sm st-btn-ghost"
                            aria-label={`Force update ${dash.name}`}
                            onClick={() =>
                              onRequestConfirmation({
                                title: "Force update",
                                description: `Reset ${dash.name} to the published commit? Local changes and commits will be lost.`,
                                path: "update",
                                body: { id: dash.id, force: true },
                              })
                            }
                          >
                            Force update…
                          </button>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
              {copy.elements.map((element) => {
                const dashboard = dashboardOf(element);
                const dashboardHref =
                  dashboard && dashboard.archived_at == null
                    ? installHref(dashboard.host, source)
                    : null;
                const started = dashboard ? dashboard.archived_at == null : element.started;
                return (
                  <li key={elementSpec(element)} className="st-installed-row">
                    <div>
                      <p className="text-sm font-medium">{element.name}</p>
                      <p className="mt-0.5 text-[12px] text-[var(--st-ink-3)]">
                        {element.id ?? elementSpec(element)}
                        {started === null || started === undefined
                          ? ""
                          : started
                            ? " · Started"
                            : " · Not started"}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {element.kind === "services" && !element.started && (
                        <button
                          type="button"
                          disabled={busy}
                          className="st-btn st-btn-sm"
                          onClick={() =>
                            void onAct("start-service", {
                              ...address,
                              name: element.name,
                              project: copy.project ?? null,
                            })
                          }
                        >
                          Start
                        </button>
                      )}
                      {dashboard &&
                        element.id &&
                        (dashboard.archived_at == null ? (
                          dashboardHref && (
                            <a
                              className="st-btn st-btn-sm"
                              href={dashboardHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`Open ${element.name}`}
                            >
                              Open <ArrowUpRight className="size-3.5" />
                            </a>
                          )
                        ) : (
                          <button
                            type="button"
                            disabled={busy}
                            className="st-btn st-btn-sm"
                            aria-label={`Start ${element.name}`}
                            onClick={() => void onAct("start", { id: element.id })}
                          >
                            Start
                          </button>
                        ))}
                      {copy.outdated && (
                        <button
                          type="button"
                          disabled={busy}
                          className="st-btn st-btn-sm st-btn-ghost"
                          aria-label={`Force update ${element.name}`}
                          onClick={() =>
                            onRequestConfirmation({
                              title: "Force update",
                              description: `Overwrite local changes to ${elementSpec(element)} in ${copy.project_name ?? copy.project ?? "global scope"}?`,
                              path: "bundle/update",
                              body: {
                                ...address,
                                project: copy.project ?? null,
                                force: [elementSpec(element)],
                              },
                            })
                          }
                        >
                          Force update…
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        className="st-btn st-btn-sm st-btn-ghost"
                        aria-label={`Uninstall ${element.name}`}
                        onClick={() =>
                          onRequestConfirmation({
                            title: "Uninstall element",
                            description: `Uninstall ${elementSpec(element)} from ${copy.project_name ?? copy.project ?? "global scope"}? Other elements and copies remain installed.`,
                            path: "uninstall",
                            body: {
                              ...address,
                              project: copy.project ?? null,
                              element: elementSpec(element),
                            },
                          })
                        }
                      >
                        Uninstall…
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
            {missing.length > 0 && (
              <div className="st-installed-list pt-3">
                <p className="mb-2 text-[12px] text-[var(--st-ink-3)]">
                  Not installed in {scopeLabel} yet
                </p>
                <ul>
                  {missing.map((el) => {
                    const spec = elementSpec(el);
                    return (
                      <li key={spec} className="st-installed-row">
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium">{el.name}</p>
                          <p className="text-[12px] text-[var(--st-ink-3)]">{el.kind}</p>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          className="st-btn st-btn-sm"
                          aria-label={`Add ${el.name} to ${scopeLabel}`}
                          onClick={() =>
                            void onAct("install", {
                              ...address,
                              element: spec,
                              name: "",
                              start: true,
                              project: copy.project ?? null,
                              new_project: null,
                            })
                          }
                        >
                          Add to {scopeLabel}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
