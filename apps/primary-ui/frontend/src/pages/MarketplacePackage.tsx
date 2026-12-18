import { useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { Button } from "@design-system/ui";

import {
  MarketplaceInstallForm,
  type MarketplaceProjectsData,
} from "../components/marketplace/MarketplaceInstallForm";
import { PackageContentSections } from "../components/marketplace/PackageContentSections";
import { PackageDialog } from "../components/marketplace/PackageDialog";
import { PackageHero } from "../components/marketplace/PackageHero";
import {
  PackageInstalledSection,
  type PackageConfirmationRequest,
} from "../components/marketplace/PackageInstalledSection";
import { PackageMetadataSidebar } from "../components/marketplace/PackageMetadataSidebar";
import { RelatedCard } from "../components/marketplace/RelatedCard";
import { sourceName } from "../lib/app-chat-sources";
import {
  appCategories,
  hasDashboardElements,
  loadDashboards,
  loadMarketplace,
  marketplaceDashboardsKey,
  marketplaceKey,
  marketplaceProjectsKey,
  marketplaceRequest,
  publisherOf,
  readmeBody,
  relatedApps,
  shortCommit,
  sourceLinks,
  storeQuestions,
  whatPhrase,
  type MarketplaceApp,
  type MarketplaceState,
} from "../lib/marketplace";
import { useMarketplaceSource } from "../lib/marketplace-source";
import "../styles/marketplace-store.css";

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
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<PackageConfirmationRequest | null>(null);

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

  const legacy = !app.bundle && app.elements.length === 0;
  const address = { marketplace: app.marketplace, slug: app.slug };
  const elements = app.bundle?.elements.length ? app.bundle.elements : app.elements;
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
      <PackageHero
        app={app}
        source={source}
        primaryCategory={primaryCategory}
        who={who}
        phrase={phrase}
        links={links}
        pin={pin}
        elements={elements}
        installed={installed}
        hasOutdated={hasOutdated}
        busy={busy}
        onInstall={() => openInstall()}
      />

      {(message || (error && !install && !confirmation)) && (
        <div className="st-c space-y-3 pt-6">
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

      <div className="st-c st-detail">
        <div className="st-detail-main">
          {installed && (
            <PackageInstalledSection
              app={app}
              source={source}
              address={address}
              elements={elements}
              dashboards={dashboards.data}
              busy={busy}
              onAct={act}
              onOpenInstall={openInstall}
              onRequestConfirmation={(req) => {
                setError(null);
                setConfirmation(req);
              }}
            />
          )}

          <PackageContentSections
            elements={elements}
            pin={pin}
            features={features}
            usage={usage}
            requirements={requirements}
            readme={readme}
            faq={faq}
            busy={busy}
            onInstallElement={(spec) => openInstall(spec)}
          />
        </div>

        <PackageMetadataSidebar
          app={app}
          categories={categories}
          who={who}
          links={links}
          pin={pin}
          released={released}
          changelog={changelog}
        />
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
        <PackageDialog
          title={`Install ${app.name} on ${machine}`}
          busy={busy}
          onClose={closeInstall}
        >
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
        </PackageDialog>
      )}

      {confirmation && (
        <PackageDialog title={confirmation.title} busy={busy} onClose={() => setConfirmation(null)}>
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
        </PackageDialog>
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
