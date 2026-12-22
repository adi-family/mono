import { settingsRequest } from "./settings-api";

/*
 * Usage events / telemetry & agent bug/feedback report settings (`/api/usage-events*`):
 * always local to this machine. Named apart from agent run analytics; controls only
 * off-machine telemetry and `ReportToAdi` agent submissions.
 */

export type AgentReportsMode = "inherit" | "enabled" | "disabled";

export type UsageEventsState = {
  /** Effective state after folding in `ADI_ANALYTICS` / `DO_NOT_TRACK` env overrides. */
  enabled: boolean;
  /** Persisted on-disk preference before env overrides. */
  persisted: boolean;
  /** Name of the env var overriding the toggle (e.g. `DO_NOT_TRACK` or `ADI_ANALYTICS`), if any. */
  env_override: string | null;
  /** Random install ID minted the first time usage events run while enabled. */
  install_id: string | null;
  /** Effective platform-wide state of `ReportToAdi` (defaults to following `enabled`). */
  agent_reports_enabled?: boolean;
  /** Persisted override: `null`/absent = follow telemetry, `true` = on, `false` = off. */
  agent_reports_persisted?: boolean | null;
  /** Env var overriding `ReportToAdi` (`DO_NOT_TRACK`, `ADI_AGENT_REPORTS`, or `ADI_ANALYTICS`). */
  agent_reports_env_override?: string | null;
  /** Whether agents must ask for user confirmation before sending reports to ADI. */
  agent_reports_confirm?: boolean;
};

export type SetUsageEvents = {
  enabled: boolean;
};

export type SetAgentReports = {
  mode?: AgentReportsMode;
  confirm?: boolean;
};

export const usageEventsKey = ["settings-usage-events"] as const;

export function loadUsageEvents({
  signal,
}: { signal?: AbortSignal } = {}): Promise<UsageEventsState> {
  return settingsRequest<UsageEventsState>(undefined, "/usage-events", undefined, signal);
}

export function toggleUsageEvents(enabled: boolean): Promise<UsageEventsState> {
  const body: SetUsageEvents = { enabled };
  return settingsRequest<UsageEventsState>(undefined, "/usage-events/toggle", body);
}

export function updateAgentReports(patch: SetAgentReports): Promise<UsageEventsState> {
  return settingsRequest<UsageEventsState>(undefined, "/usage-events/agent-reports", patch);
}

export function forgetUsageEvents(): Promise<UsageEventsState> {
  return settingsRequest<UsageEventsState>(undefined, "/usage-events/forget", {});
}

export function agentReportsModeOf(state: UsageEventsState): AgentReportsMode {
  if (state.agent_reports_persisted === true) return "enabled";
  if (state.agent_reports_persisted === false) return "disabled";
  return "inherit";
}

export function describeEnvOverride(state: UsageEventsState): string | null {
  if (!state.env_override) return null;
  const effective = state.enabled ? "on" : "off";
  return `${state.env_override} is set in the environment, which overrides this toggle: usage events are currently ${effective} regardless of the saved preference.`;
}

export function describeAgentReportsEnvOverride(state: UsageEventsState): string | null {
  if (!state.agent_reports_env_override) return null;
  const effective = (state.agent_reports_enabled ?? state.enabled) ? "on" : "off";
  return `${state.agent_reports_env_override} is set in the environment, which overrides this setting: agent reports are currently ${effective}.`;
}
