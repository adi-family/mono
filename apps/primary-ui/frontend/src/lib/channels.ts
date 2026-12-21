import { settingsRequest } from "./settings-api";

export { settingsRequest } from "./settings-api";

/*
 * Channels: connect Telegram or Slack to a local ADI agent.
 *
 * Always local — never routed through a paired node's `/api/node/<node>` prefix — because a
 * connection belongs to whichever machine's node holds the live socket to the channel router,
 * which is always this machine regardless of the settings machine picker.
 */

export type ChannelProviderInfo = {
  readonly id: string;
  readonly label: string;
  readonly buildable: boolean;
};

export const CHANNEL_PROVIDERS: readonly ChannelProviderInfo[] = [
  { id: "telegram", label: "Telegram", buildable: true },
  { id: "slack", label: "Slack", buildable: true },
] as const;

/** Poll interval for `GET /api/channels/<id>` while waiting for a newly created connection to link. */
export const CHANNEL_LINK_POLL_MS = 2_000;
/** Stop polling after ~10 minutes so an abandoned tab never polls forever. */
export const CHANNEL_LINK_POLL_TRIES = 300;

export type ChannelTargetDto =
  | { kind: "agent"; agent: string }
  | { kind: "trigger"; trigger: string }
  | { kind: "app_route"; app: string; route: string };

export type ChannelAllowlistDto =
  { kind: "owner_only" } | { kind: "open" } | { kind: "list"; sender_ids: string[] };

export type ChannelAllowlistMode = ChannelAllowlistDto["kind"];

export type ChannelConnectionDto = {
  id: string;
  provider: string;
  routing_key: string;
  target: ChannelTargetDto;
  allowlist: ChannelAllowlistDto;
  paused: boolean;
  linked: boolean;
  created_at: number;
  updated_at: number;
};

export type ChannelsState = {
  connections: ChannelConnectionDto[];
};

export type ConnectChannelBody = {
  provider: string;
  target: ChannelTargetDto;
};

export type ChannelConnected = {
  connection: ChannelConnectionDto;
  install_url: string;
  install_url_group: string;
};

export type RouteChannelBody = {
  id: string;
  target: ChannelTargetDto;
};

export type PauseChannelBody = {
  id: string;
  paused: boolean;
};

export type AllowChannelBody = {
  id: string;
  allowlist: ChannelAllowlistDto;
};

export type ChannelProviderStatus = {
  connected: Record<string, boolean>;
};

export type ChannelAgentSummary = {
  name: string;
};

export const channelsKey = () => ["settings-channels"] as const;
export const channelStatusKey = () => ["settings-channels-status"] as const;
export const channelAgentsKey = () => ["settings-channels-agents"] as const;

export const loadChannels = async ({ signal }: { signal: AbortSignal }) =>
  settingsRequest<ChannelsState>(undefined, "/channels", undefined, signal);

export const loadChannelStatus = async ({ signal }: { signal: AbortSignal }) =>
  settingsRequest<ChannelProviderStatus>(undefined, "/channels/status", undefined, signal);

export const loadChannelAgents = async ({ signal }: { signal: AbortSignal }) =>
  (
    await settingsRequest<{ agents?: ChannelAgentSummary[] }>(
      undefined,
      "/agents",
      undefined,
      signal,
    )
  ).agents ?? [];

export const fetchChannel = (id: string, signal?: AbortSignal) =>
  settingsRequest<ChannelConnectionDto>(
    undefined,
    `/channels/${encodeURIComponent(id)}`,
    undefined,
    signal,
  );

export const connectChannel = (body: ConnectChannelBody) =>
  settingsRequest<ChannelConnected>(undefined, "/channels/connect", body);

export const routeChannel = (body: RouteChannelBody) =>
  settingsRequest<ChannelsState>(undefined, "/channels/route", body);

export const pauseChannel = (body: PauseChannelBody) =>
  settingsRequest<ChannelsState>(undefined, "/channels/pause", body);

export const allowChannel = (body: AllowChannelBody) =>
  settingsRequest<ChannelsState>(undefined, "/channels/allow", body);

export const disconnectChannel = (id: string) =>
  settingsRequest<ChannelsState>(undefined, "/channels/disconnect", { id });

export type ChannelConnectionStatus = {
  tone: "live" | "paused" | "pending";
  label: string;
};

export function connectionStatus(
  connection: Pick<ChannelConnectionDto, "linked" | "paused">,
): ChannelConnectionStatus {
  if (!connection.linked) return { tone: "pending", label: "Pending link" };
  if (connection.paused) return { tone: "paused", label: "Paused" };
  return { tone: "live", label: "Live" };
}

export function targetLabel(target: ChannelTargetDto): string {
  switch (target.kind) {
    case "agent":
      return target.agent;
    case "trigger":
      return `trigger:${target.trigger}`;
    case "app_route":
      return `app:${target.app}/${target.route}`;
  }
}

export function allowlistLabel(allowlist: ChannelAllowlistDto): string {
  switch (allowlist.kind) {
    case "owner_only":
      return "only me";
    case "open":
      return "anyone in this chat";
    case "list":
      return `list: ${allowlist.sender_ids.join(", ")}`;
  }
}

export function parseSenderIds(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function buildAllowlist(
  mode: ChannelAllowlistMode,
  sendersText: string,
): ChannelAllowlistDto {
  if (mode === "open") return { kind: "open" };
  if (mode === "list") return { kind: "list", sender_ids: parseSenderIds(sendersText) };
  return { kind: "owner_only" };
}

export function connectionsForProvider(
  connections: readonly ChannelConnectionDto[],
  provider: string,
): ChannelConnectionDto[] {
  return connections.filter((connection) => connection.provider === provider);
}

export function disconnectConfirmMessage(
  connection: Pick<ChannelConnectionDto, "routing_key">,
): string {
  if (!connection.routing_key) {
    return "Disconnect this connection? The router drops it, and it stops reaching this agent.";
  }
  return `Disconnect ${connection.routing_key}? The router drops it, and it stops reaching this agent.`;
}
