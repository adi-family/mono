import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Download,
  Globe,
  LoaderCircle,
  Package,
  RefreshCw,
} from "lucide-react";
import { Badge, Button, Card } from "@design-system/ui";
import {
  loadMarketplace,
  marketplaceKey,
  marketplaceRequest,
  type MarketplaceState,
} from "../lib/marketplace";
import { useMarketplaceSource } from "../lib/marketplace-source";
import {
  isValidLocalName,
  packageInstallHref,
  parseInstallLinkParams,
  resolveInstallSource,
  type InstallLinkIntent,
} from "../lib/marketplace-install-link";

const inputClass =
  "border-input bg-background focus-visible:ring-ring h-10 w-full rounded-md border px-3 text-sm outline-none focus-visible:ring-2";

export function MarketplaceInstall() {
  const [source] = useMarketplaceSource();
  const [searchParams] = useSearchParams();
  const queryKey = searchParams.toString();
  return <InstallHandoff key={`${source ?? ""}:${queryKey}`} source={source} />;
}

function InstallHandoff({ source }: { source?: string }) {
  const [searchParams] = useSearchParams();
  const parsed = useMemo(() => parseInstallLinkParams(searchParams), [searchParams]);

  useEffect(() => {
    document.title = "Install from Marketplace — ADI";
  }, []);

  if (!parsed.ok) {
    return (
      <HandoffShell>
        <Card className="p-6">
          <div className="flex items-start gap-3">
            <AlertTriangle className="text-destructive mt-0.5 size-5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1 space-y-3">
              <h1 className="text-lg font-semibold">Invalid install link</h1>
              <p className="text-muted-foreground text-sm">{parsed.error}</p>
              <div className="pt-1">
                <Button asChild variant="outline" size="sm">
                  <Link to="/marketplace">
                    <ArrowLeft className="mr-1.5 size-4" aria-hidden="true" />
                    Back to Marketplace
                  </Link>
                </Button>
              </div>
            </div>
          </div>
        </Card>
      </HandoffShell>
    );
  }

  return <ResolvedHandoff source={source} intent={parsed.intent} />;
}

