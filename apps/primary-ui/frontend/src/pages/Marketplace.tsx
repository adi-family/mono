import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  Box,
  Download,
  FolderKanban,
  LayoutGrid,
  LoaderCircle,
  Package,
  Plug,
  RefreshCw,
  Search,
  Server,
  Wrench,
  X,
} from "lucide-react";
import { cn } from "@design-system/ui";
import { Link, useSearchParams } from "react-router-dom";
import {
  appCategories,
  categoryTitle,
  contentsPhrase,
  loadMarketplace,
  marketplaceKey,
  marketplacePath,
  marketplaceRequest,
  publisherOf,
  STORE_CATEGORIES,
  type MarketplaceApp,
  type MarketplaceState,
} from "../lib/marketplace";
import { useMarketplaceSource } from "../lib/marketplace-source";

const componentFilters = ["All", "Agents", "Tools", "Dashboards", "Services"] as const;
const componentKinds: Record<string, string | undefined> = {
  All: undefined,
  Agents: "agent",
  Tools: "tool",
  Dashboards: "dashboard",
  Services: "service",
};

export function imageUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const url = value.trim();
  return /^(https:\/\/|data:image\/)/i.test(url) ? url : undefined;
}

export function CatalogImage({
  src,
  alt,
  slot,
  className,
  fallback,
}: {
  src: string;
  alt: string;
  slot: string;
  className: string;
  fallback?: ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  return failed ? (
    (fallback ?? (
      <div
        className={cn("text-muted-foreground flex items-center justify-center text-xs", className)}
      >
        Image unavailable
      </div>
    ))
  ) : (
    <img
      src={src}
      alt={alt}
      data-slot={slot}
      className={className}
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

export function normalizeElementKind(kind: string): string {
  return kind.trim().toLowerCase().replace(/s$/, "");
}

export function elementKindMeta(kind: string): {
  label: string;
  Icon: typeof LayoutGrid;
} {
  switch (normalizeElementKind(kind)) {
    case "agent":
      return { label: "Agent", Icon: Bot };
    case "tool":
      return { label: "Tool", Icon: Wrench };
    case "service":
      return { label: "Service", Icon: Server };
    case "project":
      return { label: "Project", Icon: FolderKanban };
    case "mcp":
      return { label: "MCP server", Icon: Plug };
    case "dashboard":
      return { label: "Dashboard", Icon: LayoutGrid };
    default:
      return {
        label: kind.trim() ? kind.trim().replace(/^./, (c) => c.toUpperCase()) : "Package",
        Icon: Package,
      };
  }
}

function appInstallSummary(item: MarketplaceApp): {
  installed: boolean;
  outdated: boolean;
  copies: number;
} {
  const legacyCopies = item.installs?.length ?? 0;
  const bundleCopies = item.bundle?.installs?.length ?? 0;
  const copies = Math.max(legacyCopies, bundleCopies);
  const installed = legacyCopies > 0 || bundleCopies > 0;
  const outdated =
    Boolean(item.installs?.some((copy) => copy.outdated)) ||
    Boolean(item.bundle?.installs?.some((copy) => copy.outdated));
  return { installed, outdated, copies };
}

function ListingCard({ item }: { item: MarketplaceApp }) {
  const href = marketplacePath(item);
  const allElements = item.bundle?.elements?.length ? item.bundle.elements : item.elements;
  const primaryKind = allElements[0]?.kind ?? "dashboard";
  const { Icon } = elementKindMeta(primaryKind);
  const icon = imageUrl(item.icon);
  const fallbackIcon = <Icon className="size-5" aria-hidden="true" />;
  const line = item.summary?.trim() || item.description?.trim() || "";
  const status = appInstallSummary(item);
  const who = publisherOf(item);
  const carried = contentsPhrase(allElements);

  // The whole card is one single link into the package page — no buttons, no nested anchors,
  // and version lives on the package page.
  return (
    <div data-slot="card" className="st-card">
      <Link to={href} data-slot="marketplace-package-link" className="st-card-link">
        <span className="st-card-head">
          <span className="st-app-icon size-10">
            {icon ? (
              <CatalogImage
                key={icon}
                src={icon}
                alt=""
                slot="marketplace-icon"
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
        {line && (
          <span
            data-slot="marketplace-summary"
            title={item.description?.trim() || line}
            className="st-card-desc"
          >
            {line}
          </span>
        )}
        <span className="st-card-foot">
          <span>{carried ? carried.charAt(0).toUpperCase() + carried.slice(1) : "Bundle"}</span>
          {status.outdated ? (
            <span className="st-pill st-pill-warn">
              <span className="st-dot st-dot-warn" />
              Update available
            </span>
          ) : status.installed ? (
            <span className="st-pill">
              <span className="st-dot st-dot-ok" />
              Installed
            </span>
          ) : null}
        </span>
      </Link>
    </div>
  );
}

function FeaturedLead({ item }: { item: MarketplaceApp }) {
  const href = marketplacePath(item);
  const firstMedia = item.gallery?.[0];
  const coverUrl = firstMedia
    ? imageUrl(firstMedia.kind === "video" ? firstMedia.poster : firstMedia.url)
    : undefined;
  const who = publisherOf(item);
  const icon = imageUrl(item.icon);
  const els = item.bundle?.elements?.length ? item.bundle.elements : item.elements;
  const carried = contentsPhrase(els);
  const desc = item.summary?.trim() || item.description?.trim() || "";

  return (
    <section className="st-lead" aria-label="Featured bundle">
      <div className="st-feature">
        <p className="st-feature-label">Featured bundle</p>
        <div className="st-feature-body">
          {coverUrl && (
            <Link className="st-feature-shot" to={href} tabIndex={-1} aria-hidden="true">
              <img src={coverUrl} alt="" decoding="async" referrerPolicy="no-referrer" />
            </Link>
          )}
          <div className="st-feature-text">
            <div className="st-feature-title">
              <span className="st-app-icon size-10">
                {icon ? (
                  <CatalogImage
                    src={icon}
                    alt=""
                    slot="marketplace-featured-icon"
                    className="size-10 object-contain"
                    fallback={<Package className="size-5" aria-hidden="true" />}
                  />
                ) : (
                  <Package className="size-5" aria-hidden="true" />
                )}
              </span>
              <div className="min-w-0">
                <h2>
                  <Link to={href}>{item.name}</Link>
                </h2>
                {who && <p className="st-card-by">by {who.name}</p>}
              </div>
              <span className="st-tag st-feature-tag">
                <Box className="size-3.5" aria-hidden="true" />
                {carried ? carried.charAt(0).toUpperCase() + carried.slice(1) : "Bundle"} · pinned
                commit
              </span>
            </div>
            {desc && <p className="st-feature-desc">{desc}</p>}
            <p className="st-feature-act">
              <Link className="st-btn st-btn-primary" to={`${href}?install=1`}>
                <Download className="size-4" aria-hidden="true" />
                Install in ADI
              </Link>
              <Link className="st-btn" to={href}>
                View details
              </Link>
            </p>
          </div>
        </div>
      </div>
      <div className="st-how">
        <h2>How it works</h2>
        <p>
          Every item is a git repository pinned to one exact commit. Installing clones it onto your
          machine, where you can read every file — and start or stop it from your own panel.
        </p>
      </div>
    </section>
  );
}

export function Marketplace() {
  const [source] = useMarketplaceSource();
  // Another machine is another catalog: its view starts afresh.
  return <Catalog key={source ?? ""} source={source} />;
}

function Catalog({ source }: { source?: string }) {
  const cache = useQueryClient();
  const key = marketplaceKey(source);
  const machine = source ?? "this machine";
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState("");
  const [selectedFilter, setSelectedFilter] = useState<string>(
    () => searchParams.get("category")?.trim().toLowerCase() || "All",
  );
  const [onlyInstalled, setOnlyInstalled] = useState(false);
  const catalog = useQuery({
    queryKey: key,
    queryFn: loadMarketplace(source),
    staleTime: 30000,
    retry: false,
  });
  const sync = useMutation({
    mutationFn: () =>
      marketplaceRequest<{ state: MarketplaceState; message: string }>(
        source,
        "/marketplace/sync",
        null,
      ),
    onSuccess: async (result) => {
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData(key, result.state);
    },
  });
  useEffect(() => {
    document.title = "Marketplace — ADI";
  }, []);

  const allApps = catalog.data?.apps ?? [];
  const installedCount = allApps.filter((item) => appInstallSummary(item).installed).length;

  // Prefer Store categories when the catalog publishes them; otherwise fall back to component kinds.
  const presentCategories = STORE_CATEGORIES.filter((cat) =>
    allApps.some((app) => appCategories(app).includes(cat.slug)),
  );
  const useStoreCategories = presentCategories.length > 0;

  const selectFilter = (next: string) => {
    setSelectedFilter(next);
    const params = new URLSearchParams(searchParams);
    if (next === "All" || !useStoreCategories) {
      params.delete("category");
    } else {
      params.set("category", next);
    }
    setSearchParams(params, { replace: true });
  };

  const matchesFilter = (item: MarketplaceApp, filter: string) => {
    if (filter === "All") return true;
    if (useStoreCategories) {
      return appCategories(item).includes(filter);
    }
    const wanted = componentKinds[filter];
    if (!wanted) return true;
    const els = item.bundle?.elements?.length ? item.bundle.elements : item.elements;
    return Boolean(els?.some((element) => normalizeElementKind(element.kind) === wanted));
  };

  const items = allApps.filter((item) => {
    if (!matchesFilter(item, selectedFilter)) return false;
    if (onlyInstalled && !appInstallSummary(item).installed) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    const cats = appCategories(item).flatMap((slug) => [slug, categoryTitle(slug)]);
    return `${item.name} ${item.slug} ${item.summary ?? ""} ${item.description ?? ""} ${item.tagline ?? ""} ${cats.join(" ")} ${item.keywords?.join(" ") ?? ""} ${item.elements?.map((element) => element.name).join(" ") ?? ""}`
      .toLowerCase()
      .includes(q);
  });

  // Pick a featured bundle (with a gallery) when browsing the full catalog with 3+ items.
  const featured =
    !search.trim() && selectedFilter === "All" && !onlyInstalled && allApps.length > 2
      ? (allApps.find((app) => app.gallery?.length > 0) ?? allApps[0])
      : undefined;

  return (
    <main aria-label="Marketplace" className="adi-store w-full">
      <div className="st-c st-front">
        <section className="st-intro">
          <h1>Marketplace</h1>
          <p className="st-lede">
            Bundles of dashboards, agents, tools and services pinned to a git commit. Pick a
            package, inspect what’s inside, and install it on{" "}
            <span className="text-foreground font-medium">{machine}</span>.
          </p>
        </section>

        {featured && <FeaturedLead item={featured} />}

        {/* Filter chips + search */}
        <div className="st-controls">
          <div className="st-chips" role="group" aria-label="Package category">
            <button
              type="button"
              aria-pressed={selectedFilter === "All"}
              className={cn("st-chip", selectedFilter === "All" && "is-on")}
              onClick={() => selectFilter("All")}
            >
              All
            </button>
            {useStoreCategories
              ? presentCategories.map((cat) => (
                  <button
                    key={cat.slug}
                    type="button"
                    aria-pressed={selectedFilter === cat.slug}
                    className={cn("st-chip", selectedFilter === cat.slug && "is-on")}
                    onClick={() => selectFilter(cat.slug)}
                  >
                    {cat.title}
                  </button>
                ))
              : componentFilters.slice(1).map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={selectedFilter === value}
                    className={cn("st-chip", selectedFilter === value && "is-on")}
                    onClick={() => selectFilter(value)}
                  >
                    {value}
                  </button>
                ))}
            {installedCount > 0 && (
              <button
                type="button"
                aria-pressed={onlyInstalled}
                className={cn("st-chip", onlyInstalled && "is-on")}
                onClick={() => setOnlyInstalled((prev) => !prev)}
              >
                Installed ({installedCount})
              </button>
            )}
          </div>

          <div className="st-search">
            <Search className="st-search-ic size-4" aria-hidden="true" />
            <input
              aria-label="Search marketplace"
              placeholder="Search marketplace…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {search && (
              <button
                type="button"
                aria-label="Clear search"
                className="st-search-clear"
                onClick={() => setSearch("")}
              >
                <X className="size-4" />
              </button>
            )}
          </div>
        </div>

        {/* One row: how many packages match on the left, catalog refresh on the right. */}
        <div className="st-meta-row">
          {catalog.data ? (
            <p role="status" data-slot="marketplace-count" className="st-count">
              {items.length} {items.length === 1 ? "package" : "packages"}
            </p>
          ) : (
            <span aria-hidden="true" />
          )}
          <button
            type="button"
            className="st-btn st-btn-sm"
            disabled={sync.isPending}
            onClick={() => sync.mutate()}
          >
            <RefreshCw
              className={cn("size-3.5", sync.isPending && "motion-safe:animate-spin")}
              aria-hidden="true"
            />
            {sync.isPending ? "Refreshing…" : "Refresh catalog"}
          </button>
        </div>

        {sync.isError && (
          <p role="alert" className="st-notice st-notice-err">
            {sync.error.message}
          </p>
        )}
        {sync.isSuccess && (
          <p role="status" className="st-notice">
            {sync.data.message}
          </p>
        )}
        {catalog.data?.sources
          .filter((entry) => entry.error)
          .map((entry) => (
            <p key={entry.name} role="alert" className="st-notice st-notice-err">
              {entry.name}: {entry.error}. Showing the last cached catalog.
            </p>
          ))}

        {catalog.isPending ? (
          <div className="space-y-4">
            <p role="status" className="flex items-center gap-2 text-sm text-[var(--st-ink-2)]">
              <LoaderCircle className="size-4 motion-safe:animate-spin" /> Loading packages…
            </p>
            <div className="st-shelf" aria-hidden="true">
              {Array.from({ length: 6 }).map((_, idx) => (
                <div key={idx} className="st-card h-36 animate-pulse p-4">
                  <div className="flex items-start gap-3">
                    <div className="size-10 rounded-lg bg-[var(--st-bg-active)]" />
                    <div className="flex-1 space-y-2 pt-1">
                      <div className="h-4 w-1/2 rounded bg-[var(--st-bg-active)]" />
                      <div className="h-3 w-full rounded bg-[var(--st-bg-active)]" />
                      <div className="h-3 w-3/4 rounded bg-[var(--st-bg-active)]" />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : catalog.isError ? (
          <div role="alert" className="st-panel">
            <p className="font-medium">Couldn’t load the marketplace on {machine}.</p>
            <p className="mt-1 text-sm text-[var(--st-ink-2)]">{catalog.error.message}</p>
            <button type="button" className="st-btn mt-4" onClick={() => void catalog.refetch()}>
              Try again
            </button>
          </div>
        ) : items.length ? (
          <div className="st-shelf">
            {items.map((item) => (
              <ListingCard key={`${item.marketplace}/${item.slug}`} item={item} />
            ))}
          </div>
        ) : allApps.length === 0 ? (
          <div className="st-panel py-12 text-center">
            <Package className="mx-auto mb-3 size-6 text-[var(--st-ink-3)]" />
            <h3 className="font-medium">No packages in the catalog yet</h3>
            <p className="mt-1 text-sm text-[var(--st-ink-2)]">
              Sync the catalog to load available dashboards, agents, tools, and services.
            </p>
            <button
              type="button"
              className="st-btn mt-4"
              disabled={sync.isPending}
              onClick={() => sync.mutate()}
            >
              <RefreshCw
                className={cn("size-3.5", sync.isPending && "motion-safe:animate-spin")}
                aria-hidden="true"
              />
              {sync.isPending ? "Refreshing…" : "Refresh catalog"}
            </button>
          </div>
        ) : (
          <div className="st-panel py-12 text-center">
            <Search className="mx-auto mb-3 size-6 text-[var(--st-ink-3)]" />
            <h3 className="font-medium">No packages found</h3>
            <p className="mt-1 text-sm text-[var(--st-ink-2)]">Try another search or category.</p>
            <button
              type="button"
              className="st-btn mt-4"
              onClick={() => {
                setSearch("");
                selectFilter("All");
                setOnlyInstalled(false);
              }}
            >
              Reset filters
            </button>
          </div>
        )}
      </div>
    </main>
  );
}
