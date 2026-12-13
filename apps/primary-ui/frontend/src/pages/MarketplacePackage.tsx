import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Box,
  Check,
  ChevronLeft,
  ChevronRight,
  Code,
  Download,
  GitCommitHorizontal,
  LoaderCircle,
  Lock,
  Package,
  Play,
} from "lucide-react";
import { useForm } from "react-hook-form";
import { Button, cn } from "@design-system/ui";
import { ChatMarkdown } from "../components/ChatMarkdown";
import { CatalogImage, elementKindMeta, imageUrl } from "./Marketplace";
import { sourceName } from "../lib/app-chat-sources";
import {
  appCategories,
  arrivalCopy,
  categoryTitle,
  contentsPhrase,
  elementSpec,
  formatDay,
  hasDashboardElements,
  installHref,
  loadDashboards,
  loadMarketplace,
  marketplaceDashboardsKey,
  marketplaceKey,
  marketplacePath,
  marketplaceProjectsKey,
  marketplaceRequest,
  publisherOf,
  readmeBody,
  relatedApps,
  repoShort,
  shortCommit,
  sourceLinks,
  storeQuestions,
  whatPhrase,
  type MarketplaceApp,
  type MarketplaceElement,
  type MarketplaceState,
} from "../lib/marketplace";
import { useMarketplaceSource } from "../lib/marketplace-source";
import "../styles/marketplace-store.css";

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

/** Render inline backtick code spans and **bold** inside Store copy. */
function InlineText({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return (
    <>
      {parts.map((part, idx) =>
        part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
          <code key={idx}>{part.slice(1, -1)}</code>
        ) : part.startsWith("**") && part.endsWith("**") && part.length > 4 ? (
          <strong key={idx} className="font-semibold text-[var(--st-ink)]">
            {part.slice(2, -2)}
          </strong>
        ) : (
          <span key={idx}>{part}</span>
        ),
      )}
    </>
  );
}

function RelatedCard({ item }: { item: MarketplaceApp }) {
  const href = marketplacePath(item);
  const icon = imageUrl(item.icon);
  const who = publisherOf(item);
  const els = item.bundle?.elements.length ? item.bundle.elements : item.elements;
  const carried = contentsPhrase(els);
  const summary = item.summary?.trim() || item.description?.trim() || "";
  const primaryKind = els[0]?.kind ?? "dashboard";
  const { Icon } = elementKindMeta(primaryKind);
  const fallbackIcon = <Icon className="size-5" aria-hidden="true" />;

  return (
    <div className="st-card">
      <Link to={href} className="st-card-link">
        <span className="st-card-head">
          <span className="st-app-icon size-10">
            {icon ? (
              <CatalogImage
                key={icon}
                src={icon}
                alt=""
                slot="marketplace-related-icon"
                className="size-10 object-contain"
                fallback={fallbackIcon}
              />
            ) : (
              fallbackIcon
            )}
          </span>
          <span className="st-card-id">
            <span className="st-card-name">{item.name}</span>
            {who && <span className="st-card-by">by {who.name}</span>}
          </span>
        </span>
        {summary && <span className="st-card-desc">{summary}</span>}
        <span className="st-card-foot">
          <span>{carried ? carried.charAt(0).toUpperCase() + carried.slice(1) : "Bundle"}</span>
        </span>
      </Link>
    </div>
  );
}

