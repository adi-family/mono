import { array, isObject, number, object, request, requiredText, text } from "./app-chat/wire";

export type EscalationStatus = "open" | "resolved" | "rejected" | "timed_out" | "cancelled";

export interface DeliveryAttempt {
  device: string;
  channel_id: string;
  channel_kind: string;
  ok: boolean;
  error?: string;
  at: number;
}

export interface Escalation {
  id: string;
  status: EscalationStatus;
  recipient: string;
  title: string;
  message: string;
  criteria?: string;
  context?: unknown;
  output_schema?: unknown;
  caller_agent?: string;
  caller_run_id?: string;
  handler_agent?: string;
  handler_run_id?: string;
  chat_room_id?: string;
  timeout_at?: number;
  resolution_outcome?: string;
  resolution_payload?: unknown;
  resolution_summary?: string;
  resolved_by?: string;
  created_at: number;
  updated_at: number;
  resolved_at?: number;
}

export interface EscalationMessage {
  id: string;
  escalation_id: string;
  direction: "outbound" | "inbound" | "system";
  sender: string;
  recipient?: string;
  text: string;
  source_channel: string;
  deliveries: DeliveryAttempt[];
  created_at: number;
}

export interface EscalationDetail {
  escalation: Escalation;
  messages: EscalationMessage[];
}

export interface MessagingPresetField {
  key: string;
  label: string;
  hint: string;
  default: string;
  required: boolean;
}

export interface MessagingPreset {
  id: string;
  label: string;
  description: string;
  runtime: string;
  fields: MessagingPresetField[];
  code: string;
}

export type DeliveryChannel =
  | {
      id: string;
      name: string;
      enabled: boolean;
      kind: "adi";
    }
  | {
      id: string;
      name: string;
      enabled: boolean;
      kind: "preset";
      preset_id: string;
      settings: Record<string, string>;
    }
  | {
      id: string;
      name: string;
      enabled: boolean;
      kind: "script";
      runtime: "typescript" | "sh";
      code?: string;
      path?: string;
      settings: Record<string, string>;
      timeout_ms?: number;
    };

