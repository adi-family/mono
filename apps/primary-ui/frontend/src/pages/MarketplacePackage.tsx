import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  GitBranch,
  GitCommitHorizontal,
  Layers,
  LoaderCircle,
  Package,
} from "lucide-react";
import { useForm } from "react-hook-form";
import { Badge, Button, Card, cn } from "@design-system/ui";
import { ChatMarkdown } from "../components/ChatMarkdown";
import { CatalogImage, elementKindMeta, imageUrl } from "./Marketplace";
import { sourceName } from "../lib/app-chat-sources";
import {
  elementSpec,
  hasDashboardElements,
  installHref,
  loadDashboards,
  loadMarketplace,
  marketplaceDashboardsKey,
  marketplaceKey,
  marketplaceProjectsKey,
  marketplaceRequest,
  type MarketplaceApp,
  type MarketplaceElement,
  type MarketplaceState,
} from "../lib/marketplace";
import { useMarketplaceSource } from "../lib/marketplace-source";

const inputClass =
  "border-input bg-background focus-visible:ring-ring h-10 w-full rounded-md border px-3 text-sm outline-none focus-visible:ring-2";

function Dialog({
  title,
  onClose,
  busy,
  children,
}: {
  title: string;
  onClose: () => void;
  busy: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.showModal();
    return () => {
      ref.current?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 max-h-[90dvh] w-[calc(100vw_-_2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border p-6 shadow-xl backdrop:bg-black/50"
    >
      <h2 className="mb-5 text-lg font-semibold">{title}</h2>
      {children}
    </dialog>
  );
}

type MarketplaceInstallValues = {
  destination: "new" | "existing" | "global";
  projectName: string;
  project: string;
  name: string;
  start: boolean;
};

type MarketplaceProjectsData = {
  projects: { id: string; name: string; archived_at?: number | null }[];
};

function MarketplaceInstallForm({
  app,
  machine,
  legacy,
  element,
  defaultProject,
  busy,
  error,
  projects,
  onCancel,
  onInstall,
}: {
  app: MarketplaceApp;
  machine: string;
  legacy: boolean;
  element?: string;
  defaultProject?: string;
  busy: boolean;
  error: string | null;
  projects: UseQueryResult<MarketplaceProjectsData>;
  onCancel: () => void;
  onInstall: (values: MarketplaceInstallValues) => Promise<void>;
}) {
  const { register, handleSubmit, watch } = useForm<MarketplaceInstallValues>({
    defaultValues: {
      destination: defaultProject ? "existing" : "new",
      projectName: app.elements.find((item) => item.kind === "project")?.name ?? app.name,
      project: defaultProject ?? "",
      name: app.name,
      start: true,
    },
  });
  const destination = watch("destination");
  const projectName = watch("projectName");
  const project = watch("project");
  const name = watch("name");
  const disabled = {
    disabled: busy,
    disabledReason: "Wait for the current marketplace action to finish.",
  };

  return (
    <form
      data-slot="marketplace-install-form"
      className="space-y-5"
      aria-busy={busy}
      onSubmit={handleSubmit(onInstall)}
    >
      {element && <p className="text-muted-foreground text-sm">Installing {element} on its own.</p>}
      <fieldset disabled={busy} className="space-y-4">
        <legend className="mb-3 text-sm font-medium">Where should this be installed?</legend>
        {(
          [
            ["new", "A new project"],
            ["existing", "An existing project"],
            ...(app.require_project ? [] : ([["global", "Globally"]] as const)),
          ] as const
        ).map(([value, label]) => (
          <label key={value} className="flex items-center gap-2 text-sm">
            <input type="radio" value={value} {...register("destination")} />
            {label}
          </label>
        ))}
        {app.require_project && (
          <p className="text-muted-foreground text-sm">{app.name} only installs into a project.</p>
        )}
        {destination === "new" && (
          <label className="block space-y-2 text-sm">
            <span>Project name</span>
            <input
              aria-label="Project name"
              required
              {...register("projectName", { required: true })}
              className={inputClass}
            />
          </label>
        )}
        {destination === "existing" && (
          <>
            <label className="block space-y-2 text-sm">
              <span>Project</span>
              {/* Controlled on purpose. The project list loads only once this dialog is open, and
                  when it arrives the stand-in option for `defaultProject` is replaced by the real
                  one: an uncontrolled select falls back to "Choose a project" at that point while
                  the form still holds the id, so the button stays enabled and the browser's own
                  required-field prompt blocks the submit. */}
              <select
                aria-label="Project"
                required
                {...register("project", { required: true })}
                value={project}
                className={inputClass}
              >
                <option value="">
                  {projects.isPending ? "Loading projects…" : "Choose a project"}
                </option>
                {defaultProject &&
                  !projects.data?.projects.some(
                    (item) => !item.archived_at && item.id === defaultProject,
                  ) && (
                    <option key={defaultProject} value={defaultProject}>
                      {defaultProject}
                    </option>
                  )}
                {projects.data?.projects
                  .filter((item) => !item.archived_at)
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
              </select>
            </label>
            {projects.isError && (
              <p role="alert" className="text-destructive text-sm">
                Couldn’t load projects.{" "}
                <button type="button" className="underline" onClick={() => void projects.refetch()}>
                  Try again
                </button>
              </p>
            )}
          </>
        )}
        {destination === "global" && (
          <p className="text-muted-foreground text-sm">
            Available globally on {machine}. Use a project to keep multiple copies separate.
          </p>
        )}
        {legacy && (
          <>
            <label className="block space-y-2 text-sm">
              <span>Copy name</span>
              <input
                aria-label="Copy name"
                required
                {...register("name", { required: true })}
                className={inputClass}
              />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" {...register("start")} />
              Start it right away
            </label>
          </>
        )}
      </fieldset>
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" {...disabled} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={
            busy ||
            (destination === "new" && !projectName.trim()) ||
            (destination === "existing" && !project) ||
            (legacy && !name.trim())
          }
          disabledReason={
            busy
              ? "Installation is in progress."
              : "Choose a destination and fill in the required names."
          }
        >
          {busy && <LoaderCircle className="size-4 animate-spin" />}
          {busy ? "Installing…" : "Install"}
        </Button>
      </div>
    </form>
  );
}

function PackagePage({ app, source }: { app: MarketplaceApp; source?: string }) {
  const cache = useQueryClient();
  const key = marketplaceKey(source);
  const machine = source ?? "this machine";
  const [search, setSearch] = useSearchParams();
  const initialElement = search.get("element")?.trim() || undefined;
  const [install, setInstall] = useState<{ element?: string; project?: string } | null>(
    search.get("install") === "1" ? { element: initialElement } : null,
  );
  const [mediaIndex, setMediaIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<{
    title: string;
    description: string;
    path: string;
    body: unknown;
  } | null>(null);
  const projects = useQuery({
    queryKey: marketplaceProjectsKey(source),
    queryFn: ({ signal }) =>
      marketplaceRequest<MarketplaceProjectsData>(source, "/projects", undefined, signal),
    enabled: install !== null,
  });
  // A bundle's dashboard element is a row in the machine's Dashboards registry: archived until started, then on its host.
  const dashboards = useQuery({
    queryKey: marketplaceDashboardsKey(source),
    queryFn: loadDashboards(source),
    enabled: hasDashboardElements(app),
    staleTime: 30000,
    refetchInterval: 30000,
  });
  const dashboardOf = (element: MarketplaceElement) =>
    element.kind === "dashboards" && element.id
      ? dashboards.data?.find((row) => row.id === element.id)
      : undefined;
  const legacy = !app.bundle && app.elements.length === 0;
  const address = { marketplace: app.marketplace, slug: app.slug };
  const elements = app.bundle?.elements.length ? app.bundle.elements : app.elements;
  const icon = imageUrl(app.icon);
  const selectedIndex = Math.min(mediaIndex, Math.max(0, app.gallery.length - 1));
  const selectedMedia = app.gallery[selectedIndex];
  const installed = app.installs.length > 0 || !!app.bundle?.installs.length;
  const installedProjects = Array.from(
    new Map([
      ...(app.bundle?.installs ?? [])
        .filter((copy): copy is typeof copy & { project: string } => !!copy.project)
        .map((copy) => [copy.project, copy.project_name ?? copy.project] as const),
      ...app.installs
        .filter((copy): copy is typeof copy & { project: string } => !!copy.project)
        .map((copy) => [copy.project, copy.project_name ?? copy.project] as const),
    ]).entries(),
  ).map(([id, name]) => ({ id, name }));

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

  useEffect(() => {
    document.title = `${app.name} — Marketplace — ADI`;
  }, [app.name]);

  function closeInstall() {
    setInstall(null);
    if (search.has("install") || search.has("element")) {
      const next = new URLSearchParams(search);
      next.delete("install");
      next.delete("element");
      setSearch(next, { replace: true });
    }
  }
  function openInstall(element?: string, project?: string) {
    setError(null);
    const defaultProject = project ?? (element ? installedProjects[0]?.id : undefined);
    setInstall({ element, project: defaultProject });
  }
  async function act(path: string, body: unknown): Promise<boolean> {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await marketplaceRequest<{ state: MarketplaceState; message: string }>(
        source,
        `/marketplace/${path}`,
        body,
      );
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData(key, result.state);
      setMessage(result.message);
      void cache.invalidateQueries({ queryKey: marketplaceProjectsKey(source) });
      void cache.invalidateQueries({ queryKey: marketplaceDashboardsKey(source) });
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const disabled = {
    disabled: busy,
    disabledReason: "Wait for the current marketplace action to finish.",
  };

  return (
    <main
      data-slot="marketplace-package"
      aria-label={app.name}
      className="mx-auto w-full max-w-5xl space-y-8 py-5 sm:px-4 sm:py-8 lg:px-6"
    >
      <Link
        to="/marketplace"
        className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-sm transition-colors"
      >
        <ArrowLeft className="size-4" />
        All packages
      </Link>
      <header className="from-card via-card to-muted/35 relative overflow-hidden rounded-2xl border bg-gradient-to-br p-6 sm:p-7">
        <div
          aria-hidden="true"
          className="bg-primary/5 pointer-events-none absolute -top-20 -right-20 size-56 rounded-full blur-3xl"
        />
        <div className="relative flex flex-wrap items-start gap-5">
          <div className="bg-muted/70 ring-border/60 flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-2xl shadow-xs ring-1">
            {icon ? (
              <CatalogImage
                src={icon}
                alt=""
                slot="marketplace-package-icon"
                className="size-16 object-contain"
                fallback={<Package className="size-7" />}
              />
            ) : (
              <Package className="size-7" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-muted-foreground mb-2 flex flex-wrap items-center gap-1.5 text-xs">
              <span>From {app.marketplace}</span>
              <span aria-hidden="true">·</span>
              <span data-slot="marketplace-package-machine">On {sourceName(source)}</span>
            </p>
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">
                {app.name}{" "}
                {app.version && (
                  <span className="bg-muted text-muted-foreground ml-1 inline-block rounded-md px-2 py-0.5 align-middle font-mono text-xs font-normal">
                    v{app.version}
                  </span>
                )}
              </h2>
              {installed &&
                (app.installs.some((c) => c.outdated) ||
                app.bundle?.installs.some((c) => c.outdated) ? (
                  <Badge variant="warning">Update available</Badge>
                ) : (
                  <Badge variant="success" className="gap-1">
                    <CheckCircle2 className="size-3" aria-hidden="true" />
                    Installed
                  </Badge>
                ))}
            </div>
            {app.description && (
              <p className="text-muted-foreground mt-3 max-w-3xl text-sm leading-relaxed">
                {app.description}
              </p>
            )}
            {app.keywords?.length > 0 && (
              <div className="mt-4 flex flex-wrap gap-1.5">
                {app.keywords.map((word) => (
                  <span
                    key={word}
                    className="bg-background/80 text-muted-foreground rounded-full border px-2.5 py-0.5 text-xs"
                  >
                    {word}
                  </span>
                ))}
              </div>
            )}
          </div>
          <Button
            {...disabled}
            className="w-full gap-1.5 sm:w-auto"
            data-slot="marketplace-install"
            onClick={() => openInstall()}
          >
            <Download className="size-4" aria-hidden="true" />
            {installed
              ? "Install another copy"
              : elements.length > 1
                ? "Install everything"
                : "Install"}
          </Button>
        </div>
      </header>
      {message && (
        <p role="status" className="bg-muted/40 rounded-xl border p-4 text-sm whitespace-pre-wrap">
          {message}
        </p>
      )}
      {error && !install && !confirmation && (
        <p
          role="alert"
          className="bg-destructive/5 border-destructive/30 text-destructive rounded-xl border p-4 text-sm"
        >
          {error}
        </p>
      )}
      {selectedMedia && (
        <section aria-label="Gallery" data-slot="marketplace-package-gallery" className="space-y-4">
          <figure className="bg-card overflow-hidden rounded-2xl border">
            <div className="bg-muted/30 p-2 sm:p-3">
              {selectedMedia.kind === "video" &&
              /^(https:\/\/|data:video\/)/i.test(selectedMedia.url) ? (
                <video
                  key={selectedMedia.url}
                  src={selectedMedia.url}
                  poster={imageUrl(selectedMedia.poster)}
                  controls
                  preload="none"
                  aria-label={selectedMedia.caption ?? `${app.name} video ${selectedIndex + 1}`}
                  className="bg-muted aspect-video w-full rounded-xl object-contain"
                />
              ) : (
                imageUrl(selectedMedia.url) && (
                  <CatalogImage
                    key={selectedMedia.url}
                    src={selectedMedia.url}
                    alt={selectedMedia.caption ?? `${app.name} screenshot ${selectedIndex + 1}`}
                    slot="marketplace-package-image"
                    className="bg-muted aspect-video w-full rounded-xl object-contain"
                  />
                )
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3">
              <figcaption className="text-muted-foreground text-sm">
                {selectedMedia.caption ?? `Preview ${selectedIndex + 1}`}
              </figcaption>
              {app.gallery.length > 1 && (
                <div className="flex items-center gap-2">
                  <div className="mr-1 hidden items-center gap-1.5 sm:flex" aria-hidden="true">
                    {app.gallery.map((_, idx) => (
                      <span
                        key={idx}
                        className={cn(
                          "h-1.5 rounded-full transition-all",
                          idx === selectedIndex
                            ? "bg-foreground w-4"
                            : "bg-muted-foreground/30 w-1.5",
                        )}
                      />
                    ))}
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label="Previous preview"
                    onClick={() =>
                      setMediaIndex((selectedIndex + app.gallery.length - 1) % app.gallery.length)
                    }
                  >
                    <ChevronLeft className="size-3.5" aria-hidden="true" />
                    Previous
                  </Button>
                  <span className="text-muted-foreground text-xs tabular-nums">
                    {selectedIndex + 1} / {app.gallery.length}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label="Next preview"
                    onClick={() => setMediaIndex((selectedIndex + 1) % app.gallery.length)}
                  >
                    Next
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              )}
            </div>
            {app.gallery.length > 1 && (
              <div
                aria-label="Gallery thumbnails"
                className="bg-muted/20 flex gap-2.5 overflow-x-auto border-t px-4 py-3"
              >
                {app.gallery.map((item, idx) => {
                  const thumbSrc = imageUrl(item.kind === "video" ? item.poster : item.url);
                  const active = idx === selectedIndex;
                  return (
                    <button
                      key={`${item.url}-${idx}`}
                      type="button"
                      aria-label={item.caption ?? `Preview ${idx + 1}`}
                      aria-current={active ? "true" : undefined}
                      onClick={() => setMediaIndex(idx)}
                      className={cn(
                        "bg-muted relative aspect-video w-32 shrink-0 overflow-hidden rounded-lg border transition-all focus-visible:ring-2 focus-visible:outline-none",
                        active
                          ? "border-primary ring-primary/30 ring-2 opacity-100"
                          : "border-border/70 opacity-65 hover:opacity-100",
                      )}
                    >
                      {thumbSrc ? (
                        <img
                          src={thumbSrc}
                          alt=""
                          loading="lazy"
                          className="size-full object-cover"
                        />
                      ) : (
                        <span className="text-muted-foreground grid size-full place-items-center text-[11px]">
                          Preview {idx + 1}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </figure>
        </section>
      )}
      {elements.length > 0 && (
        <section aria-label="What's included">
          <div className="mb-4 flex items-center gap-2">
            <Layers className="text-muted-foreground size-4" aria-hidden="true" />
            <h3 className="text-lg font-semibold">What’s included</h3>
            <Badge variant="muted" className="tabular-nums">
              {elements.length}
            </Badge>
          </div>
          <Card className="gap-0 overflow-hidden rounded-2xl p-0 shadow-none">
            <ul className="divide-y">
              {elements.map((element) => {
                const meta = elementKindMeta(element.kind);
                const KindIcon = meta.Icon;
                return (
                  <li
                    key={elementSpec(element)}
                    className="hover:bg-muted/20 flex flex-wrap items-center gap-3.5 p-4 transition-colors"
                  >
                    <span className="bg-muted/70 text-muted-foreground flex size-9 shrink-0 items-center justify-center rounded-lg border">
                      <KindIcon className="size-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="font-mono text-sm font-medium">{element.name}</p>
                        <Badge variant="muted" className="text-[11px]">
                          {element.kind}
                        </Badge>
                      </div>
                      {element.description && (
                        <p className="text-muted-foreground mt-1 text-sm leading-relaxed">
                          {element.description}
                        </p>
                      )}
                    </div>
                    <Button
                      {...disabled}
                      variant="outline"
                      size="sm"
                      aria-label={`Install ${element.name}`}
                      onClick={() => openInstall(elementSpec(element))}
                    >
                      Install
                    </Button>
                  </li>
                );
              })}
            </ul>
          </Card>
        </section>
      )}
      {installed && (
        <section
          aria-label={source ? `Installed on ${source}` : "Installed here"}
          data-slot="marketplace-installed"
          className="space-y-4"
        >
          <h3 className="text-lg font-semibold">
            {source ? `Installed on ${source}` : "Installed here"}
          </h3>
          {(() => {
            const bundleProjects = new Set(
              (app.bundle?.installs ?? []).map((b) => b.project).filter((p): p is string => !!p),
            );
            return app.installs
              .filter((copy) => !copy.project || !bundleProjects.has(copy.project))
              .map((copy) => {
                const href = installHref(copy.host, source);
                const missing = missingElementsFor(
                  copy.project,
                  new Set([`dashboards/${app.slug}`, `dashboards/${copy.id}`]),
                );
                return (
                  <Card key={copy.id} className="gap-4 p-5 shadow-none">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h4 className="text-sm font-semibold">{copy.name}</h4>
                        <p className="text-muted-foreground mt-1 text-xs">
                          {copy.id}
                          {copy.project
                            ? ` · Project: ${copy.project_name ?? copy.project}`
                            : ""} · {copy.started ? "Started" : "Not started"} ·{" "}
                          {copy.commit.slice(0, 9)}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {copy.started && href ? (
                          <Button asChild variant="outline" size="sm">
                            <a href={href} target="_blank" rel="noopener noreferrer">
                              Open <ArrowUpRight className="size-3.5" />
                            </a>
                          </Button>
                        ) : (
                          !copy.started && (
                            <Button
                              {...disabled}
                              variant="outline"
                              size="sm"
                              onClick={() => void act("start", { id: copy.id })}
                            >
                              Start
                            </Button>
                          )
                        )}
                        {copy.outdated && (
                          <>
                            <Button
                              {...disabled}
                              variant="outline"
                              size="sm"
                              onClick={() => void act("update", { id: copy.id, force: false })}
                            >
                              Update
                            </Button>
                            <Button
                              {...disabled}
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setError(null);
                                setConfirmation({
                                  title: "Force update",
                                  description: `Reset ${copy.name} to the published commit? Local changes and commits will be lost.`,
                                  path: "update",
                                  body: { id: copy.id, force: true },
                                });
                              }}
                            >
                              Force update…
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                    {missing.length > 0 && (
                      <div className="border-t pt-4">
                        <p className="text-muted-foreground mb-2 text-xs font-medium">
                          Not installed in {copy.project_name ?? copy.project ?? "this copy"} yet
                        </p>
                        <ul className="divide-y">
                          {missing.map((el) => {
                            const spec = elementSpec(el);
                            return (
                              <li
                                key={spec}
                                className="flex flex-wrap items-center justify-between gap-3 py-2.5"
                              >
                                <div className="min-w-0 flex-1">
                                  <p className="text-sm font-medium">{el.name}</p>
                                  <p className="text-muted-foreground text-xs">{el.kind}</p>
                                </div>
                                <Button
                                  {...disabled}
                                  variant="outline"
                                  size="sm"
                                  aria-label={`Install ${el.name} into ${copy.project_name ?? copy.project ?? "this copy"}`}
                                  onClick={() => {
                                    if (copy.project) {
                                      void act("install", {
                                        ...address,
                                        element: spec,
                                        name: "",
                                        start: true,
                                        project: copy.project,
                                        new_project: null,
                                      });
                                    } else {
                                      openInstall(spec);
                                    }
                                  }}
                                >
                                  {copy.project
                                    ? `Add to ${copy.project_name ?? copy.project}`
                                    : "Install"}
                                </Button>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                  </Card>
                );
              });
          })()}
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
                ...legacyDashboards.flatMap((d) => [
                  `dashboards/${app.slug}`,
                  `dashboards/${d.id}`,
                ]),
              ]),
            );
            const scopeLabel = copy.project_name ?? copy.project ?? "global scope";
            return (
              <Card key={copy.project ?? "global"} className="gap-4 p-5 shadow-none">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h4 className="text-sm font-semibold">
                      {copy.project_name ?? copy.project ?? "Globally"}
                    </h4>
                    <p className="text-muted-foreground mt-1 text-xs">
                      {totalElements} {totalElements === 1 ? "element" : "elements"} ·{" "}
                      {copy.commit.slice(0, 9)}
                    </p>
                  </div>
                  {copy.outdated && (
                    <Button
                      {...disabled}
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        void act("bundle/update", {
                          ...address,
                          project: copy.project ?? null,
                          force: [],
                        })
                      }
                    >
                      Update
                    </Button>
                  )}
                </div>
                {copy.missing_secrets.length > 0 && (
                  <div className="bg-destructive/5 border-destructive/30 text-destructive flex items-start gap-2 rounded-lg border px-3 py-2 text-sm">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    <span>Missing secrets: {copy.missing_secrets.join(", ")}</span>
                  </div>
                )}
                <ul className="divide-y">
                  {legacyDashboards.map((dash) => {
                    const href = installHref(dash.host, source);
                    return (
                      <li
                        key={`legacy-${dash.id}`}
                        className="flex flex-wrap items-center justify-between gap-3 py-3"
                      >
                        <div>
                          <p className="text-sm font-medium">{dash.name}</p>
                          <p className="text-muted-foreground mt-1 text-xs">
                            {dash.id} · {dash.started ? "Started" : "Not started"} ·{" "}
                            {dash.commit.slice(0, 9)}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {dash.started && href ? (
                            <Button asChild variant="outline" size="sm">
                              <a href={href} target="_blank" rel="noopener noreferrer">
                                Open <ArrowUpRight className="size-3.5" />
                              </a>
                            </Button>
                          ) : (
                            !dash.started && (
                              <Button
                                {...disabled}
                                variant="outline"
                                size="sm"
                                onClick={() => void act("start", { id: dash.id })}
                              >
                                Start
                              </Button>
                            )
                          )}
                          {dash.outdated && (
                            <>
                              <Button
                                {...disabled}
                                variant="outline"
                                size="sm"
                                aria-label={`Update ${dash.name}`}
                                onClick={() => void act("update", { id: dash.id, force: false })}
                              >
                                Update
                              </Button>
                              {/* A copy folded into this card has no card of its own, so this is
                                  the only place its way out of a refused update can live. */}
                              <Button
                                {...disabled}
                                variant="ghost"
                                size="sm"
                                aria-label={`Force update ${dash.name}`}
                                onClick={() => {
                                  setError(null);
                                  setConfirmation({
                                    title: "Force update",
                                    description: `Reset ${dash.name} to the published commit? Local changes and commits will be lost.`,
                                    path: "update",
                                    body: { id: dash.id, force: true },
                                  });
                                }}
                              >
                                Force update…
                              </Button>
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
                      <li
                        key={elementSpec(element)}
                        className="flex flex-wrap items-center justify-between gap-3 py-3"
                      >
                        <div>
                          <p className="text-sm font-medium">{element.name}</p>
                          <p className="text-muted-foreground mt-1 text-xs">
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
                            <Button
                              {...disabled}
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                void act("start-service", {
                                  ...address,
                                  name: element.name,
                                  project: copy.project ?? null,
                                })
                              }
                            >
                              Start
                            </Button>
                          )}
                          {dashboard &&
                            element.id &&
                            (dashboard.archived_at == null ? (
                              dashboardHref && (
                                <Button asChild variant="outline" size="sm">
                                  <a
                                    href={dashboardHref}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    aria-label={`Open ${element.name}`}
                                  >
                                    Open <ArrowUpRight className="size-3.5" />
                                  </a>
                                </Button>
                              )
                            ) : (
                              <Button
                                {...disabled}
                                variant="outline"
                                size="sm"
                                aria-label={`Start ${element.name}`}
                                onClick={() => void act("start", { id: element.id })}
                              >
                                Start
                              </Button>
                            ))}
                          {copy.outdated && (
                            <Button
                              {...disabled}
                              variant="ghost"
                              size="sm"
                              aria-label={`Force update ${element.name}`}
                              onClick={() => {
                                setError(null);
                                setConfirmation({
                                  title: "Force update",
                                  description: `Overwrite local changes to ${elementSpec(element)} in ${copy.project_name ?? copy.project ?? "global scope"}?`,
                                  path: "bundle/update",
                                  body: {
                                    ...address,
                                    project: copy.project ?? null,
                                    force: [elementSpec(element)],
                                  },
                                });
                              }}
                            >
                              Force update…
                            </Button>
                          )}
                          <Button
                            {...disabled}
                            variant="ghost"
                            size="sm"
                            aria-label={`Uninstall ${element.name}`}
                            onClick={() => {
                              setError(null);
                              setConfirmation({
                                title: "Uninstall element",
                                description: `Uninstall ${elementSpec(element)} from ${copy.project_name ?? copy.project ?? "global scope"}? Other elements and copies remain installed.`,
                                path: "uninstall",
                                body: {
                                  ...address,
                                  project: copy.project ?? null,
                                  element: elementSpec(element),
                                },
                              });
                            }}
                          >
                            Uninstall…
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {missing.length > 0 && (
                  <div className="border-t pt-4">
                    <p className="text-muted-foreground mb-2 text-xs font-medium">
                      Not installed in {scopeLabel} yet
                    </p>
                    <ul className="divide-y">
                      {missing.map((el) => {
                        const spec = elementSpec(el);
                        return (
                          <li
                            key={spec}
                            className="flex flex-wrap items-center justify-between gap-3 py-2.5"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-medium">{el.name}</p>
                              <p className="text-muted-foreground text-xs">{el.kind}</p>
                            </div>
                            <Button
                              {...disabled}
                              variant="outline"
                              size="sm"
                              aria-label={`Add ${el.name} to ${scopeLabel}`}
                              onClick={() =>
                                void act("install", {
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
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </Card>
            );
          })}
        </section>
      )}
      {app.readme && (
        <section aria-label="About this package">
          <h3 className="mb-4 text-lg font-semibold">About this package</h3>
          <div className="bg-card rounded-2xl border p-6 sm:p-8">
            <ChatMarkdown linkStoreFiles={false}>{app.readme}</ChatMarkdown>
          </div>
        </section>
      )}
      <section
        aria-label="Repository"
        className="bg-muted/20 flex flex-wrap items-center justify-between gap-4 rounded-2xl border px-5 py-4 text-sm"
      >
        <div className="min-w-0 space-y-1">
          <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Repository
          </h3>
          <a
            href={app.repo.replace(/\.git$/, "")}
            target="_blank"
            rel="noopener noreferrer"
            className="text-foreground inline-flex items-center gap-1 break-all font-medium underline underline-offset-4"
          >
            {app.repo.replace(/\.git$/, "")} <ArrowUpRight className="size-3.5 shrink-0" />
          </a>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {app.branch && (
            <span className="bg-background text-muted-foreground inline-flex items-center gap-1 rounded-md border px-2 py-1 font-mono">
              <GitBranch className="size-3" aria-hidden="true" />
              Branch: {app.branch}
            </span>
          )}
          <span className="bg-background text-muted-foreground inline-flex items-center gap-1 break-all rounded-md border px-2 py-1 font-mono">
            <GitCommitHorizontal className="size-3 shrink-0" aria-hidden="true" />
            Commit: {app.commit}
          </span>
        </div>
      </section>
      {install && (
        <Dialog title={`Install ${app.name} on ${machine}`} busy={busy} onClose={closeInstall}>
          <MarketplaceInstallForm
            app={app}
            machine={machine}
            legacy={legacy}
            element={install.element}
            defaultProject={install.project}
            busy={busy}
            error={error}
            projects={projects}
            onCancel={closeInstall}
            onInstall={async (values) => {
              if (
                await act("install", {
                  ...address,
                  element: install.element ?? null,
                  name: legacy ? values.name.trim() : "",
                  start: values.start,
                  project: values.destination === "existing" ? values.project : null,
                  new_project: values.destination === "new" ? values.projectName.trim() : null,
                })
              )
                closeInstall();
            }}
          />
        </Dialog>
      )}
      {confirmation && (
        <Dialog title={confirmation.title} busy={busy} onClose={() => setConfirmation(null)}>
          <p className="text-muted-foreground text-sm">{confirmation.description}</p>
          {error && (
            <p role="alert" className="text-destructive mt-4 text-sm">
              {error}
            </p>
          )}
          <div className="mt-6 flex justify-end gap-2">
            <Button variant="outline" {...disabled} onClick={() => setConfirmation(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              {...disabled}
              onClick={async () => {
                if (await act(confirmation.path, confirmation.body)) setConfirmation(null);
              }}
            >
              {busy ? "Working…" : confirmation.title}
            </Button>
          </div>
        </Dialog>
      )}
    </main>
  );
}

export function MarketplacePackage() {
  const { marketplace, slug } = useParams();
  const [source] = useMarketplaceSource();
  const catalog = useQuery({
    queryKey: marketplaceKey(source),
    queryFn: loadMarketplace(source),
    staleTime: 30000,
    refetchInterval: 30000,
  });
  const app = catalog.data?.apps.find(
    (item) => item.marketplace === marketplace && item.slug === slug,
  );
  if (catalog.isPending)
    return (
      <p role="status" className="p-6 text-sm">
        Loading package…
      </p>
    );
  if (catalog.isError)
    return (
      <div role="alert" className="space-y-4 p-6">
        <p>Couldn’t load this package from {source ?? "this machine"}.</p>
        <p className="text-muted-foreground text-sm">{catalog.error.message}</p>
        <Button variant="outline" onClick={() => void catalog.refetch()}>
          Try again
        </Button>
      </div>
    );
  if (!app)
    return (
      <main className="space-y-4 p-6">
        <h2 className="text-xl font-semibold">Package not found</h2>
        <p className="text-muted-foreground text-sm">
          {sourceName(source)} doesn’t have {marketplace}/{slug} in its marketplace catalog.
        </p>
        <Link to="/marketplace" className="underline">
          All packages
        </Link>
      </main>
    );
  return <PackagePage key={`${source ?? ""}/${marketplace}/${slug}`} app={app} source={source} />;
}