function PackagePage({
  app,
  allApps,
  source,
}: {
  app: MarketplaceApp;
  allApps: MarketplaceApp[];
  source?: string;
}) {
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
  const hasGallery = app.gallery.length > 0;
  const selectedIndex = Math.min(mediaIndex, Math.max(0, app.gallery.length - 1));
  const selectedMedia = app.gallery[selectedIndex];
  const installed = app.installs.length > 0 || !!app.bundle?.installs.length;
  const hasOutdated =
    app.installs.some((c) => c.outdated) || !!app.bundle?.installs.some((c) => c.outdated);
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

  const categories = appCategories(app);
  const primaryCategory = categories[0];
  const who = publisherOf(app);
  const phrase = whatPhrase(app);
  const links = sourceLinks(app);
  const pin = shortCommit(app.commit);
  const readme = readmeBody(app);
  const features = (app.features ?? []).map((s) => s.trim()).filter(Boolean);
  const requirements = (app.requirements ?? []).map((s) => s.trim()).filter(Boolean);
  const usage = app.usage?.trim() || undefined;
  const changelog = (app.changelog ?? []).filter((r) => r.version?.trim());
  const released =
    app.released?.trim() ||
    changelog.find((r) => r.version.trim() === app.version?.trim())?.date?.trim() ||
    undefined;
  const faq = storeQuestions(app);
  const others = relatedApps(app, allApps, 4);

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
    <main data-slot="marketplace-package" aria-label={app.name} className="adi-store w-full">
      {/* Top hero band on dimmer surface — decision + gallery side-by-side */}
      <div className="st-band">
        <div className={cn("st-c st-hero", !hasGallery && "st-hero-solo")}>
          <div>
            <nav className="st-crumbs" aria-label="Breadcrumb">
              <Link className="st-crumbs-back" to="/marketplace" aria-label="All packages">
                <ArrowLeft className="size-4" aria-hidden="true" />
              </Link>
              <ol>
                <li>
                  <Link to="/marketplace">Marketplace</Link>
                </li>
                {primaryCategory && (
                  <li>
                    <Link to={`/marketplace?category=${encodeURIComponent(primaryCategory)}`}>
                      {categoryTitle(primaryCategory)}
                    </Link>
                  </li>
                )}
                <li aria-current="page">{app.name}</li>
              </ol>
            </nav>

            <header className="st-item-head">
              <span className="st-app-icon size-16 sm:size-[88px]">
                {icon ? (
                  <CatalogImage
                    src={icon}
                    alt=""
                    slot="marketplace-package-icon"
                    className="size-16 object-contain sm:size-[88px]"
                    fallback={<Package className="size-8" aria-hidden="true" />}
                  />
                ) : (
                  <Package className="size-8" aria-hidden="true" />
                )}
              </span>
              <div className="min-w-0">
                <div className="st-item-title">
                  <h1>{app.name}</h1>
                  {installed &&
                    (hasOutdated ? (
                      <span className="st-pill st-pill-warn">
                        <span className="st-dot st-dot-warn" />
                        Update available
                      </span>
                    ) : (
                      <span className="st-pill">
                        <span className="st-dot st-dot-ok" />
                        Installed
                      </span>
                    ))}
                </div>
                <p className="st-byline">
                  {who && (
                    <span>
                      by{" "}
                      {who.url ? (
                        <a href={who.url} target="_blank" rel="noopener noreferrer">
                          {who.name}
                        </a>
                      ) : (
                        who.name
                      )}
                    </span>
                  )}
                  {phrase && <span>{phrase}</span>}
                  {app.version && <span>Version {app.version}</span>}
                  <span data-slot="marketplace-package-machine">On {sourceName(source)}</span>
                </p>
              </div>
            </header>

            {app.description && <p className="st-item-lede">{app.description}</p>}

            <div className="st-cta">
              <button
                type="button"
                disabled={busy}
                className="st-btn st-btn-primary st-btn-cta"
                data-slot="marketplace-install"
                onClick={() => openInstall()}
              >
                <Download className="size-5 shrink-0" aria-hidden="true" />
                <span>
                  {installed
                    ? "Install another copy"
                    : elements.length > 1
                      ? "Install everything"
                      : "Install"}
                </span>
              </button>
            </div>

            <div className="st-actions">
              {links.tree && (
                <a className="st-btn" href={links.tree} target="_blank" rel="noopener noreferrer">
                  <Code className="size-4" aria-hidden="true" />
                  Inspect code
                </a>
              )}
              {links.commit && (
                <a className="st-btn" href={links.commit} target="_blank" rel="noopener noreferrer">
                  <GitCommitHorizontal className="size-4" aria-hidden="true" />
                  Source <code>{pin}</code>
                </a>
              )}
            </div>

            <ul className="st-trust">
              <li>No account</li>
              <li>Free to install</li>
              <li>Runs on your machine</li>
              <li>Pinned to one commit</li>
            </ul>
          </div>

          {selectedMedia && (
            <section
              aria-label="Gallery"
              data-slot="marketplace-package-gallery"
              className="st-gallery"
            >
              <figure>
                <div className="st-stage">
                  {selectedMedia.kind === "video" &&
                  /^(https:\/\/|data:video\/)/i.test(selectedMedia.url) ? (
                    <video
                      key={selectedMedia.url}
                      src={selectedMedia.url}
                      poster={imageUrl(selectedMedia.poster)}
                      controls
                      preload="none"
                      aria-label={
                        selectedMedia.alt ??
                        selectedMedia.caption ??
                        `${app.name} video ${selectedIndex + 1}`
                      }
                    />
                  ) : (
                    imageUrl(selectedMedia.url) && (
                      <CatalogImage
                        key={selectedMedia.url}
                        src={selectedMedia.url}
                        alt={
                          selectedMedia.alt ??
                          selectedMedia.caption ??
                          `${app.name} screenshot ${selectedIndex + 1}`
                        }
                        slot="marketplace-package-image"
                        className="w-full object-contain"
                      />
                    )
                  )}
                </div>

                <div className="st-gallery-foot">
                  <figcaption className="st-gallery-caption">
                    {selectedMedia.caption ?? `Preview ${selectedIndex + 1}`}
                  </figcaption>
                  {app.gallery.length > 1 && (
                    <>
                      <span className="st-gallery-counter">
                        {selectedIndex + 1} of {app.gallery.length}
                      </span>
                      <button
                        type="button"
                        className="st-icon-btn"
                        aria-label="Previous preview"
                        onClick={() =>
                          setMediaIndex(
                            (selectedIndex + app.gallery.length - 1) % app.gallery.length,
                          )
                        }
                      >
                        <ChevronLeft className="size-4" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="st-icon-btn"
                        aria-label="Next preview"
                        onClick={() => setMediaIndex((selectedIndex + 1) % app.gallery.length)}
                      >
                        <ChevronRight className="size-4" aria-hidden="true" />
                      </button>
                    </>
                  )}
                </div>

                {app.gallery.length > 1 && (
                  <div className="st-thumbs" aria-label="Gallery thumbnails">
                    {app.gallery.map((item, idx) => {
                      const isVid = item.kind === "video";
                      const thumbSrc = imageUrl(isVid ? item.poster : item.url);
                      const active = idx === selectedIndex;
                      return (
                        <button
                          key={`${item.url}-${idx}`}
                          type="button"
                          aria-label={item.caption ?? `Preview ${idx + 1}`}
                          aria-current={active ? "true" : undefined}
                          onClick={() => setMediaIndex(idx)}
                          className={cn("st-thumb", active && "is-on")}
                        >
                          {thumbSrc && <img src={thumbSrc} alt="" loading="lazy" />}
                          {isVid && (
                            <span className="st-thumb-play">
                              <Play className="size-3.5" aria-hidden="true" />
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
        </div>
      </div>

      {(message || (error && !install && !confirmation)) && (
        <div className="st-c pt-6 space-y-3">
          {message && (
            <p role="status" className="st-notice">
              {message}
            </p>
          )}
          {error && !install && !confirmation && (
            <p role="alert" className="st-notice st-notice-err">
              {error}
            </p>
          )}
        </div>
      )}

      {/* Detail body + right Details sidebar */}
      <div className="st-c st-detail">
        <div className="st-detail-main">
          {installed && (
            <section
              aria-label={source ? `Installed on ${source}` : "Installed here"}
              data-slot="marketplace-installed"
            >
              <h3>{source ? `Installed on ${source}` : "Installed here"}</h3>
              {(() => {
                const bundleProjects = new Set(
                  (app.bundle?.installs ?? [])
                    .map((b) => b.project)
                    .filter((p): p is string => !!p),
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
                      <div key={copy.id} className="st-installed-card">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div>
                            <h4 className="text-[15px] font-semibold">{copy.name}</h4>
                            <p className="mt-1 text-[13px] text-[var(--st-ink-3)]">
                              {copy.id}
                              {copy.project
                                ? ` · Project: ${copy.project_name ?? copy.project}`
                                : ""}{" "}
                              · {copy.started ? "Started" : "Not started"} ·{" "}
                              {copy.commit.slice(0, 9)}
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
                                  onClick={() => void act("start", { id: copy.id })}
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
                                  onClick={() => void act("update", { id: copy.id, force: false })}
                                >
                                  Update
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  className="st-btn st-btn-sm st-btn-ghost"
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
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                        {missing.length > 0 && (
                          <div className="st-installed-list pt-3">
                            <p className="mb-2 text-[12px] text-[var(--st-ink-3)]">
                              Not installed in {copy.project_name ?? copy.project ?? "this copy"}{" "}
                              yet
                            </p>
                            <ul>
                              {missing.map((el) => {
                                const spec = elementSpec(el);
                                return (
                                  <li key={spec} className="st-installed-row">
                                    <div className="min-w-0 flex-1">
                                      <p className="text-sm font-medium">{el.name}</p>
                                      <p className="text-[12px] text-[var(--st-ink-3)]">
                                        {el.kind}
                                      </p>
                                    </div>
                                    <button
                                      type="button"
                                      disabled={busy}
                                      className="st-btn st-btn-sm"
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
                                    </button>
                                  </li>
                                );
                              })}
                            </ul>
                          </div>
                        )}
                      </div>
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
                            void act("bundle/update", {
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
                                    onClick={() => void act("start", { id: dash.id })}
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
                                    onClick={() =>
                                      void act("update", { id: dash.id, force: false })
                                    }
                                  >
                                    Update
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    className="st-btn st-btn-sm st-btn-ghost"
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
                                    void act("start-service", {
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
                                    onClick={() => void act("start", { id: element.id })}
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
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={busy}
                                className="st-btn st-btn-sm st-btn-ghost"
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
          )}

          {elements.length > 0 && (
            <section aria-label="What's inside">
              <h2>What’s inside</h2>
              <ul className="st-parts">
                {elements.map((element) => {
                  const meta = elementKindMeta(element.kind);
                  const KindIcon = meta.Icon;
                  return (
                    <li key={elementSpec(element)} className="st-part">
                      <p className="st-part-head">
                        <KindIcon
                          className="size-4 shrink-0 text-[var(--st-ink-2)]"
                          aria-hidden="true"
                        />
                        <span className="st-part-kind">{meta.label}</span>
                        <code>{element.name}</code>
                      </p>
                      {element.description && (
                        <p className="st-part-desc">
                          <InlineText text={element.description} />
                        </p>
                      )}
                      <div className="st-part-act">
                        <button
                          type="button"
                          disabled={busy}
                          className="st-btn st-btn-sm"
                          aria-label={`Install ${element.name}`}
                          onClick={() => openInstall(elementSpec(element))}
                        >
                          Install
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <section aria-label="How installing works">
            <h2>How installing works</h2>
            <div className="st-points">
              <div className="st-point">
                <Box className="mt-0.5 size-5 shrink-0 text-[var(--st-ink-2)]" aria-hidden="true" />
                <div>
                  <h3>Cloned onto your machine</h3>
                  <p>
                    Installing is a git clone; nothing is hosted elsewhere and there is no account.{" "}
                    <InlineText text={arrivalCopy(elements)} />
                  </p>
                </div>
              </div>
              <div className="st-point">
                <Lock
                  className="mt-0.5 size-5 shrink-0 text-[var(--st-ink-2)]"
                  aria-hidden="true"
                />
                <div>
                  <h3>
                    Locked to commit <code>{pin}</code>
                  </h3>
                  <p>
                    What you read here is what arrives. A later push to the repository changes
                    nothing on your machine until you run an update.
                  </p>
                </div>
              </div>
            </div>
          </section>

          {features.length > 0 && (
            <section aria-label="What it does">
              <h2>What it does</h2>
              <ul className="st-checks">
                {features.map((point, idx) => (
                  <li key={idx}>
                    <Check
                      className="mt-1 size-4 shrink-0 text-[var(--st-ink-3)]"
                      aria-hidden="true"
                    />
                    <span>
                      <InlineText text={point} />
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {usage && (
            <section aria-label="How to use it">
              <h2>How to use it</h2>
              <div className="st-prose">
                <ChatMarkdown linkStoreFiles={false}>{usage}</ChatMarkdown>
              </div>
            </section>
          )}

          {requirements.length > 0 && (
            <section aria-label="What it needs">
              <h2>What it needs</h2>
              <ul className="st-bullets">
                {requirements.map((point, idx) => (
                  <li key={idx}>
                    <InlineText text={point} />
                  </li>
                ))}
              </ul>
            </section>
          )}

          {readme && (
            <section aria-label="About">
              <h2>About</h2>
              <div className="st-prose">
                <ChatMarkdown linkStoreFiles={false}>{readme}</ChatMarkdown>
              </div>
            </section>
          )}

          <section aria-label="Questions">
            <h2>Questions</h2>
            <div className="st-qa">
              {faq.map(({ q, a }, idx) => (
                <div key={idx}>
                  <h3>
                    <InlineText text={q} />
                  </h3>
                  <p>
                    <InlineText text={a} />
                  </p>
                </div>
              ))}
            </div>
          </section>
        </div>

        <aside className="st-detail-side" aria-label="Details">
          <section className="st-panel">
            <h2>Details</h2>
            <dl className="st-kv">
              {categories.length > 0 && (
                <div>
                  <dt>{categories.length === 1 ? "Category" : "Categories"}</dt>
                  <dd>
                    {categories.map((cat, idx) => (
                      <span key={cat}>
                        <Link to={`/marketplace?category=${encodeURIComponent(cat)}`}>
                          {categoryTitle(cat)}
                        </Link>
                        {idx < categories.length - 1 && ","}
                      </span>
                    ))}
                  </dd>
                </div>
              )}
              {who && (
                <div>
                  <dt>Publisher</dt>
                  <dd>
                    {who.url ? (
                      <a href={who.url} target="_blank" rel="noopener noreferrer">
                        {who.name}
                      </a>
                    ) : (
                      who.name
                    )}
                  </dd>
                </div>
              )}
              {app.version && (
                <div>
                  <dt>Version</dt>
                  <dd>
                    <code>{app.version}</code>
                  </dd>
                </div>
              )}
              <div>
                <dt>Pinned commit</dt>
                <dd>
                  {links.commit ? (
                    <a href={links.commit} target="_blank" rel="noopener noreferrer">
                      <code>{pin}</code>
                    </a>
                  ) : (
                    <code>{pin}</code>
                  )}
                </dd>
              </div>
              {app.branch && (
                <div>
                  <dt>Branch</dt>
                  <dd>
                    <code>{app.branch}</code>
                  </dd>
                </div>
              )}
              {released && (
                <div>
                  <dt>Released</dt>
                  <dd>
                    <time dateTime={released}>{formatDay(released)}</time>
                  </dd>
                </div>
              )}
              {app.license?.trim() && (
                <div>
                  <dt>Licence</dt>
                  <dd>{app.license.trim()}</dd>
                </div>
              )}
              <div>
                <dt>Address</dt>
                <dd>
                  <code>
                    {app.marketplace}/{app.slug}
                  </code>
                </dd>
              </div>
              <div>
                <dt>Repository</dt>
                <dd>
                  {app.repo.startsWith("https://") ? (
                    <a
                      href={app.repo.replace(/\.git$/, "")}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {repoShort(app.repo)}
                    </a>
                  ) : (
                    <code>{repoShort(app.repo)}</code>
                  )}
                </dd>
              </div>
            </dl>
            <p className="st-panel-note">
              Full commit <code>{app.commit}</code>
            </p>
          </section>

          {changelog.length > 0 && (
            <section className="st-panel">
              <h2>Recent releases</h2>
              <ul className="st-releases">
                {changelog.map((release, idx) => (
                  <li key={`${release.version}-${idx}`}>
                    <p className="st-release-head">
                      <code>{release.version}</code>
                      {idx === 0 && release.version.trim() === app.version?.trim() && (
                        <span className="st-release-latest">Latest</span>
                      )}
                      {release.date && (
                        <time dateTime={release.date}>{formatDay(release.date)}</time>
                      )}
                    </p>
                    {(release.notes ?? []).map((note, noteIdx) => (
                      <p key={noteIdx} className="st-release-note">
                        <InlineText text={note} />
                      </p>
                    ))}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {app.keywords?.length > 0 && (
            <section className="st-panel">
              <h2>Tags</h2>
              <p className="st-tags">
                {app.keywords.map((word) => (
                  <span key={word} className="st-tag">
                    {word}
                  </span>
                ))}
              </p>
            </section>
          )}
        </aside>
      </div>

      {others.length > 0 && (
        <div className="st-c st-more">
          <h2>More from the marketplace</h2>
          <div className="st-shelf">
            {others.map((item) => (
              <RelatedCard key={`${item.marketplace}/${item.slug}`} item={item} />
            ))}
          </div>
        </div>
      )}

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
  const apps = catalog.data?.apps ?? [];
  const app = apps.find((item) => item.marketplace === marketplace && item.slug === slug);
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
  return (
    <PackagePage
      key={`${source ?? ""}/${marketplace}/${slug}`}
      app={app}
      allApps={apps}
      source={source}
    />
  );
}