export interface DeviceMessagingConfig {
  device: string;
  channels: DeliveryChannel[];
  updated_at: number;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringRecordOf(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function statusOf(value: unknown): EscalationStatus {
  switch (value) {
    case "resolved":
    case "rejected":
    case "timed_out":
    case "cancelled":
      return value;
    default:
      return "open";
  }
}

export function deliveryAttemptOf(value: unknown): DeliveryAttempt {
  const item = object(value);
  const error = optionalText(item.error);
  return {
    device: text(item.device) || "local",
    channel_id: text(item.channel_id),
    channel_kind: text(item.channel_kind),
    ok: item.ok === true,
    ...(error ? { error } : {}),
    at: number(item.at),
  };
}

export function escalationOf(value: unknown): Escalation {
  const item = object(value);
  const criteria = optionalText(item.criteria);
  const callerAgent = optionalText(item.caller_agent);
  const callerRunId = optionalText(item.caller_run_id);
  const handlerAgent = optionalText(item.handler_agent);
  const handlerRunId = optionalText(item.handler_run_id);
  const chatRoomId = optionalText(item.chat_room_id);
  const timeoutAt = optionalNumber(item.timeout_at);
  const resolutionOutcome = optionalText(item.resolution_outcome);
  const resolutionSummary = optionalText(item.resolution_summary);
  const resolvedBy = optionalText(item.resolved_by);
  const resolvedAt = optionalNumber(item.resolved_at);
  return {
    id: requiredText(item.id),
    status: statusOf(item.status),
    recipient: text(item.recipient),
    title: text(item.title),
    message: text(item.message),
    ...(criteria ? { criteria } : {}),
    ...(item.context !== undefined && item.context !== null ? { context: item.context } : {}),
    ...(item.output_schema !== undefined && item.output_schema !== null
      ? { output_schema: item.output_schema }
      : {}),
    ...(callerAgent ? { caller_agent: callerAgent } : {}),
    ...(callerRunId ? { caller_run_id: callerRunId } : {}),
    ...(handlerAgent ? { handler_agent: handlerAgent } : {}),
    ...(handlerRunId ? { handler_run_id: handlerRunId } : {}),
    ...(chatRoomId ? { chat_room_id: chatRoomId } : {}),
    ...(timeoutAt !== undefined ? { timeout_at: timeoutAt } : {}),
    ...(resolutionOutcome ? { resolution_outcome: resolutionOutcome } : {}),
    ...(item.resolution_payload !== undefined && item.resolution_payload !== null
      ? { resolution_payload: item.resolution_payload }
      : {}),
    ...(resolutionSummary ? { resolution_summary: resolutionSummary } : {}),
    ...(resolvedBy ? { resolved_by: resolvedBy } : {}),
    created_at: number(item.created_at),
    updated_at: number(item.updated_at),
    ...(resolvedAt !== undefined ? { resolved_at: resolvedAt } : {}),
  };
}

function escalationMessageOf(value: unknown): EscalationMessage {
  const item = object(value);
  const dir =
    item.direction === "inbound" || item.direction === "system" ? item.direction : "outbound";
  const recipient = optionalText(item.recipient);
  return {
    id: requiredText(item.id),
    escalation_id: text(item.escalation_id),
    direction: dir,
    sender: text(item.sender),
    ...(recipient ? { recipient } : {}),
    text: text(item.text),
    source_channel: text(item.source_channel) || "adi",
    deliveries: array(item.deliveries).map(deliveryAttemptOf),
    created_at: number(item.created_at),
  };
}

export function deliveryChannelOf(value: unknown): DeliveryChannel {
  const item = object(value);
  const id = requiredText(item.id);
  const name = optionalText(item.name) ?? id;
  const enabled = item.enabled !== false;
  if (item.kind === "preset") {
    return {
      id,
      name,
      enabled,
      kind: "preset",
      preset_id: text(item.preset_id),
      settings: stringRecordOf(item.settings),
    };
  }
  if (item.kind === "script") {
    const runtime = item.runtime === "sh" ? "sh" : "typescript";
    const code = typeof item.code === "string" ? item.code : undefined;
    const path = optionalText(item.path);
    const timeoutMs = optionalNumber(item.timeout_ms);
    return {
      id,
      name,
      enabled,
      kind: "script",
      runtime,
      ...(code !== undefined ? { code } : {}),
      ...(path ? { path } : {}),
      settings: stringRecordOf(item.settings),
      ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
    };
  }
  return {
    id: "adi",
    name: "ADI Chat",
    enabled: true,
    kind: "adi",
  };
}

export function deviceMessagingConfigOf(value: unknown): DeviceMessagingConfig {
  const item = object(value);
  return {
    device: optionalText(item.device) ?? "local",
    channels: array(item.channels).map(deliveryChannelOf),
    updated_at: number(item.updated_at),
  };
}

function presetFieldOf(value: unknown): MessagingPresetField {
  const item = object(value);
  return {
    key: requiredText(item.key),
    label: optionalText(item.label) ?? text(item.key),
    hint: text(item.hint),
    default: text(item.default),
    required: item.required === true,
  };
}

export function presetOf(value: unknown): MessagingPreset {
  const item = object(value);
  return {
    id: requiredText(item.id),
    label: optionalText(item.label) ?? text(item.id),
    description: text(item.description),
    runtime: optionalText(item.runtime) ?? "typescript",
    fields: array(item.fields).map(presetFieldOf),
    code: text(item.code),
  };
}

export async function fetchEscalation(
  id: string,
  source?: string,
): Promise<EscalationDetail | null> {
  try {
    const raw = await request(
      `/escalations/get?id=${encodeURIComponent(id)}`,
      undefined,
      undefined,
      source,
    );
    return {
      escalation: escalationOf(raw.escalation),
      messages: array(raw.messages).map(escalationMessageOf),
    };
  } catch {
    return null;
  }
}

export async function cancelEscalation(
  escalationId: string,
  reason?: string,
  source?: string,
): Promise<Escalation> {
  const raw = await request(
    "/escalations/cancel",
    undefined,
    {
      escalation_id: escalationId,
      ...(reason ? { reason } : {}),
    },
    source,
  );
  return escalationOf(raw.escalation);
}

export async function fetchMessagingDevices(source?: string): Promise<DeviceMessagingConfig[]> {
  const raw = await request("/messaging/devices", undefined, undefined, source);
  return array(raw.devices).map(deviceMessagingConfigOf);
}

export async function fetchMessagingPresets(source?: string): Promise<MessagingPreset[]> {
  const raw = await request("/messaging/presets", undefined, undefined, source);
  return array(raw.presets).map(presetOf);
}

export async function fetchMessagingConfig(
  device: string,
  source?: string,
): Promise<DeviceMessagingConfig> {
  const raw = await request(
    `/messaging/config?device=${encodeURIComponent(device)}`,
    undefined,
    undefined,
    source,
  );
  return deviceMessagingConfigOf(raw);
}

export async function saveMessagingConfig(
  device: string,
  channels: DeliveryChannel[],
  source?: string,
): Promise<DeviceMessagingConfig> {
  const raw = await request(
    "/messaging/config",
    undefined,
    { device, channels },
    source,
  );
  return deviceMessagingConfigOf(raw);
}

export async function testMessagingDelivery(
  device: string,
  channelId?: string,
  source?: string,
): Promise<DeliveryAttempt[]> {
  const raw = await request(
    "/messaging/test",
    undefined,
    {
      device,
      ...(channelId ? { channel_id: channelId } : {}),
    },
    source,
  );
  return array(raw.attempts).map(deliveryAttemptOf);
}
