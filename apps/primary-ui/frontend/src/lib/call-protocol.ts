import type { ConversationRef } from "./app-chat";
import { appApiBase } from "./app-api";

export const MEDIA_KIND_AUDIO = 1;
export const MEDIA_KIND_VIDEO = 2;
export const MEDIA_KIND_SCREEN = 3;

export const AUDIO_RATE_16K_FLAG = 1;
export const AUDIO_SAMPLE_RATE = 16_000;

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

export function callRoomKeyForCustomChat(roomId: string): string {
  return `custom:${roomId.trim()}`;
}

export function callRoomKeyForConversation(ref: ConversationRef): string {
  const src = ref.source?.trim() || "local";
  return `chat:${src}:${ref.agent.trim()}:${ref.runId.trim()}`;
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
  if (bytes.byteLength < 4) return null;
  const kind = bytes[0];
  if (kind !== MEDIA_KIND_AUDIO && kind !== MEDIA_KIND_VIDEO && kind !== MEDIA_KIND_SCREEN) {
    return null;
  }
  const flags = bytes[1];
  const senderSlot = (bytes[2] << 8) | bytes[3];
  const payload = bytes.subarray(4);
  return { kind, flags, senderSlot, payload };
}

/** Linear-interpolation resample from Float32 `inputRate` to Int16LE PCM at `targetRate` + RMS level. */
export function float32ToInt16Pcm(
  input: Float32Array,
  inputRate: number,
  targetRate: number = AUDIO_SAMPLE_RATE,
): { pcm: Int16Array; rms: number } {
  if (input.length === 0) return { pcm: new Int16Array(0), rms: 0 };

  let sumSq = 0;
  for (let i = 0; i < input.length; i += 1) {
    const s = input[i];
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / input.length);

  if (inputRate <= 0 || targetRate <= 0 || inputRate === targetRate) {
    const pcm = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, input[i]));
      pcm[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }
    return { pcm, rms };
  }

  const ratio = inputRate / targetRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    const sample = s0 + (s1 - s0) * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    pcm[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return { pcm, rms };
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

export function callWsUrl(roomKey: string, displayName?: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const base = appApiBase();
  const params = new URLSearchParams({ room: roomKey });
  if (displayName?.trim()) params.set("name", displayName.trim());
  const normalizedBase = base.startsWith("/") ? base : `/${base}`;
  return `${proto}//${window.location.host}${normalizedBase}/calls/ws?${params.toString()}`;
}

export async function listActiveCalls(signal?: AbortSignal): Promise<ActiveCallRoom[]> {
  const response = await fetch(`${appApiBase()}/calls`, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!response.ok) return [];
  const data = (await response.json()) as { rooms?: unknown };
  if (!Array.isArray(data.rooms)) return [];
  return data.rooms.filter(
    (item): item is ActiveCallRoom =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as ActiveCallRoom).room === "string" &&
      Array.isArray((item as ActiveCallRoom).participants),
  );
}
