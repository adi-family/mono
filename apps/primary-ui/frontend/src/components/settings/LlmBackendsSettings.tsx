import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Brain,
  Copy,
  Layers,
  LoaderCircle,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { Badge, Button, Card, Select, SettingsSection, Switch } from "@design-system/ui";

import { appHref } from "../../lib/app-api";
import { sourceName } from "../../lib/app-chat-sources";
import {
  displayName,
  filterBackends,
  formatTokens,
  isGroupBackend,
  llmBackendHref,
  llmBackendsKey,
  llmFormSpecKey,
  loadLlmBackends,
  loadLlmFormSpec,
  newLlmBackendHref,
  shortCredential,
  sortBackends,
  sweepOptions,
  type AgentFormSpec,
  type BackendStatusFilter,
  type LlmBackend,
  type LlmBackendsState,
  type LlmSettings,
  type SaveLlmBackend,
  type TestResult,
} from "../../lib/llm-backends";
import { secretsKey, type SecretsState } from "../../lib/secrets";
import { settingsRequest } from "../../lib/settings-api";
import { useSettingsSource } from "../../lib/settings-source";
import { ConfirmDialog } from "./ConfirmDialog";
import { LlmBackendEditor, LlmGroupEditor } from "./LlmBackendEditor";

const description =
  "Model logins and API keys shared across your agents. Quota holds are tracked per login.";

/**
 * Every backend mutation answers with the machine's fresh registry, replacing the cached query
 * immediately. Connection testing runs independently and never writes to disk.
 */
function useLlmBackendActions(source?: string) {
  const cache = useQueryClient();
  const key = llmBackendsKey(source);
  const pending = useRef(false);
  const carried = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function write(
    label: string,
    path: string,
    body: unknown,
  ): Promise<LlmBackendsState | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(label);
    setError(null);
    setFailed(null);
    setNotice(null);
    try {
      const state = await settingsRequest<LlmBackendsState>(source, path, body);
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
    testing,
    testResult,
    error,
    notice,
    saveError: failed?.startsWith("save:") ? error : null,
    clearTest: () => setTestResult(null),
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
      setTestResult(null);
      if (carried.current) {
        carried.current = false;
        return;
      }
      setError(null);
      setFailed(null);
      setNotice(null);
    },
    save: async (body: SaveLlmBackend, inlineSecret?: { name: string; value: string }) => {
      if (pending.current) return null;
      pending.current = true;
      setBusy(`save:${body.id}`);
      setError(null);
      setFailed(null);
      setNotice(null);
      try {
        if (inlineSecret) {
          const freshSecrets = await settingsRequest<SecretsState>(source, "/secrets/set", {
            name: inlineSecret.name,
            project: null,
            value: inlineSecret.value,
            description: `API key for ${body.label || body.id}`,
          });
          await cache.cancelQueries({ queryKey: secretsKey(source) });
          cache.setQueryData(secretsKey(source), freshSecrets);
        }
        const state = await settingsRequest<LlmBackendsState>(source, "/llm/backends/save", body);
        await cache.cancelQueries({ queryKey: key });
        cache.setQueryData(key, state);
        return state;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
        setFailed(`save:${body.id}`);
        return null;
      } finally {
        pending.current = false;
        setBusy(null);
      }
    },
    remove: (id: string) => write(`delete:${id}`, "/llm/backends/delete", { id }),
    releaseHold: (id: string) => write(`release:${id}`, "/llm/holds/release", { id }),
    saveSettings: (settings: LlmSettings) => write("settings", "/llm/settings", settings),
    test: async (draft: SaveLlmBackend) => {
      setTesting(true);
      setTestResult(null);
      setError(null);
      setFailed(null);
      try {
        const result = await settingsRequest<TestResult>(source, "/llm/backends/test", { draft });
        setTestResult(result);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The test request failed.");
        setFailed("test");
      } finally {
        setTesting(false);
      }
    },
  };
}
type LlmBackendActions = ReturnType<typeof useLlmBackendActions>;

