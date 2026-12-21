import type { ConversationRef } from "./app-chat";
import { appApiBase } from "./app-api";

export const MEDIA_KIND_AUDIO = 1;
export const MEDIA_KIND_VIDEO = 2;
export const MEDIA_KIND_SCREEN = 3;

export const AUDIO_RATE_16K_FLAG = 1;
export const AUDIO_RATE_24K_FLAG = 2;
export const AUDIO_SAMPLE_RATE = 16_000;
export const AUDIO_SAMPLE_RATE_24K = 24_000;

export const IMAGE_FORMAT_WEBP = 1;
export const IMAGE_FORMAT_JPEG = 2;

export interface CallPeerInfo {
  slot: number;
  id: string;
  name: string;
  muted: boolean;
  video: boolean;
  screen: boolean;
  speaking: boolean;
  joined_at: number;
}

export interface ActiveCallRoom {
  room: string;
  participants: CallPeerInfo[];
}

export interface InboundMediaFrame {
  kind: number;
  flags: number;
  senderSlot: number;
  payload: Uint8Array;
}

export function normalizeCallSource(source?: string | null): string | undefined {
  const trimmed = source?.trim();
  return trimmed ? trimmed : undefined;
}

export function callRoomKeyForCustomChat(roomId: string): string {
  return `custom:${roomId.trim()}`;
}

/**
 * Normalize a single-agent conversation room key to `chat:<agent>:<run>` so the host machine
 * and any remote mesh viewer join the exact same room on the hosting node.
 */
export function callRoomKeyForConversation(ref: ConversationRef): string {
  return `chat:${ref.agent.trim()}:${ref.runId.trim()}`;
}

/** Combine `(source, roomKey)` into a unique local UI lookup key across machines. */
export function callTargetKey(roomKey: string, source?: string | null): string {
  const normalized = normalizeCallSource(source);
  return `${normalized ?? "local"}::${roomKey}`;
}

/** Extract `?node=<source>` from a conversation route href when `source` isn't passed separately. */
export function callSourceFromHref(href: string): string | undefined {
  const qIndex = href.indexOf("?");
  if (qIndex === -1) return undefined;
  const hashIndex = href.indexOf("#", qIndex);
  const query = hashIndex === -1 ? href.slice(qIndex + 1) : href.slice(qIndex + 1, hashIndex);
  const params = new URLSearchParams(query);
  return normalizeCallSource(params.get("node"));
}

/** Resolve audio sample rate from wire protocol flags (`1 = 16kHz`, `2 = 24kHz`). */
export function audioSampleRateFromFlag(flag: number): number | null {
  if (flag === AUDIO_RATE_16K_FLAG) return AUDIO_SAMPLE_RATE;
  if (flag === AUDIO_RATE_24K_FLAG) return AUDIO_SAMPLE_RATE_24K;
  return null;
}

/** Build a binary Client -> Server media frame: `[kind, flags, ...payload]`. */
export function packOutboundMediaFrame(
  kind: number,
  flags: number,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(2 + payload.byteLength));
  out[0] = kind & 0xff;
  out[1] = flags & 0xff;
  out.set(payload, 2);
  return out;
}

/** Decode a binary Server -> Client media frame: `[kind, flags, slotHi, slotLo, ...payload]`. */
export function unpackInboundMediaFrame(data: ArrayBuffer | Uint8Array): InboundMediaFrame | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength <= 4) return null;
  const kind = bytes[0];
  if (kind !== MEDIA_KIND_AUDIO && kind !== MEDIA_KIND_VIDEO && kind !== MEDIA_KIND_SCREEN) {
    return null;
  }
  const flags = bytes[1];
  const senderSlot = (bytes[2] << 8) | bytes[3];
  const payload = bytes.subarray(4);
  return { kind, flags, senderSlot, payload };
}

/** Convert Int16LE bytes back to Float32 [-1, 1] for Web Audio playback. */
export function int16BytesToFloat32(bytes: Uint8Array): Float32Array {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const value = view.getInt16(i * 2, true);
    out[i] = value < 0 ? value / 0x8000 : value / 0x7fff;
  }
  return out;
}

export function imageMimeFromFlag(flag: number): string {
  return flag === IMAGE_FORMAT_WEBP ? "image/webp" : "image/jpeg";
}

export function callWsUrl(roomKey: string, displayName?: string, source?: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const base = appApiBase(normalizeCallSource(source));
  const params = new URLSearchParams({ room: roomKey });
  if (displayName?.trim()) params.set("name", displayName.trim());
  const normalizedBase = base.startsWith("/") ? base : `/${base}`;
  return `${proto}//${window.location.host}${normalizedBase}/calls/ws?${params.toString()}`;
}

export function parseActiveCallsResponse(data: unknown): ActiveCallRoom[] {
  if (!data || typeof data !== "object") return [];
  const rooms = (data as { rooms?: unknown }).rooms;
  if (!Array.isArray(rooms)) return [];
  return rooms.filter(
    (item): item is ActiveCallRoom =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as ActiveCallRoom).room === "string" &&
      Array.isArray((item as ActiveCallRoom).participants),
  );
}

export async function listActiveCalls(
  signal?: AbortSignal,
  source?: string,
): Promise<ActiveCallRoom[]> {
  const response = await fetch(`${appApiBase(normalizeCallSource(source))}/calls`, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!response.ok) return [];
  return parseActiveCallsResponse(await response.json());
}
