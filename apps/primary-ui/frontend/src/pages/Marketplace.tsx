import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Bot,
  CheckCircle2,
  FolderKanban,
  LayoutGrid,
  LoaderCircle,
  Package,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { Badge, Button, Card, cn } from "@design-system/ui";
import { Link } from "react-router-dom";
import {
  loadMarketplace,
  marketplaceKey,
  marketplacePath,
  marketplaceRequest,
  type MarketplaceApp,
  type MarketplaceElement,
  type MarketplaceState,
} from "../lib/marketplace";
import { useMarketplaceSource } from "../lib/marketplace-source";

const categories = ["All", "Agents", "Tools", "Dashboards", "Services"] as const;
type Category = (typeof categories)[number];
type Listing = MarketplaceApp;
const kinds: Record<Category, string | undefined> = {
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
    case "dashboard":
      return { label: "Dashboard", Icon: LayoutGrid };
    default:
      return {
        label: kind.trim() ? kind.trim().replace(/^./, (c) => c.toUpperCase()) : "Package",
        Icon: Package,
      };
  }
}

function appInstallSummary(item: Listing): {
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

function uniqueElementKinds(elements: MarketplaceElement[] | undefined): string[] {
  if (!elements?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const el of elements) {
    const normalized = normalizeElementKind(el.kind);
    if (!normalized || normalized === "project" || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function ListingCard({ item }: { item: Listing }) {
  const href = marketplacePath(item);
  const allElements = item.bundle?.elements?.length ? item.bundle.elements : item.elements;
  const elementKinds = uniqueElementKinds(allElements);
  const primaryKind = elementKinds[0] ?? "dashboard";
  const { Icon } = elementKindMeta(primaryKind);
  const icon = imageUrl(item.icon);
  const fallbackIcon = <Icon className="size-5" aria-hidden="true" />;
  // Summary beside the icon: the publisher's summary when there is one, else the description.
  const line = item.summary?.trim() || item.description?.trim() || "";
  const status = appInstallSummary(item);

  // The card is a summary and the whole of it is one single link into the package page;
  // version, gallery, tags, elements and install details live on the package page.
  return (
    <Card className="group hover:border-foreground/25 hover:bg-accent/20 flex flex-col gap-0 overflow-hidden rounded-xl p-0 shadow-none transition-all duration-150 hover:shadow-sm">
      <Link
        to={href}
        data-slot="marketplace-package-link"
        className="focus-visible:ring-ring flex flex-1 flex-col gap-3.5 rounded-[inherit] p-5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-none"
      >
        <div className="flex items-start gap-3.5">
          <span className="bg-muted/70 text-foreground ring-border/60 flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-xl ring-1">
            {icon ? (
              <CatalogImage
                key={icon}
                src={icon}
                alt=""
                slot="marketplace-icon"
                className="size-12 object-contain"
                fallback={fallbackIcon}
              />
            ) : (
              fallbackIcon
            )}
          </span>
          <div className="min-w-0 flex-1 pt-0.5">
            <div className="flex items-start justify-between gap-2">
              <h3 className="truncate font-semibold tracking-tight">{item.name}</h3>
              <ArrowUpRight
                className="text-muted-foreground/60 group-hover:text-foreground mt-0.5 size-4 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                aria-hidden="true"
              />
            </div>
            {line && (
              <p
                data-slot="marketplace-summary"
                title={item.description?.trim() || line}
                className="text-muted-foreground mt-1 line-clamp-2 text-sm leading-relaxed"
              >
                {line}
              </p>
            )}
          </div>
        </div>

        {(elementKinds.length > 0 || status.installed) && (
          <div className="border-border/50 mt-auto flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {elementKinds.map((kind) => {
                const meta = elementKindMeta(kind);
                const KindIcon = meta.Icon;
                return (
                  <span
                    key={kind}
                    className="bg-muted/70 text-muted-foreground inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium"
                  >
                    <KindIcon className="size-3" aria-hidden="true" />
                    {meta.label}
                  </span>
                );
              })}
            </div>
            {status.outdated ? (
              <Badge variant="warning" className="text-[11px]">
                Update available
              </Badge>
            ) : status.installed ? (
              <Badge variant="success" className="gap-1 text-[11px]">
                <CheckCircle2 className="size-3" aria-hidden="true" />
                Installed
              </Badge>
            ) : null}
          </div>
        )}
      </Link>
    </Card>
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
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<Category>("All");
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
  const outdatedCount = allApps.filter((item) => appInstallSummary(item).outdated).length;

  const matchesCategory = (item: Listing, cat: Category) => {
    const wanted = kinds[cat];
    if (!wanted) return true;
    const els = item.bundle?.elements?.length ? item.bundle.elements : item.elements;
    return Boolean(els?.some((element) => normalizeElementKind(element.kind) === wanted));
  };

  const items = allApps.filter((item) => {
    if (!matchesCategory(item, category)) return false;
    if (onlyInstalled && !appInstallSummary(item).installed) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return `${item.name} ${item.summary ?? ""} ${item.description ?? ""} ${item.keywords?.join(" ") ?? ""} ${item.elements?.map((element) => element.name).join(" ") ?? ""}`
      .toLowerCase()
      .includes(q);
  });

  return (
    <main
      aria-label="Marketplace"
      className="mx-auto w-full max-w-7xl py-5 sm:px-4 sm:py-8 lg:px-6 lg:py-10"
    >
      {/* Hero banner */}
      <header className="from-card via-card to-muted/40 relative mb-8 overflow-hidden rounded-2xl border bg-gradient-to-br p-6 sm:p-8">
        <div
          aria-hidden="true"
          className="bg-primary/5 pointer-events-none absolute -top-20 -right-20 size-64 rounded-full blur-3xl"
        />
        <div className="relative flex flex-wrap items-end justify-between gap-6">
          <div className="min-w-0 max-w-2xl">
            <p className="bg-muted/80 text-muted-foreground mb-3 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium tracking-wide">
              <Package className="size-3.5" aria-hidden="true" /> ADI COLLECTION
            </p>
            <h2 className="text-3xl font-semibold tracking-tight sm:text-4xl">
              Make ADI your own.
            </h2>
            <p className="text-muted-foreground mt-3 text-sm leading-relaxed">
              Discover agents, tools, and apps for your workspace. Pick a package, explore what’s
              inside, and install it on {machine}.
            </p>
          </div>
          {catalog.data && (
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="bg-background/80 rounded-xl border px-3.5 py-2 text-center backdrop-blur-xs">
                <p className="text-lg leading-none font-semibold tabular-nums">{allApps.length}</p>
                <p className="text-muted-foreground mt-1 text-[11px]">Available</p>
              </div>
              <div className="bg-background/80 rounded-xl border px-3.5 py-2 text-center backdrop-blur-xs">
                <p className="text-lg leading-none font-semibold tabular-nums">{installedCount}</p>
                <p className="text-muted-foreground mt-1 text-[11px]">Installed</p>
              </div>
              {outdatedCount > 0 && (
                <div className="bg-warning/10 border-warning/30 rounded-xl border px-3.5 py-2 text-center">
                  <p className="text-warning-foreground text-lg leading-none font-semibold tabular-nums">
                    {outdatedCount}
                  </p>
                  <p className="text-muted-foreground mt-1 text-[11px]">Updates</p>
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      {/* Filter bar */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Package category"
            className="bg-muted/40 inline-flex flex-wrap gap-1 rounded-xl border p-1"
          >
            {categories.map((value) => {
              const count = allApps.filter((item) => matchesCategory(item, value)).length;
              const active = category === value;
              return (
                <Button
                  key={value}
                  variant="ghost"
                  size="sm"
                  aria-pressed={active}
                  className={cn(
                    "h-8 rounded-lg px-3 text-xs",
                    active
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => setCategory(value)}
                >
                  {value}
                  {catalog.data && value !== "All" && count > 0 && (
                    <span className="text-muted-foreground ml-1 tabular-nums">{count}</span>
                  )}
                </Button>
              );
            })}
          </div>
          {installedCount > 0 && (
            <Button
              variant="outline"
              size="sm"
              aria-pressed={onlyInstalled}
              className={cn(
                "h-9 gap-1.5 rounded-xl text-xs",
                onlyInstalled && "border-foreground/30 bg-accent text-accent-foreground",
              )}
              onClick={() => setOnlyInstalled((prev) => !prev)}
            >
              <Sparkles className="size-3.5" aria-hidden="true" />
              Installed ({installedCount})
            </Button>
          )}
        </div>
        <div className="bg-background/80 focus-within:ring-ring flex w-full items-center gap-2 rounded-xl border px-3 focus-within:ring-2 sm:w-72">
          <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          <input
            aria-label="Search marketplace"
            placeholder="Search marketplace…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="placeholder:text-muted-foreground h-9 w-full min-w-0 bg-transparent text-sm outline-none"
          />
          {search && (
            <button
              aria-label="Clear search"
              className="focus-visible:ring-ring rounded-sm focus-visible:ring-2"
              onClick={() => setSearch("")}
            >
              <X className="text-muted-foreground size-4" />
            </button>
          )}
        </div>
      </div>

      {/* One row: how many packages match on the left, the catalog refresh on the right. */}
      <div className="mb-5 flex items-center justify-between gap-3">
        {catalog.data ? (
          <p role="status" data-slot="marketplace-count" className="text-muted-foreground text-xs">
            {items.length} {items.length === 1 ? "package" : "packages"}
          </p>
        ) : (
          <span aria-hidden="true" />
        )}
        <Button
          variant="outline"
          size="sm"
          disabled={sync.isPending}
          disabledReason="The marketplace catalog is being refreshed."
          onClick={() => sync.mutate()}
        >
          <RefreshCw
            className={cn("size-3.5", sync.isPending && "motion-safe:animate-spin")}
            aria-hidden="true"
          />
          {sync.isPending ? "Refreshing…" : "Refresh catalog"}
        </Button>
      </div>

      {sync.isError && (
        <p
          role="alert"
          className="bg-destructive/5 border-destructive/30 text-destructive mb-4 rounded-xl border px-4 py-3 text-sm"
        >
          {sync.error.message}
        </p>
      )}
      {sync.isSuccess && (
        <p
          role="status"
          className="bg-muted/40 text-muted-foreground mb-4 rounded-xl border px-4 py-3 text-sm whitespace-pre-wrap"
        >
          {sync.data.message}
        </p>
      )}
      {catalog.data?.sources
        .filter((entry) => entry.error)
        .map((entry) => (
          <p
            key={entry.name}
            role="alert"
            className="bg-destructive/5 border-destructive/30 text-destructive mb-4 rounded-xl border px-4 py-3 text-sm"
          >
            {entry.name}: {entry.error}. Showing the last cached catalog.
          </p>
        ))}

      {catalog.isPending ? (
        <div className="space-y-4">
          <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
            <LoaderCircle className="size-4 motion-safe:animate-spin" /> Loading packages…
          </p>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-hidden="true">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div key={idx} className="bg-card h-36 animate-pulse rounded-xl border p-5">
                <div className="flex items-start gap-3.5">
                  <div className="bg-muted size-12 rounded-xl" />
                  <div className="flex-1 space-y-2 pt-1">
                    <div className="bg-muted h-4 w-1/2 rounded" />
                    <div className="bg-muted/70 h-3 w-full rounded" />
                    <div className="bg-muted/70 h-3 w-3/4 rounded" />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : catalog.isError ? (
        <div role="alert" className="bg-card rounded-2xl border p-6">
          <p className="font-medium">Couldn’t load the marketplace on {machine}.</p>
          <p className="text-muted-foreground mt-1 text-sm">{catalog.error.message}</p>
          <Button variant="outline" className="mt-4" onClick={() => void catalog.refetch()}>
            Try again
          </Button>
        </div>
      ) : items.length ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {items.map((item) => (
            <ListingCard key={`${item.marketplace}/${item.slug}`} item={item} />
          ))}
        </div>
      ) : (
        <div className="bg-muted/15 rounded-2xl border border-dashed py-16 text-center">
          <Search className="text-muted-foreground mx-auto mb-4 size-6" />
          <h3 className="font-medium">No packages found</h3>
          <p className="text-muted-foreground mt-2 text-sm">Try another search or category.</p>
          <Button
            variant="outline"
            className="mt-5"
            onClick={() => {
              setSearch("");
              setCategory("All");
              setOnlyInstalled(false);
            }}
          >
            Reset filters
          </Button>
        </div>
      )}
    </main>
  );
}