function StatusBadge({ backend }: { backend: LlmBackend }) {
  if (isGroupBackend(backend)) {
    const count = backend.members?.length ?? 0;
    return (
      <Badge data-slot="llm-backend-status" data-status="group" variant="secondary">
        {count} {count === 1 ? "member" : "members"}
      </Badge>
    );
  }
  if (backend.hold) {
    const title =
      backend.hold.reason ||
      (backend.hold.set_by ? `Recorded by ${backend.hold.set_by}` : undefined);
    return (
      <Badge
        data-slot="llm-backend-status"
        data-status="limited"
        variant="destructive"
        title={title}
      >
        {backend.hold.describe || "Limited"}
        {backend.hold.attempts ? ` · probed ${backend.hold.attempts}×` : ""}
      </Badge>
    );
  }
  return (
    <Badge data-slot="llm-backend-status" data-status="available" variant="success">
      Available
    </Badge>
  );
}

function LoadProblem({
  machine,
  query,
}: {
  machine: string;
  query: UseQueryResult<LlmBackendsState>;
}) {
  return (
    <div role="alert" className="rounded-xl border p-6">
      <p>Couldn’t load the LLM backends on {machine}.</p>
      <p className="text-muted-foreground mt-1 text-sm">
        {query.error instanceof Error ? query.error.message : "The request failed."}
      </p>
      <Button variant="outline" className="mt-4" onClick={() => void query.refetch()}>
        Try again
      </Button>
    </div>
  );
}

function Messages({ actions, quiet = false }: { actions: LlmBackendActions; quiet?: boolean }) {
  const error = quiet || actions.saveError ? null : actions.error;
  return (
    <>
      {actions.notice && (
        <p
          role="status"
          data-slot="llm-backend-notice"
          className="bg-muted mb-4 rounded-lg border p-3 text-sm"
        >
          {actions.notice}
        </p>
      )}
      {error && (
        <p
          role="alert"
          data-slot="llm-backend-error"
          className="text-destructive mb-4 rounded-lg border p-3 text-sm"
        >
          {error}
        </p>
      )}
    </>
  );
}

