import { appApiBase } from "../app-api";
import { readSaved, writeSaved, type Saved } from "../saved-results";
import type { RealtimeSession, RealtimeSessionRequest, VoiceAgent, VoiceState } from "./types";
import {
  array,
  fromSaved,
  isObject,
  object,
  request,
  requiredText,
  text,
  type JsonObject,
} from "./wire";

const savedVoiceKey = "adi.chat.voice.v1";

function voiceAgentOf(value: unknown): VoiceAgent {
  const item = object(value);
  const id = text(item.id) || "openai";
  const label =
    text(item.label) || (id === "gemini" ? "Gemini Live" : id === "openai" ? "OpenAI Live" : id);
  return {
    id,
    label,
    ready: item.ready === true,
    model: text(item.model),
    detail: text(item.detail),
  };
}

function voiceOf(data: JsonObject): VoiceState {
  const engines = array(data.engines).map((value) => {
    const item = object(value);
    return {
      id: text(item.id),
      label: text(item.label),
      ready: item.ready === true,
      in_browser: item.in_browser === true,
      detail: text(item.detail),
    };
  });

  let agents: VoiceAgent[] = [];
  if (Array.isArray(data.agents)) {
    agents = data.agents.map(voiceAgentOf);
  } else if (isObject(data.agent) && (text(data.agent.model) || text(data.agent.detail))) {
    agents = [voiceAgentOf(data.agent)];
  }

  const explicitDefaultAgent = text(data.default_agent);
  const default_agent =
    (explicitDefaultAgent && agents.some((a) => a.id === explicitDefaultAgent && a.ready)
      ? explicitDefaultAgent
      : agents.find((a) => a.ready)?.id) ?? "";

  return {
    engines,
    default_engine: text(data.default_engine) || "browser",
    agents,
    default_agent,
  };
}

export async function getVoice(): Promise<VoiceState> {
  const voice = voiceOf(await request("/voice"));
  writeSaved(savedVoiceKey, voice);
  return voice;
}

export function savedVoice(storage?: Storage): Saved<VoiceState> | undefined {
  return readSaved(savedVoiceKey, fromSaved(voiceOf), storage);
}

export async function createRealtimeSession(
  params: RealtimeSessionRequest = {},
  signal?: AbortSignal,
): Promise<RealtimeSession> {
  const body: JsonObject = {};
  if (params.provider?.trim()) body.provider = params.provider.trim();
  if (params.agent?.trim()) body.agent = params.agent.trim();
  if (params.context?.trim()) body.context = params.context.trim();

  const data = await request("/voice/realtime/session", signal, body);
  const rawTransport = text(data.transport);
  const ws_url = text(data.ws_url);
  const transport: "webrtc" | "websocket" =
    rawTransport === "websocket" || (!rawTransport && Boolean(ws_url)) ? "websocket" : "webrtc";
  const webrtc_url = transport === "webrtc" ? requiredText(data.webrtc_url) : text(data.webrtc_url);
  if (transport === "websocket" && !ws_url) {
    throw new Error("The app returned a live session without a WebSocket URL.");
  }
  const client_secret =
    transport === "webrtc" ? requiredText(data.client_secret) : text(data.client_secret);
  const ws_protocols = Array.isArray(data.ws_protocols)
    ? data.ws_protocols.filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      )
    : [];
  const initial_events = Array.isArray(data.initial_events)
    ? data.initial_events.filter((item): item is JsonObject => isObject(item))
    : [];
  const input_sample_rate =
    typeof data.input_sample_rate === "number" && data.input_sample_rate > 0
      ? data.input_sample_rate
      : undefined;
  const output_sample_rate =
    typeof data.output_sample_rate === "number" && data.output_sample_rate > 0
      ? data.output_sample_rate
      : undefined;
  const expires = typeof data.expires_at === "number" ? data.expires_at : undefined;
  return {
    provider: text(data.provider) || params.provider?.trim() || "openai",
    transport,
    client_secret,
    model: text(data.model),
    webrtc_url,
    ws_url,
    ws_protocols,
    initial_events,
    ...(input_sample_rate !== undefined ? { input_sample_rate } : {}),
    ...(output_sample_rate !== undefined ? { output_sample_rate } : {}),
    ...(expires !== undefined ? { expires_at: expires } : {}),
  };
}

export async function transcribeAudio(
  audio: Blob,
  engine: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(
    `${appApiBase()}/voice/transcribe?engine=${encodeURIComponent(engine)}`,
    {
      method: "POST",
      headers: { "Content-Type": audio.type || "audio/webm" },
      body: audio,
      signal,
    },
  );
  const data = await response.json();
  if (!response.ok || data.ok === false)
    throw new Error(data.error || "Could not transcribe this recording.");
  if (typeof data.text !== "string") throw new Error("The app returned an invalid transcript.");
  return data.text;
}