function ResolvedHandoff({ source, intent }: { source?: string; intent: InstallLinkIntent }) {
  const navigate = useNavigate();
  const cache = useQueryClient();
  const key = marketplaceKey(source);
  const machine = source ?? "this machine";
  const [localNameInput, setLocalNameInput] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const autoSyncedRef = useRef(false);

  const catalog = useQuery({
    queryKey: key,
    queryFn: loadMarketplace(source),
    staleTime: 0,
    retry: false,
  });

  const addSource = useMutation({
    mutationFn: ({ name, url }: { name: string; url: string }) =>
      marketplaceRequest<{ state: MarketplaceState; message: string }>(
        source,
        "/marketplace/sources/add",
        { name, url, sync: true },
      ),
    onSuccess: async (result) => {
      setFormError(null);
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData(key, result.state);
    },
    onError: (cause) => {
      setFormError(
        cause instanceof Error ? cause.message : "Could not add this marketplace. Try again.",
      );
    },
  });

  const syncCatalog = useMutation({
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

  const resolved = useMemo(
    () => (catalog.data ? resolveInstallSource(intent, catalog.data.sources) : null),
    [catalog.data, intent],
  );

  const matchedApp = useMemo(() => {
    if (!catalog.data || resolved?.status !== "configured" || !intent.slug) return null;
    return (
      catalog.data.apps.find(
        (app) => app.marketplace === resolved.localName && app.slug === intent.slug,
      ) ?? null
    );
  }, [catalog.data, resolved, intent.slug]);

  useEffect(() => {
    if (!catalog.data || !resolved || resolved.status !== "configured") return;

    if (!intent.slug) {
      navigate("/marketplace", { replace: true });
      return;
    }

    if (matchedApp) {
      navigate(packageInstallHref(resolved.localName, intent.slug, intent.element), {
        replace: true,
      });
      return;
    }

    if (!autoSyncedRef.current && !syncCatalog.isPending) {
      autoSyncedRef.current = true;
      syncCatalog.mutate();
    }
  }, [catalog.data, resolved, intent.slug, intent.element, matchedApp, navigate, syncCatalog]);

  if (catalog.isPending) {
    return (
      <HandoffShell>
        <Card className="p-6">
          <div className="text-muted-foreground flex items-center gap-3 text-sm">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            Checking configured marketplaces on {machine}…
          </div>
        </Card>
      </HandoffShell>
    );
  }

  if (catalog.isError || !resolved) {
    return (
      <HandoffShell>
        <Card className="p-6">
          <div className="flex items-start gap-3">
            <AlertTriangle className="text-destructive mt-0.5 size-5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1 space-y-3">
              <h1 className="text-lg font-semibold">Could not load marketplaces</h1>
              <p className="text-muted-foreground text-sm">
                {catalog.error instanceof Error
                  ? catalog.error.message
                  : "Unable to reach the ADI marketplace API."}
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button size="sm" onClick={() => void catalog.refetch()}>
                  <RefreshCw className="mr-1.5 size-4" aria-hidden="true" />
                  Try again
                </Button>
                <Button asChild variant="outline" size="sm">
                  <Link to="/marketplace">Back to Marketplace</Link>
                </Button>
              </div>
            </div>
          </div>
        </Card>
      </HandoffShell>
    );
  }

  if (resolved.status === "unresolvable") {
    return (
      <HandoffShell>
        <Card className="p-6">
          <div className="flex items-start gap-3">
            <AlertTriangle className="text-destructive mt-0.5 size-5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1 space-y-3">
              <h1 className="text-lg font-semibold">Marketplace not found</h1>
              <p className="text-muted-foreground text-sm">{resolved.error}</p>
              <div className="pt-1">
                <Button asChild variant="outline" size="sm">
                  <Link to="/marketplace">
                    <ArrowLeft className="mr-1.5 size-4" aria-hidden="true" />
                    Browse Marketplace
                  </Link>
                </Button>
              </div>
            </div>
          </div>
        </Card>
      </HandoffShell>
    );
  }

  if (resolved.status === "missing") {
    const missingUrl = resolved.url;
    const nameValue = localNameInput ?? resolved.suggestedName;
    const nameValid = isValidLocalName(nameValue);

    function handleAdd(event: React.FormEvent) {
      event.preventDefault();
      const trimmed = nameValue.trim();
      if (!isValidLocalName(trimmed)) {
        setFormError("Use lowercase letters, numbers, dots, hyphens, or underscores.");
        return;
      }
      setFormError(null);
      addSource.mutate({ name: trimmed, url: missingUrl });
    }

    return (
      <HandoffShell>
        <Card className="p-6 sm:p-7">
          <div className="space-y-5">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className="gap-1">
                  <Globe className="size-3" aria-hidden="true" />
                  Step 1{intent.slug ? " of 2" : ""}
                </Badge>
                {intent.slug && (
                  <span className="text-muted-foreground text-xs">
                    Next: install <span className="text-foreground font-medium">{intent.slug}</span>
                    {intent.element ? ` (${intent.element})` : ""}
                  </span>
                )}
              </div>
              <h1 className="text-xl font-semibold tracking-tight">Add marketplace to ADI?</h1>
              <p className="text-muted-foreground text-sm leading-relaxed">
                {intent.slug
                  ? `This package is published in a marketplace that isn’t added on ${machine} yet. Add and sync it first, then you’ll be prompted to install `
                  : `Add this marketplace source to ${machine} so you can browse and install its packages.`}
                {intent.slug && (
                  <span className="text-foreground font-medium">
                    {intent.slug}
                    {intent.element ? ` (${intent.element})` : ""}
                  </span>
                )}
                {intent.slug ? "." : ""}
              </p>
            </div>

            <div className="bg-muted/50 space-y-1 rounded-lg border p-3.5">
              <p className="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">
                Manifest URL
              </p>
              <p className="font-mono text-xs break-all" data-slot="install-source-url">
                {resolved.url}
              </p>
            </div>

            <form onSubmit={handleAdd} className="space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="marketplace-local-name" className="text-sm font-medium">
                  Local marketplace name
                </label>
                <input
                  id="marketplace-local-name"
                  type="text"
                  value={nameValue}
                  disabled={addSource.isPending}
                  onChange={(e) => setLocalNameInput(e.target.value)}
                  className={inputClass}
                  placeholder="partner"
                />
                <p className="text-muted-foreground text-xs">
                  Used locally in addresses like{" "}
                  <code className="font-mono">
                    {nameValue.trim() || "marketplace"}/{intent.slug ?? "package"}
                  </code>
                  . Adding a marketplace only reads its listing — nothing is installed or run until
                  you confirm.
                </p>
              </div>

              {formError && (
                <div
                  role="alert"
                  className="bg-destructive/10 text-destructive border-destructive/20 flex items-start gap-2 rounded-lg border px-3 py-2.5 text-sm"
                >
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span>{formError}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <Button asChild variant="outline">
                  <Link to="/marketplace">Cancel</Link>
                </Button>
                <Button
                  type="submit"
                  disabled={addSource.isPending || !nameValid}
                  disabledReason={
                    addSource.isPending
                      ? "Adding and syncing this marketplace."
                      : "Enter a valid local marketplace name."
                  }
                >
                  {addSource.isPending ? (
                    <>
                      <LoaderCircle className="mr-1.5 size-4 animate-spin" aria-hidden="true" />
                      Adding & syncing…
                    </>
                  ) : intent.slug ? (
                    <>
                      <Download className="mr-1.5 size-4" aria-hidden="true" />
                      Add marketplace & continue
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="mr-1.5 size-4" aria-hidden="true" />
                      Add & sync marketplace
                    </>
                  )}
                </Button>
              </div>
            </form>
          </div>
        </Card>
      </HandoffShell>
    );
  }

  // Configured source: either redirecting to the package install dialog, syncing, or missing slug.
  if (matchedApp || !intent.slug || syncCatalog.isPending) {
    return (
      <HandoffShell>
        <Card className="p-6">
          <div className="text-muted-foreground flex items-center gap-3 text-sm">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            {syncCatalog.isPending
              ? `Syncing ${resolved.localName} to locate ${intent.slug}…`
              : intent.slug
                ? `Opening ${intent.slug} from ${resolved.localName}…`
                : "Opening Marketplace…"}
          </div>
        </Card>
      </HandoffShell>
    );
  }

  return (
    <HandoffShell>
      <Card className="p-6">
        <div className="flex items-start gap-3">
          <Package className="text-muted-foreground mt-0.5 size-5 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1 space-y-3">
            <h1 className="text-lg font-semibold">Package not found in {resolved.localName}</h1>
            <p className="text-muted-foreground text-sm">
              The marketplace{" "}
              <span className="text-foreground font-medium">{resolved.localName}</span> is
              configured, but it does not list a package named{" "}
              <code className="text-foreground font-mono">{intent.slug}</code>.
            </p>
            {syncCatalog.isError && (
              <p className="text-destructive text-xs">
                Sync error:{" "}
                {syncCatalog.error instanceof Error
                  ? syncCatalog.error.message
                  : "Could not refresh the marketplace listing."}
              </p>
            )}
            <div className="flex flex-wrap gap-2 pt-1">
              <Button size="sm" onClick={() => syncCatalog.mutate()}>
                <RefreshCw className="mr-1.5 size-4" aria-hidden="true" />
                Sync again
              </Button>
              <Button asChild variant="outline" size="sm">
                <Link to="/marketplace">Browse Marketplace</Link>
              </Button>
            </div>
          </div>
        </div>
      </Card>
    </HandoffShell>
  );
}

function HandoffShell({ children }: { children: React.ReactNode }) {
  return (
    <main
      aria-label="Marketplace Install"
      className="mx-auto flex w-full max-w-xl flex-col gap-4 py-8 sm:px-4 sm:py-12"
    >
      <div>
        <Link
          to="/marketplace"
          className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-sm transition-colors"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Marketplace
        </Link>
      </div>
      {children}
    </main>
  );
}
