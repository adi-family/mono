import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  Copy,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { Badge, Button, Card, Select, SettingsSection } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import { copyText } from "../../lib/copy-text";
import { settingsRequest } from "../../lib/settings-api";
import { useSettingsSource } from "../../lib/settings-source";
import {
  SOFTWARE_GROUPS,
  SOFTWARE_STALE_TIME_MS,
  formatScannedAt,
  groupCategories,
  loadSoftware,
  newSoftwareHref,
  readCachedSoftware,
  softwareHref,
  softwareKey,
  sourceDisplayLabel,
  writeCachedSoftware,
  type CategoryWithInstalls,
  type SaveSoftware,
  type SoftwareFilter,
  type SoftwareInstall,
  type SoftwareProbe,
  type SoftwareState,
} from "../../lib/software";
import { ConfirmDialog } from "./ConfirmDialog";
import { SoftwareEditor } from "./SoftwareEditor";
import { SoftwareIcon } from "./SoftwareIcon";

const description =
  "Auto-detected CLIs and runtimes on this machine, grouped by category. Add custom builds manually and choose the default ADI uses.";

function useSoftwareActions(source?: string) {
  const cache = useQueryClient();
  const key = softwareKey(source);
  const pending = useRef(false);
  const carried = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<SoftwareProbe | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function write(label: string, path: string, body: unknown): Promise<SoftwareState | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(label);
    setError(null);
    setFailed(null);
    setNotice(null);
    try {
      const state = await settingsRequest<SoftwareState>(source, path, body);
      writeCachedSoftware(source, state);
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData(key, state);
      return state;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
      setFailed(label);
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return {
    busy,
    probing,
    probeResult,
    error,
    notice,
    saveError: failed === "save" ? error : null,
    clearProbe: () => setProbeResult(null),
    announce: (message: string, carry = false) => {
      carried.current = carry;
      setNotice(message);
    },
    clear: () => {
      setError(null);
      setFailed(null);
      setNotice(null);
    },
    moved: () => {
      setProbeResult(null);
      if (carried.current) {
        carried.current = false;
        return;
      }
      setError(null);
      setFailed(null);
      setNotice(null);
    },
    rescan: () => write("rescan", "/software/rescan", {}),
    save: (body: SaveSoftware) => write("save", "/software/save", body),
    remove: (id: string) => write(`delete:${id}`, "/software/delete", { id }),
    setDefault: (category: string, id: string | null) =>
      write(`default:${category}`, "/software/default", { category, id }),
    probe: async (path: string, versionArgs: string[]) => {
      setProbing(true);
      setProbeResult(null);
      setError(null);
      setFailed(null);
      try {
        const result = await settingsRequest<SoftwareProbe>(source, "/software/probe", {
          path,
          version_args: versionArgs,
        });
        setProbeResult(result);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Path verification failed.");
        setFailed("probe");
      } finally {
        setProbing(false);
      }
    },
  };
}
type SoftwareActions = ReturnType<typeof useSoftwareActions>;

function LoadProblem({
  machine,
  query,
}: {
  machine: string;
  query: UseQueryResult<SoftwareState>;
}) {
  return (
    <div role="alert" className="rounded-xl border p-6">
      <p>Couldn’t detect installed software on {machine}.</p>
      <p className="text-muted-foreground mt-1 text-sm">
        {query.error instanceof Error ? query.error.message : "The request failed."}
      </p>
      <Button variant="outline" className="mt-4" onClick={() => void query.refetch()}>
        Try again
      </Button>
    </div>
  );
}

function Messages({ actions, quiet = false }: { actions: SoftwareActions; quiet?: boolean }) {
  const error = quiet || actions.saveError ? null : actions.error;
  return (
    <>
      {actions.notice && (
        <p
          role="status"
          data-slot="software-notice"
          className="bg-muted mb-4 rounded-lg border p-3 text-sm"
        >
          {actions.notice}
        </p>
      )}
      {error && (
        <p
          role="alert"
          data-slot="software-error"
          className="text-destructive mb-4 rounded-lg border p-3 text-sm"
        >
          {error}
        </p>
      )}
    </>
  );
}

function InstallRow({
  install,
  multipleSources,
  actions,
}: {
  install: SoftwareInstall;
  multipleSources: boolean;
  actions: SoftwareActions;
}) {
  const [copied, setCopied] = useState(false);
  const isManual = install.origin === "manual";
  const sourceLabel = sourceDisplayLabel(install.source);
  const showSourceBadge =
    !isManual && sourceLabel.toLowerCase() !== install.label.trim().toLowerCase();
  const envKeys = Object.keys(install.env ?? {});
  const args = install.args ?? [];
  const settingDefault = actions.busy === `default:${install.category}`;

  return (
    <li
      data-slot="software-install-row"
      data-install={install.id}
      data-origin={install.origin}
      className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
    >
      <div className="min-w-0 flex-1 basis-72">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-medium">{install.label}</span>
          {install.is_default && (
            <Badge variant="secondary" data-slot="software-default-badge">
              Default
            </Badge>
          )}
          {isManual ? (
            <Badge variant="outline">Manual</Badge>
          ) : showSourceBadge ? (
            <Badge variant="secondary">{sourceLabel}</Badge>
          ) : null}
          {!install.available && <Badge variant="destructive">Missing</Badge>}
          {install.version && (
            <code data-slot="software-version" className="text-muted-foreground font-mono text-xs">
              {install.version}
            </code>
          )}
        </div>

        <p className="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-xs break-all">
          <span>{install.path}</span>
          {install.resolved_path && (
            <span className="opacity-75" title={`Symlink target: ${install.resolved_path}`}>
              → {install.resolved_path}
            </span>
          )}
        </p>

        {(args.length > 0 || envKeys.length > 0 || install.notes) && (
          <p className="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
            {args.length > 0 && <code className="font-mono">args: {args.join(" ")}</code>}
            {envKeys.length > 0 && <code className="font-mono">env: {envKeys.join(", ")}</code>}
            {install.notes && <span>{install.notes}</span>}
          </p>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1 max-sm:-ml-2.5 max-sm:w-[calc(100%+0.625rem)]">
        {multipleSources && !install.is_default && install.available && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-slot="software-set-default"
            disabled={actions.busy !== null}
            disabledReason="Wait for the current action to finish."
            onClick={() =>
              void actions
                .setDefault(install.category, install.id)
                .then(
                  (fresh) =>
                    fresh &&
                    actions.announce(
                      `Set “${install.label}” as the default for ${install.category}.`,
                    ),
                )
            }
          >
            {settingDefault && (
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            )}
            Set default
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Copy path ${install.path}`}
          onClick={() =>
            void copyText(install.path).then((ok) => {
              if (!ok) return;
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? (
            <Check className="size-3.5" aria-hidden="true" />
          ) : (
            <Copy className="size-3.5" aria-hidden="true" />
          )}
          {copied ? "Copied" : "Copy"}
        </Button>
        {isManual && (
          <Button asChild variant="ghost" size="sm">
            <Link to={softwareHref(install.id)} aria-label={`Edit ${install.label}`}>
              Edit
            </Link>
          </Button>
        )}
      </div>
    </li>
  );
}

function CategoryCard({
  entry,
  actions,
}: {
  entry: CategoryWithInstalls;
  actions: SoftwareActions;
}) {
  const { category, installs, availableCount } = entry;
  const multipleSources = installs.length > 1;

  return (
    <Card
      data-slot="software-category"
      data-category={category.slug}
      className="gap-0 overflow-hidden p-0 shadow-none"
    >
      <div className="bg-muted/30 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-4 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <SoftwareIcon slug={category.slug} group={category.group} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <h5 className="text-sm font-medium">{category.name}</h5>
              <code className="text-muted-foreground font-mono text-xs">{category.slug}</code>
              {availableCount > 0 ? (
                <Badge
                  variant="success"
                  data-slot="software-category-status"
                  data-status="installed"
                >
                  {availableCount === 1 ? "Installed" : `Installed · ${availableCount} sources`}
                </Badge>
              ) : (
                <Badge variant="muted" data-slot="software-category-status" data-status="missing">
                  Not detected
                </Badge>
              )}
            </div>
            {category.description && (
              <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                {category.description}
              </p>
            )}
          </div>
        </div>
        <Button
          asChild
          variant="ghost"
          size="sm"
          data-slot="software-category-add"
          aria-label={`Add manual source for ${category.name}`}
        >
          <Link to={newSoftwareHref(category.slug)}>
            <Plus className="size-3.5" aria-hidden="true" />
            Add source
          </Link>
        </Button>
      </div>

      {installs.length > 0 ? (
        <ul aria-label={`${category.name} installations`} className="divide-y">
          {installs.map((inst) => (
            <InstallRow
              key={inst.id}
              install={inst}
              multipleSources={multipleSources}
              actions={actions}
            />
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground px-4 py-3 text-xs">
          Not found in PATH or common locations
          {category.binaries?.length ? (
            <>
              {" "}
              (searched for{" "}
              {category.binaries.map((bin, idx) => (
                <span key={bin}>
                  {idx > 0 ? ", " : ""}
                  <code className="font-mono">{bin}</code>
                </span>
              ))}
              )
            </>
          ) : null}
          . Install it or add a path manually.
        </p>
      )}
    </Card>
  );
}

function SoftwareList({
  machine,
  query,
  actions,
}: {
  machine: string;
  query: UseQueryResult<SoftwareState>;
  actions: SoftwareActions;
}) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<SoftwareFilter>("all");

  const categories = query.data?.categories ?? [];
  const installs = query.data?.installs ?? [];
  const installedCategories = categories.filter((cat) =>
    installs.some((inst) => inst.category === cat.slug && inst.available),
  ).length;
  const availableSources = installs.filter((inst) => inst.available).length;
  const rescanning = actions.busy === "rescan";

  const presentGroups = new Set(categories.map((cat) => cat.group || "custom"));
  const filterOptions = [
    { value: "all", label: `All categories (${categories.length})` },
    { value: "installed", label: `Installed (${installedCategories})` },
    { value: "missing", label: `Not detected (${categories.length - installedCategories})` },
    ...SOFTWARE_GROUPS.filter((g) => presentGroups.has(g.id)).map((g) => ({
      value: g.id,
      label: g.label,
    })),
  ];

  const grouped = groupCategories(categories, installs, search, filter);
  const shownCategories = grouped.reduce((sum, g) => sum + g.items.length, 0);
  const isFiltered = !!search.trim() || filter !== "all";
  const scannedAt = query.data?.scanned_at ?? 0;
  const scannedLabel = formatScannedAt(scannedAt);

  return (
    <SettingsSection
      data-slot="settings-software"
      title="Installed software"
      description={description}
      actions={
        <Button asChild data-slot="software-new">
          <Link to={newSoftwareHref()}>
            <Plus className="size-4" aria-hidden="true" />
            Add manually
          </Link>
        </Button>
      }
    >
      <Messages actions={actions} />
      {query.isPending ? (
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> Scanning
          installed software on {machine}…
        </p>
      ) : query.isError && !query.data ? (
        <LoadProblem machine={machine} query={query} />
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <div className="focus-within:ring-ring flex min-w-48 flex-1 items-center gap-2 rounded-lg border px-3 focus-within:ring-2 sm:max-w-72">
              <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
              <input
                aria-label="Search installed software"
                placeholder="Search tools, slugs, paths, versions…"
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
            <div className="w-full sm:w-52">
              <Select
                aria-label="Filter software"
                options={filterOptions}
                value={filter}
                onValueChange={(next) => setFilter(next as SoftwareFilter)}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-slot="software-rescan"
              disabled={actions.busy !== null}
              disabledReason={
                rescanning ? "Scanning machine…" : "Wait for the current action to finish."
              }
              onClick={() =>
                void actions
                  .rescan()
                  .then(
                    (fresh) =>
                      fresh && actions.announce(`Rescanned installed software on ${machine}.`),
                  )
              }
            >
              <RefreshCw
                className={`size-3.5 ${rescanning ? "motion-safe:animate-spin" : ""}`}
                aria-hidden="true"
              />
              {rescanning ? "Scanning…" : "Rescan"}
            </Button>
            <p
              role="status"
              data-slot="software-count"
              title={
                scannedAt > 0
                  ? `Last scanned ${new Date(scannedAt * 1000).toLocaleString()}`
                  : undefined
              }
              className="text-muted-foreground text-xs sm:ml-auto"
            >
              {isFiltered
                ? `${shownCategories} of ${categories.length} categories`
                : `${installedCategories} of ${categories.length} installed · ${availableSources} ${availableSources === 1 ? "source" : "sources"}`}
              {scannedLabel ? ` · Scanned ${scannedLabel}` : ""}
            </p>
          </div>

          {grouped.length > 0 ? (
            <div className="space-y-7">
              {grouped.map((section) => (
                <section
                  key={section.group}
                  data-slot="software-group"
                  data-group={section.group}
                  className="space-y-3"
                >
                  <h4 className="text-muted-foreground text-xs font-medium">{section.label}</h4>
                  <div className="space-y-3">
                    {section.items.map((item) => (
                      <CategoryCard key={item.category.slug} entry={item} actions={actions} />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed py-12 text-center">
              <h4 className="font-medium">No software matches</h4>
              <Button
                variant="outline"
                className="mt-4"
                onClick={() => {
                  setSearch("");
                  setFilter("all");
                }}
              >
                Reset filters
              </Button>
            </div>
          )}
        </>
      )}
    </SettingsSection>
  );
}

function SoftwareDetail({
  machine,
  query,
  entryId,
  creating,
  initialCategory,
  actions,
}: {
  machine: string;
  query: UseQueryResult<SoftwareState>;
  entryId: string | null;
  creating: boolean;
  initialCategory?: string;
  actions: SoftwareActions;
}) {
  const navigate = useNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const categories = query.data?.categories ?? [];
  const installs = query.data?.installs ?? [];
  const entry =
    !creating && entryId !== null
      ? installs.find((item) => item.id === entryId && item.origin === "manual")
      : undefined;

  const back = (
    <Link
      to={softwareHref()}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring mb-4 inline-flex items-center gap-2 rounded-sm text-sm outline-none focus-visible:ring-2"
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
      All installed software
    </Link>
  );

  if (query.isPending) {
    return (
      <>
        {back}
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> Loading
          installed software…
        </p>
      </>
    );
  }
  if (!query.data) {
    return (
      <>
        {back}
        <LoadProblem machine={machine} query={query} />
      </>
    );
  }
  if (!creating && entryId !== null && !entry) {
    return (
      <>
        {back}
        <div
          role="alert"
          data-slot="software-missing"
          className="rounded-xl border border-dashed p-8 text-center"
        >
          <h3 className="font-medium">No manual installation named “{entryId}”</h3>
          <p className="text-muted-foreground mt-2 text-sm">
            It is not configured on {machine}. Auto-detected installations are read-only; add a
            manual source to override a path or arguments.
          </p>
        </div>
      </>
    );
  }

  return (
    <>
      {back}
      <SettingsSection
        data-slot="settings-software-detail"
        title={entry ? entry.label : "Add software manually"}
        description={
          entry
            ? `Manual installation for category ${entry.category}.`
            : "Register an executable path, alternate version, or wrapper script under any built-in or custom category slug."
        }
        actions={
          entry && (
            <Button
              type="button"
              variant="ghost"
              data-slot="software-delete"
              aria-label={`Delete ${entry.label}`}
              disabled={actions.busy !== null}
              disabledReason="Wait for the current action to finish."
              onClick={() => {
                actions.clear();
                setConfirmDelete(true);
              }}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              Delete…
            </Button>
          )
        }
      >
        <Messages actions={actions} quiet={confirmDelete} />
        <SoftwareEditor
          key={entry ? `edit:${entry.id}` : `new:${initialCategory ?? ""}`}
          categories={categories}
          entry={entry}
          initialCategory={initialCategory}
          busy={actions.busy === "save"}
          probing={actions.probing}
          probe={actions.probeResult}
          error={confirmDelete ? null : actions.saveError}
          onSave={async (body) => {
            const saved = await actions.save(body);
            if (!saved) return false;
            actions.announce(
              entry
                ? `Saved “${body.label || entry.id}”.`
                : `Added “${body.label || body.path}” under ${body.category}.`,
              true,
            );
            navigate(softwareHref(), { replace: true });
            return true;
          }}
          onProbe={actions.probe}
          onClearProbe={actions.clearProbe}
        />
      </SettingsSection>

      {confirmDelete && entry && (
        <ConfirmDialog
          title={`Delete ${entry.label}`}
          confirmLabel="Delete installation"
          busy={actions.busy !== null}
          error={actions.error}
          onClose={() => {
            actions.clear();
            setConfirmDelete(false);
          }}
          onConfirm={async () => {
            if (!(await actions.remove(entry.id))) return;
            actions.announce(`Deleted “${entry.label}”.`, true);
            navigate(softwareHref(), { replace: true });
          }}
        >
          <p>
            Remove the manual installation <code className="font-mono">{entry.path}</code> from{" "}
            {machine}? The executable on disk is untouched.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}

function SoftwareSection({ source }: { source?: string }) {
  const [params] = useSearchParams();
  const entryId = params.get("entry");
  const creating = entryId === null && params.get("new") === "1";
  const initialCategory = params.get("category") ?? undefined;
  const machine = source ? sourceName(source) : "this machine";

  const query = useQuery({
    queryKey: softwareKey(source),
    queryFn: loadSoftware(source),
    initialData: () => readCachedSoftware(source),
    initialDataUpdatedAt: 0,
    staleTime: SOFTWARE_STALE_TIME_MS,
    retry: false,
  });
  const actions = useSoftwareActions(source);
  const place = `${entryId ?? ""}|${creating}|${initialCategory ?? ""}`;
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    actions.moved();
  }, [place]);

  if (entryId !== null || creating) {
    return (
      <SoftwareDetail
        machine={machine}
        query={query}
        entryId={entryId}
        creating={creating}
        initialCategory={initialCategory}
        actions={actions}
      />
    );
  }
  return <SoftwareList machine={machine} query={query} actions={actions} />;
}

export function SoftwareSettings() {
  const [source] = useSettingsSource();
  return <SoftwareSection key={source ?? ""} source={source} />;
}
