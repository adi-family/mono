import { settingsRequest } from "./settings-api";

/*
 * Usage events / telemetry settings (`/api/usage-events*`): always local to this machine.
 * Named apart from agent run analytics; controls only anonymous usage events sent off-machine.
 */

export type UsageEventsState = {
  /** Effective state after folding in `ADI_ANALYTICS` / `DO_NOT_TRACK` env overrides. */
  enabled: boolean;
  /** Persisted on-disk preference before env overrides. */
  persisted: boolean;
  /** Name of the env var overriding the toggle (e.g. `DO_NOT_TRACK` or `ADI_ANALYTICS`), if any. */
  env_override: string | null;
  /** Random install ID minted the first time usage events run while enabled. */
  install_id: string | null;
};

export type SetUsageEvents = {
  enabled: boolean;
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

export function forgetUsageEvents(): Promise<UsageEventsState> {
  return settingsRequest<UsageEventsState>(undefined, "/usage-events/forget", {});
}

export function describeEnvOverride(state: UsageEventsState): string | null {
  if (!state.env_override) return null;
  const effective = state.enabled ? "on" : "off";
  return `${state.env_override} is set in the environment, which overrides this toggle: usage events are currently ${effective} regardless of the saved preference.`;
}
