import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, AlertCircle, Bug, Info, LoaderCircle, RefreshCw, Trash2, X } from "lucide-react";

import { Badge, Button, Card, SettingsSection, Switch, cn } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import { useSettingsSource } from "../../lib/settings-source";
import {
  agentReportsModeOf,
  describeAgentReportsEnvOverride,
  describeEnvOverride,
  forgetUsageEvents,
  loadUsageEvents,
  toggleUsageEvents,
  updateAgentReports,
  usageEventsKey,
  type AgentReportsMode,
  type UsageEventsState,
} from "../../lib/usage-events";
import { LoadProblem } from "./shared";
import { CopyButton } from "./users/CopyButton";

const description =
  "Control anonymous usage events sent from this machine and manage its random install ID.";

export function UsageEventsSettings() {
  const [source] = useSettingsSource();
  const queryClient = useQueryClient();

  const [busy, setBusy] = useState<"toggle" | "forget" | "reports" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const usageQuery = useQuery({
    queryKey: usageEventsKey,
    queryFn: ({ signal }) => loadUsageEvents({ signal }),
  });

  async function apply(
    kind: "toggle" | "forget" | "reports",
    fn: () => Promise<UsageEventsState>,
    successMessage?: string,
  ) {
    if (busy !== null) return;
    setBusy(kind);
    setError(null);
    setNotice(null);
    try {
      const fresh = await fn();
      await queryClient.cancelQueries({ queryKey: usageEventsKey });
      queryClient.setQueryData(usageEventsKey, fresh);
      if (successMessage) setNotice(successMessage);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update usage events.");
    } finally {
      setBusy(null);
    }
  }

  const data = usageQuery.data;
  const overrideMessage = data ? describeEnvOverride(data) : null;
  const reportsOverrideMessage = data ? describeAgentReportsEnvOverride(data) : null;
  const reportsEnabled = data ? (data.agent_reports_enabled ?? data.enabled) : false;
  const reportsMode: AgentReportsMode = data ? agentReportsModeOf(data) : "inherit";
  const reportsConfirm = Boolean(data?.agent_reports_confirm);

  return (
    <SettingsSection
      data-slot="settings-usage-events"
      title="Usage events"
      description={description}
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Refresh usage events"
          disabled={usageQuery.isFetching || busy !== null}
          disabledReason={
            busy !== null ? "Wait for the current update to finish." : "Already refreshing."
          }
          onClick={() => void usageQuery.refetch()}
        >
          <RefreshCw
            className={cn("size-3.5", usageQuery.isFetching && "animate-spin")}
            aria-hidden="true"
          />
          Refresh
        </Button>
      }
    >
      <div className="space-y-5">
        {source && (
          <div className="bg-muted/40 text-muted-foreground rounded-xl border px-4 py-3 text-xs">
            Usage event preferences always apply to <strong>this machine</strong>, not{" "}
            <span>{sourceName(source)}</span>.
          </div>
        )}

        {error && (
          <div
            role="alert"
            data-slot="usage-events-error"
            className="border-destructive/40 bg-destructive/5 text-destructive flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm"
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setError(null)}
              aria-label="Dismiss error"
              className="shrink-0 opacity-70 hover:opacity-100"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {notice && (
          <div
            role="status"
            data-slot="usage-events-notice"
            className="bg-muted/60 flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm"
          >
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Dismiss notice"
              className="shrink-0 opacity-70 hover:opacity-100"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {usageQuery.isPending ? (
          <div className="text-muted-foreground flex items-center gap-2 py-8 text-sm">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            Loading usage event settings…
          </div>
        ) : usageQuery.isError || !data ? (
          <LoadProblem subject="usage event settings" machine="this machine" query={usageQuery} />
        ) : (
          <>
            <Card data-slot="usage-events-toggle-card" className="space-y-4 p-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Activity className="text-muted-foreground size-4" aria-hidden="true" />
                    <span className="text-sm font-semibold">Send usage events</span>
                    <Badge
                      data-slot="usage-events-status"
                      variant={data.enabled ? "success" : "muted"}
                    >
                      {data.enabled ? "On" : "Off"}
                    </Badge>
                    {data.env_override && (
                      <Badge
                        data-slot="usage-events-env-badge"
                        variant="warning"
                        className="font-mono text-[11px]"
                      >
                        {data.env_override}
                      </Badge>
                    )}
                  </div>
                  <p className="text-muted-foreground text-xs leading-relaxed">
                    On by default. Sends a short fixed list of events (first start, setup wizard
                    save, agent runs in the first week, daily heartbeat) carrying a random install
                    ID, ADI version, OS, and architecture. Never sends prompts, answers, files,
                    paths, project or agent names, or secrets.
                  </p>
                </div>
                <Switch
                  aria-label="Send usage events"
                  data-slot="usage-events-switch"
                  checked={data.persisted}
                  disabled={Boolean(data.env_override) || busy !== null}
                  onCheckedChange={(checked) =>
                    void apply(
                      "toggle",
                      () => toggleUsageEvents(checked),
                      checked ? "Usage events enabled." : "Usage events disabled.",
                    )
                  }
                />
              </div>

              {overrideMessage && (
                <div
                  role="status"
                  data-slot="usage-events-env-override"
                  className="bg-muted/50 flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs leading-relaxed"
                >
                  <Info
                    className="text-muted-foreground mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{overrideMessage}</span>
                </div>
              )}

              <p className="text-muted-foreground border-t pt-3 text-xs leading-relaxed">
                Turn it off here, with{" "}
                <code className="bg-muted rounded px-1 py-0.5 font-mono">
                  adi-mono analytics disable
                </code>
                , or by setting{" "}
                <code className="bg-muted rounded px-1 py-0.5 font-mono">DO_NOT_TRACK=1</code> in
                the environment.
              </p>
            </Card>

            <Card data-slot="usage-events-agent-reports-card" className="space-y-4 p-4">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Bug className="text-muted-foreground size-4" aria-hidden="true" />
                    <span className="text-sm font-semibold">
                      Agent bug &amp; feedback reports (ReportToAdi)
                    </span>
                    <Badge
                      data-slot="agent-reports-status"
                      variant={reportsEnabled ? "success" : "muted"}
                    >
                      {reportsEnabled ? "On" : "Off"}
                    </Badge>
                    {data.agent_reports_env_override && (
                      <Badge
                        data-slot="agent-reports-env-badge"
                        variant="warning"
                        className="font-mono text-[11px]"
                      >
                        {data.agent_reports_env_override}
                      </Badge>
                    )}
                  </div>
                  <p className="text-muted-foreground text-xs leading-relaxed">
                    Gives agents the{" "}
                    <code className="bg-muted rounded px-1 py-0.5 font-mono">ReportToAdi</code> tool
                    to report platform bugs, send feedback, or request features to ADI via webhook.
                    Follows usage events by default (on when telemetry is enabled) and can also be
                    disabled or overridden per agent.
                  </p>
                </div>
                <div
                  role="radiogroup"
                  aria-label="Platform agent reports policy"
                  data-slot="agent-reports-mode-picker"
                  data-value={reportsMode}
                  className="bg-muted inline-flex shrink-0 items-center rounded-lg p-0.5 text-xs"
                >
                  {(
                    [
                      { value: "inherit", label: "Follow telemetry" },
                      { value: "enabled", label: "Always on" },
                      { value: "disabled", label: "Disabled" },
                    ] as const
                  ).map((option) => {
                    const active = reportsMode === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={Boolean(data.agent_reports_env_override) || busy !== null}
                        onClick={() =>
                          void apply(
                            "reports",
                            () => updateAgentReports({ mode: option.value }),
                            option.value === "disabled"
                              ? "Agent reports disabled across this platform."
                              : option.value === "enabled"
                                ? "Agent reports enabled."
                                : "Agent reports now follow usage events.",
                          )
                        }
                        className={cn(
                          "focus-visible:ring-ring/50 cursor-pointer rounded-md px-2.5 py-1 transition-colors outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50",
                          active
                            ? "bg-background text-foreground font-medium shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {reportsOverrideMessage && (
                <div
                  role="status"
                  data-slot="agent-reports-env-override"
                  className="bg-muted/50 flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs leading-relaxed"
                >
                  <Info
                    className="text-muted-foreground mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{reportsOverrideMessage}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-4 border-t pt-3.5">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-sm font-medium">Require confirmation before sending</div>
                  <p className="text-muted-foreground text-xs leading-relaxed">
                    Off by default — agents submit reports directly without asking. Turn on to pause
                    and show a Send / Decline review card in chat before anything leaves this
                    machine.
                  </p>
                </div>
                <Switch
                  aria-label="Require confirmation before sending agent reports"
                  data-slot="agent-reports-confirm-switch"
                  checked={reportsConfirm}
                  disabled={busy !== null}
                  onCheckedChange={(checked) =>
                    void apply(
                      "reports",
                      () => updateAgentReports({ confirm: checked }),
                      checked
                        ? "Agent reports now require user confirmation before sending."
                        : "Agent reports will now send automatically without confirmation.",
                    )
                  }
                />
              </div>

              <p className="text-muted-foreground border-t pt-3 text-xs leading-relaxed">
                Configure via CLI with{" "}
                <code className="bg-muted rounded px-1 py-0.5 font-mono">
                  adi-mono analytics reports disable
                </code>{" "}
                / <code className="bg-muted rounded px-1 py-0.5 font-mono">confirm</code>, or set{" "}
                <code className="bg-muted rounded px-1 py-0.5 font-mono">ADI_AGENT_REPORTS=0</code>{" "}
                in the environment.
              </p>
            </Card>

            <Card data-slot="usage-events-install-id" className="space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <h4 className="text-sm font-semibold">Install ID</h4>
                  {data.install_id ? (
                    <p
                      data-slot="usage-events-id-value"
                      className="text-muted-foreground break-all font-mono text-xs"
                    >
                      {data.install_id}
                    </p>
                  ) : (
                    <p className="text-muted-foreground text-xs">
                      None yet — minted the first time usage events run while on.
                    </p>
                  )}
                </div>

                {data.install_id && (
                  <div className="flex shrink-0 items-center gap-2">
                    <CopyButton value={data.install_id} label="Copy ID" variant="outline" />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-slot="usage-events-forget"
                      disabled={busy !== null}
                      disabledReason="Wait for the current update to finish."
                      onClick={() =>
                        void apply(
                          "forget",
                          forgetUsageEvents,
                          "Cleared install ID on this machine.",
                        )
                      }
                    >
                      {busy === "forget" ? (
                        <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      )}
                      {busy === "forget" ? "Forgetting…" : "Forget install ID"}
                    </Button>
                  </div>
                )}
              </div>

              {data.install_id && (
                <p className="text-muted-foreground border-t pt-3 text-xs leading-relaxed">
                  Clears the ID on this machine. A fresh one is minted only the next time usage
                  events run while on — switching them off does not forget it by itself.
                </p>
              )}
            </Card>
          </>
        )}
      </div>
    </SettingsSection>
  );
}