function WarningsCard({ state }: { state: LlmBackendsState }) {
  const dangling = state.dangling ?? [];
  const contextWarnings = state.context_warnings ?? [];
  if (dangling.length === 0 && contextWarnings.length === 0) return null;

  return (
    <div
      role="status"
      data-slot="llm-backend-warnings"
      className="bg-muted/40 mb-5 space-y-2.5 rounded-lg border p-4 text-sm"
    >
      <div className="flex items-center gap-2 font-medium">
        <AlertTriangle className="size-4 shrink-0 text-[var(--warning)]" aria-hidden="true" />
        <span>Worth knowing</span>
        <span className="text-muted-foreground text-xs font-normal">
          Neither of these stops anything running
        </span>
      </div>
      {dangling.length > 0 && (
        <ul className="text-muted-foreground space-y-1 text-xs leading-relaxed">
          {dangling.map((item, index) => (
            <li key={`dangling-${index}`}>
              <span className="text-foreground font-medium">{item.agent}</span> lists{" "}
              <code className="font-mono">{item.backend}</code>, which is not registered — that row
              is skipped.
            </li>
          ))}
        </ul>
      )}
      {contextWarnings.length > 0 && (
        <ul className="text-muted-foreground space-y-1 text-xs leading-relaxed">
          {contextWarnings.map((item, index) => (
            <li key={`ctx-${index}`}>
              <span className="text-foreground font-medium">{item.agent}</span> {item.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function UsedByMeta({ usedBy }: { usedBy: string[] }) {
  if (usedBy.length === 0) return <span>Unused</span>;
  return (
    <span title={usedBy.join(", ")}>
      Used by{" "}
      <span className="text-foreground">
        {usedBy.length <= 2
          ? usedBy.join(", ")
          : `${usedBy.slice(0, 2).join(", ")} +${usedBy.length - 2}`}
      </span>
    </span>
  );
}

function LlmBackendRow({ backend, actions }: { backend: LlmBackend; actions: LlmBackendActions }) {
  const label = displayName(backend);
  const hasSeparateLabel = !!backend.label?.trim();
  const contextText = formatTokens(backend.context_tokens ?? 0);
  const usedBy = backend.used_by ?? [];
  const releasing = actions.busy === `release:${backend.id}`;

  return (
    <li
      data-slot="llm-backend-row"
      data-backend={backend.id}
      className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4"
    >
      <div className="min-w-0 flex-1 basis-72">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <Link
            to={llmBackendHref(backend.id)}
            className="focus-visible:ring-ring rounded-sm text-sm font-medium break-all underline-offset-4 outline-none hover:underline focus-visible:ring-2"
          >
            {label}
          </Link>
          {hasSeparateLabel && (
            <Link
              to={llmBackendHref(backend.id)}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded-sm font-mono text-xs underline-offset-4 outline-none hover:underline focus-visible:ring-2"
            >
              {backend.id}
            </Link>
          )}
          <StatusBadge backend={backend} />
        </div>

        <p className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {backend.runtime && <code className="font-mono">{backend.runtime}</code>}
          {backend.model && <code className="text-foreground font-mono">{backend.model}</code>}
          {contextText && <span className="tabular-nums">{contextText} context</span>}
          {backend.credential && (
            <code className="font-mono" title={backend.credential}>
              {shortCredential(backend.credential)}
            </code>
          )}
          <UsedByMeta usedBy={usedBy} />
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1 max-sm:-ml-2.5 max-sm:w-[calc(100%+0.625rem)]">
        {backend.hold && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-slot="llm-backend-release"
            disabled={actions.busy !== null}
            disabledReason="Wait for the current action to finish."
            onClick={() =>
              void actions
                .releaseHold(backend.id)
                .then((fresh) => fresh && actions.announce(`Released the hold on “${backend.id}”.`))
            }
          >
            {releasing ? (
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              <RotateCcw className="size-3.5" aria-hidden="true" />
            )}
            Release hold
          </Button>
        )}
        <Button asChild variant="ghost" size="sm">
          <Link to={llmBackendHref(backend.id)} aria-label={`Edit ${backend.id}`}>
            Edit
          </Link>
        </Button>
      </div>
    </li>
  );
}

function FallbackGroupRow({ group }: { group: LlmBackend }) {
  const label = displayName(group);
  const hasSeparateLabel = !!group.label?.trim();
  const members = group.members ?? [];
  const usedBy = group.used_by ?? [];

  return (
    <li
      data-slot="llm-group-row"
      data-group={group.id}
      className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4"
    >
      <div className="min-w-0 flex-1 basis-72">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <Link
            to={llmBackendHref(group.id)}
            className="focus-visible:ring-ring rounded-sm text-sm font-medium break-all underline-offset-4 outline-none hover:underline focus-visible:ring-2"
          >
            {label}
          </Link>
          {hasSeparateLabel && (
            <Link
              to={llmBackendHref(group.id)}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded-sm font-mono text-xs underline-offset-4 outline-none hover:underline focus-visible:ring-2"
            >
              {group.id}
            </Link>
          )}
          <StatusBadge backend={group} />
        </div>

        <p className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="font-mono">
            {members.length
              ? members.map((memberId, index) => (
                  <span key={`${memberId}-${index}`}>
                    {index > 0 ? " → " : ""}
                    <Link
                      to={llmBackendHref(memberId)}
                      className="hover:text-foreground focus-visible:ring-ring rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-2"
                    >
                      {memberId}
                    </Link>
                  </span>
                ))
              : "No members"}
          </span>
          <UsedByMeta usedBy={usedBy} />
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button asChild variant="ghost" size="sm">
          <Link to={llmBackendHref(group.id)} aria-label={`Edit ${group.id}`}>
            Edit
          </Link>
        </Button>
      </div>
    </li>
  );
}

function FallbackGroupsSection({
  groups,
  hasSingleBackends,
}: {
  groups: LlmBackend[];
  hasSingleBackends: boolean;
}) {
  return (
    <section data-slot="llm-groups-section" className="mt-8 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h4 className="text-sm font-semibold">Fallback groups</h4>
          <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
            Ordered lists of backends tried best-first, reusable across agents.
          </p>
        </div>
        <Button asChild variant="outline" size="sm" data-slot="llm-group-new">
          <Link to={newLlmBackendHref({ kind: "group" })}>
            <Plus className="size-3.5" aria-hidden="true" />
            New group
          </Link>
        </Button>
      </div>

      {groups.length > 0 ? (
        <Card className="gap-0 p-0 shadow-none">
          <ul aria-label="Fallback groups" className="divide-y">
            {groups.map((group) => (
              <FallbackGroupRow key={group.id} group={group} />
            ))}
          </ul>
        </Card>
      ) : (
        <div
          data-slot="llm-groups-empty"
          className="text-muted-foreground flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-4 text-xs"
        >
          <span className="flex items-center gap-2">
            <Layers className="size-4 shrink-0" aria-hidden="true" />
            {hasSingleBackends
              ? "No fallback groups yet — combine backends into an ordered chain so multiple agents share one failover list."
              : "Add an LLM backend above first, then combine them into a fallback group."}
          </span>
        </div>
      )}
    </section>
  );
}

function GlobalSwitchingCard({
  settings,
  actions,
}: {
  settings: LlmSettings;
  actions: LlmBackendActions;
}) {
  const saving = actions.busy === "settings";
  return (
    <section data-slot="llm-global-settings" className="mt-8 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-sm font-semibold">Switching & recovery</h4>
        <span className="text-muted-foreground text-xs">
          Applies to every run — chats, triggers, workers
        </span>
      </div>
      <Card className="gap-0 divide-y p-0 shadow-none">
        <div className="flex flex-wrap items-center justify-between gap-4 p-4">
          <div className="min-w-0 flex-1">
            <p id="llm-ask-on-switch-label" className="text-sm font-medium">
              Ask before every switch
            </p>
            <p
              id="llm-ask-on-switch-hint"
              className="text-muted-foreground mt-0.5 text-xs leading-relaxed"
            >
              Off by default so quota limits move down an agent’s list without interrupting the
              conversation. Broken logins and unrecognised errors always stop and ask.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {saving && (
              <LoaderCircle
                className="text-muted-foreground size-3.5 motion-safe:animate-spin"
                aria-hidden="true"
              />
            )}
            <Switch
              name="ask_on_switch"
              aria-labelledby="llm-ask-on-switch-label"
              aria-describedby="llm-ask-on-switch-hint"
              checked={settings.ask_on_switch}
              disabled={actions.busy !== null}
              onCheckedChange={(next) =>
                void actions.saveSettings({
                  ask_on_switch: next,
                  probe_every: settings.probe_every,
                })
              }
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 p-4">
          <div className="min-w-0 flex-1">
            <label htmlFor="llm-probe-every" className="text-sm font-medium">
              Check held backends
            </label>
            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
              How often the background sweep checks whether a held backend is back. Each check sends
              a small request against that subscription.
            </p>
          </div>
          <div className="w-full shrink-0 sm:w-64">
            <Select
              id="llm-probe-every"
              name="probe_every"
              aria-label="Check held backends"
              disabled={actions.busy !== null}
              options={sweepOptions(settings.probe_every)}
              value={String(settings.probe_every)}
              onValueChange={(next) => {
                const parsed = Number.parseInt(next, 10);
                if (!Number.isFinite(parsed)) return;
                void actions.saveSettings({
                  ask_on_switch: settings.ask_on_switch,
                  probe_every: parsed,
                });
              }}
            />
          </div>
        </div>
      </Card>
    </section>
  );
}

function LlmBackendList({
  machine,
  query,
  actions,
}: {
  machine: string;
  query: UseQueryResult<LlmBackendsState>;
  actions: LlmBackendActions;
}) {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<BackendStatusFilter>("all");
  const all = query.data?.backends ?? [];
  const singleBackends = sortBackends(all.filter((item) => !isGroupBackend(item)));
  const groups = sortBackends(all.filter((item) => isGroupBackend(item)));
  const heldCount = singleBackends.filter((item) => !!item.hold).length;
  const activeFilter: BackendStatusFilter = heldCount > 0 ? statusFilter : "all";
  const shown = filterBackends(singleBackends, search, activeFilter);
  const isFiltered = !!search.trim() || activeFilter !== "all";

  return (
    <SettingsSection
      data-slot="settings-llm-backends"
      title="LLM backends"
      description={
        <>
          {description}{" "}
          <a
            href={appHref("/extended/llm")}
            data-slot="llm-traffic-link"
            className="text-foreground inline-flex items-center gap-0.5 underline underline-offset-4"
          >
            LLM traffic
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </a>
        </>
      }
      actions={
        <Button asChild data-slot="llm-backend-new">
          <Link to={newLlmBackendHref()}>
            <Plus className="size-4" aria-hidden="true" />
            New backend
          </Link>
        </Button>
      }
    >
      <Messages actions={actions} />
      {query.isPending ? (
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> Loading
          LLM backends…
        </p>
      ) : query.isError && !query.data ? (
        <LoadProblem machine={machine} query={query} />
      ) : (
        <>
          <WarningsCard state={query.data} />
          {singleBackends.length === 0 ? (
            <div
              data-slot="llm-backends-empty"
              className="rounded-xl border border-dashed px-6 py-14 text-center"
            >
              <Brain className="text-muted-foreground mx-auto mb-4 size-6" aria-hidden="true" />
              <h4 className="font-medium">No LLM backends on {machine} yet</h4>
              <p className="text-muted-foreground mx-auto mt-2 max-w-sm text-sm leading-relaxed">
                Set up a CLI subscription (Claude Code, Antigravity, Codex) or an API provider
                (Anthropic, OpenAI, Gemini, Kimi, GLM, Ollama) once, then reuse it across agents.
              </p>
              <Button asChild className="mt-5">
                <Link to={newLlmBackendHref()}>
                  <Plus className="size-4" aria-hidden="true" />
                  New backend
                </Link>
              </Button>
            </div>
          ) : (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-3">
                <div className="focus-within:ring-ring flex min-w-48 flex-1 items-center gap-2 rounded-lg border px-3 focus-within:ring-2 sm:max-w-72">
                  <Search className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                  <input
                    aria-label="Search LLM backends"
                    placeholder="Search backends, models, agents…"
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
                {heldCount > 0 && (
                  <div className="w-full sm:w-44">
                    <Select
                      aria-label="Filter backends"
                      options={[
                        { value: "all", label: `All (${singleBackends.length})` },
                        { value: "limited", label: `Limited (${heldCount})` },
                      ]}
                      value={activeFilter}
                      onValueChange={(next) => setStatusFilter(next as BackendStatusFilter)}
                    />
                  </div>
                )}
                <p
                  role="status"
                  data-slot="llm-backends-count"
                  className="text-muted-foreground text-xs sm:ml-auto"
                >
                  {isFiltered
                    ? `${shown.length} of ${singleBackends.length}`
                    : singleBackends.length}{" "}
                  {singleBackends.length === 1 ? "backend" : "backends"}
                  {heldCount > 0 ? ` · ${heldCount} limited` : ""}
                </p>
              </div>
              {query.isError && (
                <p role="alert" className="text-muted-foreground mb-3 text-xs">
                  Couldn’t refresh just now; showing the last list that loaded.
                </p>
              )}
              {shown.length > 0 ? (
                <Card className="gap-0 p-0 shadow-none">
                  <ul aria-label="LLM backends" className="divide-y">
                    {shown.map((item) => (
                      <LlmBackendRow key={item.id} backend={item} actions={actions} />
                    ))}
                  </ul>
                </Card>
              ) : (
                <div className="rounded-xl border border-dashed py-12 text-center">
                  <h4 className="font-medium">No backends match</h4>
                  <Button
                    variant="outline"
                    className="mt-4"
                    onClick={() => {
                      setSearch("");
                      setStatusFilter("all");
                    }}
                  >
                    Reset filters
                  </Button>
                </div>
              )}
            </>
          )}
          <FallbackGroupsSection groups={groups} hasSingleBackends={singleBackends.length > 0} />
          <GlobalSwitchingCard settings={query.data.settings} actions={actions} />
        </>
      )}
    </SettingsSection>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="mt-0.5 text-sm wrap-break-word">{children}</dd>
    </div>
  );
}

function LlmBackendDetail({
  source,
  machine,
  query,
  spec,
  id,
  creating,
  initialKind,
  cloneId,
  actions,
}: {
  source?: string;
  machine: string;
  query: UseQueryResult<LlmBackendsState>;
  spec?: AgentFormSpec | null;
  id: string | null;
  creating: boolean;
  initialKind: "single" | "group";
  cloneId: string | null;
  actions: LlmBackendActions;
}) {
  const navigate = useNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const backends = query.data?.backends ?? [];
  const backend = !creating && id !== null ? backends.find((item) => item.id === id) : undefined;
  const cloneFrom = creating && cloneId ? backends.find((item) => item.id === cloneId) : undefined;
  const isGroup = backend
    ? isGroupBackend(backend)
    : cloneFrom
      ? isGroupBackend(cloneFrom)
      : initialKind === "group";

  const back = (
    <Link
      to={llmBackendHref()}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring mb-4 inline-flex items-center gap-2 rounded-sm text-sm outline-none focus-visible:ring-2"
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
      All LLM backends
    </Link>
  );
  const waiting = {
    disabled: actions.busy !== null,
    disabledReason: "Wait for the current action to finish.",
  };

  if (query.isPending) {
    return (
      <>
        {back}
        <p role="status" className="text-muted-foreground flex items-center gap-2 py-12 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" /> Loading
          LLM backends…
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
  if (!creating && id !== null && !backend) {
    return (
      <>
        {back}
        <div
          role="alert"
          data-slot="llm-backend-missing"
          className="rounded-xl border border-dashed p-8 text-center"
        >
          <h3 className="font-medium">No LLM backend named “{id}”</h3>
          <p className="text-muted-foreground mt-2 text-sm">
            It is not defined on {machine}. It may have been deleted or renamed.
          </p>
        </div>
      </>
    );
  }

  const usedBy = backend?.used_by ?? [];
  const memberOf = backend?.member_of ?? [];

  async function handleSave(body: SaveLlmBackend, inlineSecret?: { name: string; value: string }) {
    const saved = await actions.save(body, inlineSecret);
    if (!saved) return false;
    const renamed = backend && backend.id !== body.id;
    const message = renamed
      ? `Renamed “${backend.id}” to “${body.id}” and updated references.`
      : backend
        ? `Saved “${body.id}”.`
        : `Created “${body.id}”.`;
    actions.announce(message, !backend || !!renamed);
    if (!backend || renamed) {
      navigate(llmBackendHref(body.id), { replace: true });
    }
    return true;
  }

  return (
    <>
      {back}
      <SettingsSection
        data-slot="settings-llm-backend"
        data-backend={backend?.id}
        title={
          backend ? (
            <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="break-all">{displayName(backend)}</span>
              {backend.label?.trim() && (
                <code className="text-muted-foreground font-mono text-sm font-normal">
                  {backend.id}
                </code>
              )}
              <StatusBadge backend={backend} />
            </span>
          ) : cloneFrom ? (
            `Duplicate ${cloneFrom.id}`
          ) : isGroup ? (
            "New fallback group"
          ) : (
            "New LLM backend"
          )
        }
        description={
          backend
            ? undefined
            : isGroup
              ? "Combine existing backends into an ordered failover list that agents can reuse."
              : "Choose a provider or CLI to get started quickly, then test the connection live."
        }
        actions={
          backend && (
            <>
              {backend.hold && (
                <Button
                  type="button"
                  variant="outline"
                  data-slot="llm-backend-release"
                  {...waiting}
                  onClick={() =>
                    void actions
                      .releaseHold(backend.id)
                      .then(
                        (fresh) =>
                          fresh && actions.announce(`Released the hold on “${backend.id}”.`),
                      )
                  }
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  Release hold
                </Button>
              )}
              <Button asChild variant="outline" data-slot="llm-backend-duplicate">
                <Link to={newLlmBackendHref({ clone: backend.id })}>
                  <Copy className="size-3.5" aria-hidden="true" />
                  Duplicate
                </Link>
              </Button>
              <Button
                type="button"
                variant="ghost"
                data-slot="llm-backend-delete"
                aria-label={`Delete ${backend.id}`}
                {...waiting}
                onClick={() => {
                  actions.clear();
                  setConfirmDelete(true);
                }}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                Delete…
              </Button>
            </>
          )
        }
      >
        <Messages actions={actions} quiet={confirmDelete} />

        {backend?.hold && (
          <div
            data-slot="llm-backend-hold-detail"
            className="bg-muted/40 mb-6 flex flex-wrap items-start justify-between gap-3 rounded-lg border p-4 text-sm"
          >
            <div className="min-w-0 space-y-1">
              <p className="font-medium">
                Held ({backend.hold.class}) — {backend.hold.describe}
              </p>
              {backend.hold.reason && (
                <p className="text-muted-foreground text-xs leading-relaxed">
                  {backend.hold.reason}
                </p>
              )}
              <p className="text-muted-foreground text-xs">
                {backend.hold.set_by
                  ? `Recorded by ${backend.hold.set_by}`
                  : "Recorded automatically"}
                {backend.hold.attempts ? ` · probed ${backend.hold.attempts}×` : ""}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              {...waiting}
              onClick={() =>
                void actions
                  .releaseHold(backend.id)
                  .then(
                    (fresh) => fresh && actions.announce(`Released the hold on “${backend.id}”.`),
                  )
              }
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              Release hold
            </Button>
          </div>
        )}

        {backend && (
          <dl
            data-slot="llm-backend-facts"
            className="mb-8 grid gap-x-6 gap-y-4 rounded-lg border p-4 sm:grid-cols-2 lg:grid-cols-3"
          >
            {!isGroup && (
              <>
                <Fact label="Login credential">
                  <code className="font-mono text-xs break-all">{backend.credential || "—"}</code>
                </Fact>
                <Fact label="History replay">
                  {backend.replayable
                    ? "Supported — conversations can fail over cleanly"
                    : "Not supported (PTY keeps no transcript)"}
                </Fact>
              </>
            )}
            <Fact label="Used by agents">
              {usedBy.length > 0 ? (
                <span className="flex flex-wrap gap-1 pt-0.5">
                  {usedBy.map((agent) => (
                    <Badge key={agent} variant="secondary">
                      {agent}
                    </Badge>
                  ))}
                </span>
              ) : (
                <span className="text-muted-foreground">None yet</span>
              )}
            </Fact>
            {memberOf.length > 0 && (
              <Fact label="Member of groups">
                <span className="flex flex-wrap gap-1 pt-0.5">
                  {memberOf.map((group) => (
                    <Link
                      key={group}
                      to={llmBackendHref(group)}
                      className="font-mono text-xs underline underline-offset-4"
                    >
                      {group}
                    </Link>
                  ))}
                </span>
              </Fact>
            )}
          </dl>
        )}

        {isGroup ? (
          <LlmGroupEditor
            key={
              backend
                ? `edit-group:${backend.id}`
                : cloneFrom
                  ? `clone-group:${cloneFrom.id}`
                  : "new-group"
            }
            backends={backends}
            group={backend}
            cloneFrom={cloneFrom}
            busy={actions.busy?.startsWith("save:") ?? false}
            error={confirmDelete ? null : actions.saveError}
            onSave={(body) => handleSave(body)}
          />
        ) : (
          <LlmBackendEditor
            key={backend ? `edit:${backend.id}` : cloneFrom ? `clone:${cloneFrom.id}` : "new"}
            source={source}
            backends={backends}
            spec={spec}
            backend={backend}
            cloneFrom={cloneFrom}
            busy={actions.busy?.startsWith("save:") ?? false}
            testing={actions.testing}
            error={confirmDelete ? null : actions.saveError}
            testResult={actions.testResult}
            onSave={handleSave}
            onTest={actions.test}
            onClearTest={actions.clearTest}
          />
        )}
      </SettingsSection>

      {confirmDelete && backend && (
        <ConfirmDialog
          title={`Delete ${backend.id}`}
          confirmLabel={isGroup ? "Delete group" : "Delete backend"}
          busy={actions.busy !== null}
          error={actions.error}
          onClose={() => {
            actions.clear();
            setConfirmDelete(false);
          }}
          onConfirm={async () => {
            if (!(await actions.remove(backend.id))) return;
            actions.announce(`Deleted “${backend.id}”.`, true);
            navigate(llmBackendHref(), { replace: true });
          }}
        >
          <p>
            Delete the {isGroup ? "fallback group" : "backend"}{" "}
            <code className="font-mono">{backend.id}</code> from {machine}? This cannot be undone.
          </p>
          {(usedBy.length > 0 || memberOf.length > 0) && (
            <p className="text-foreground mt-3">
              {usedBy.length > 0 && (
                <>
                  Still listed by <strong>{usedBy.join(", ")}</strong>.{" "}
                </>
              )}
              {memberOf.length > 0 && (
                <>
                  Still a member of <strong>{memberOf.join(", ")}</strong>.{" "}
                </>
              )}
              The server refuses deleting it while an agent or group still references it.
            </p>
          )}
        </ConfirmDialog>
      )}
    </>
  );
}

function LlmBackendsSection({ source }: { source?: string }) {
  const [params] = useSearchParams();
  const id = params.get("backend");
  const creating = id === null && params.get("new") === "1";
  const initialKind = params.get("kind") === "group" ? "group" : "single";
  const cloneId = params.get("clone");
  const machine = source ? sourceName(source) : "this machine";

  // Holds change in the background as runs hit limits or the prober clears them, so poll gently.
  const query = useQuery({
    queryKey: llmBackendsKey(source),
    queryFn: loadLlmBackends(source),
    refetchInterval: source ? 15_000 : 5_000,
    retry: false,
  });
  const formSpec = useQuery({
    queryKey: llmFormSpecKey(source),
    queryFn: loadLlmFormSpec(source),
    staleTime: 60_000,
    retry: false,
  });
  const actions = useLlmBackendActions(source);
  const place = `${id ?? ""}|${creating}|${cloneId ?? ""}|${initialKind}`;
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    actions.moved();
  }, [place]);

  if (id !== null || creating) {
    return (
      <LlmBackendDetail
        source={source}
        machine={machine}
        query={query}
        spec={formSpec.data}
        id={id}
        creating={creating}
        initialKind={initialKind}
        cloneId={cloneId}
        actions={actions}
      />
    );
  }
  return <LlmBackendList machine={machine} query={query} actions={actions} />;
}

export function LlmBackendsSettings() {
  const [source] = useSettingsSource();
  // Switching machines starts fresh so edits from one machine never leak to another.
  return <LlmBackendsSection key={source ?? ""} source={source} />;
}
