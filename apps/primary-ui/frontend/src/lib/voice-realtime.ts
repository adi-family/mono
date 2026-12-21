import {
  createRealtimeSession,
  type AgentTurn,
  type RealtimeSession,
  type VoiceAgent,
  type VoiceEngine,
  type VoiceState,
} from "./app-chat";
import { StreamingPcmResampler } from "./call-audio";

export const VOICE_AGENT_PREFIX = "agent:";
export const LEGACY_VOICE_AGENT_ID = "agent";

const OPENAI_RESPONSE_CREATE = JSON.stringify({ type: "response.create" });
const GEMINI_GREETING_EVENT = JSON.stringify({
  event_type: "input",
  content: [
    {
      type: "text",
      text: "Greet the operator briefly and ask how you can help with this chat.",
    },
  ],
});
const GEMINI_COMPLETE_EVENT = JSON.stringify({ event_type: "interaction.complete" });

const PCM_CAPTURE_WORKLET = `
class AdiVoicePcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length) {
      this.port.postMessage(input[0].slice());
    }
    return true;
  }
}
registerProcessor("adi-voice-pcm-capture", AdiVoicePcmCapture);
`;

export type ResolvedVoiceChoice =
  | { kind: "agent"; agent: VoiceAgent; storageId: string }
  | { kind: "engine"; engine: VoiceEngine; storageId: string };

export function voiceAgentStorageId(providerId: string): string {
  return `${VOICE_AGENT_PREFIX}${providerId}`;
}

export function parseVoiceAgentStorageId(storageId: string): string | null {
  if (storageId === LEGACY_VOICE_AGENT_ID) return "";
  if (storageId.startsWith(VOICE_AGENT_PREFIX)) {
    return storageId.slice(VOICE_AGENT_PREFIX.length);
  }
  return null;
}

/**
 * Resolve the active microphone mode from the remembered `localStorage` id and server capabilities.
 * When `chatAvailable` is true and no preference has been saved yet, a configured live voice agent
 * is preferred (matching `adi-webapp`); otherwise the server's default dictation engine is chosen.
 */
export function resolveVoiceChoice(
  voice: VoiceState | undefined,
  storedId: string,
  chatAvailable: boolean,
): ResolvedVoiceChoice | undefined {
  if (!voice) return undefined;
  const agents = voice.agents ?? [];
  const engines = voice.engines ?? [];

  const findReadyAgent = (id: string): VoiceAgent | undefined =>
    agents.find((item) => item.id === id && item.ready);
  const defaultReadyAgent = (): VoiceAgent | undefined =>
    (voice.default_agent ? findReadyAgent(voice.default_agent) : undefined) ??
    agents.find((item) => item.ready);
  const findReadyEngine = (id: string): VoiceEngine | undefined =>
    engines.find((item) => item.id === id && item.ready);
  const defaultReadyEngine = (): VoiceEngine | undefined =>
    findReadyEngine(voice.default_engine) ?? engines.find((item) => item.ready);

  if (storedId) {
    const requestedProvider = parseVoiceAgentStorageId(storedId);
    if (requestedProvider !== null) {
      if (chatAvailable) {
        const matched = requestedProvider ? findReadyAgent(requestedProvider) : defaultReadyAgent();
        if (matched) {
          return { kind: "agent", agent: matched, storageId: voiceAgentStorageId(matched.id) };
        }
      }
    } else {
      const matched = findReadyEngine(storedId);
      if (matched) {
        return { kind: "engine", engine: matched, storageId: matched.id };
      }
    }
  } else if (chatAvailable) {
    const readyAgent = defaultReadyAgent();
    if (readyAgent) {
      return { kind: "agent", agent: readyAgent, storageId: voiceAgentStorageId(readyAgent.id) };
    }
  }

  const fallback = defaultReadyEngine();
  return fallback ? { kind: "engine", engine: fallback, storageId: fallback.id } : undefined;
}

/** Render recent agent chat turns into plain-text context for a live voice agent. */
export function renderTurnsContext(turns: readonly AgentTurn[] | undefined): string {
  if (!turns?.length) return "";
  const MAX_TURNS = 16;
  const MAX_CHARS = 1500;
  const recent = turns.slice(-MAX_TURNS);
  const lines: string[] = [];
  for (const turn of recent) {
    if (turn.queued) continue;
    const body = turn.text.trim();
    if (!body) continue;
    const who = turn.role === "user" ? "User" : turn.role === "assistant" ? "Assistant" : turn.role;
    const clipped = body.length > MAX_CHARS ? `${body.slice(0, MAX_CHARS)}…` : body;
    lines.push(`${who}: ${clipped}`);
  }
  return lines.join("\n\n");
}

/** Render recent custom-chat room messages into plain-text context for a live voice agent. */
export function renderRoomMessagesContext(
  messages: readonly { sender_label: string; text: string }[] | undefined,
): string {
  if (!messages?.length) return "";
  const MAX_MESSAGES = 16;
  const MAX_CHARS = 1500;
  const recent = messages.slice(-MAX_MESSAGES);
  const lines: string[] = [];
  for (const msg of recent) {
    const body = msg.text.trim();
    if (!body) continue;
    const who = msg.sender_label.trim() || "Participant";
    const clipped = body.length > MAX_CHARS ? `${body.slice(0, MAX_CHARS)}…` : body;
    lines.push(`${who}: ${clipped}`);
  }
  return lines.join("\n\n");
}

export interface ParsedLiveEvent {
  commitText?: string;
  callId?: string;
  connected?: boolean;
  sessionUpdated?: boolean;
  audioBase64?: string;
  outputSampleRate?: number;
  interruptAudio?: boolean;
  pongEventId?: number;
  ended?: boolean;
  errorMessage?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function textFromArguments(argumentsValue: unknown): string | undefined {
  let obj: unknown = argumentsValue;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return undefined;
    }
  }
  const record = asRecord(obj);
  if (!record) return undefined;
  const raw = record.text;
  if (typeof raw !== "string") return undefined;
  return raw.trim() ? raw : undefined;
}

function sampleRateFromElevenLabsFormat(format: unknown): number | undefined {
  if (typeof format !== "string") return undefined;
  const match = /^pcm_(\d+)$/i.exec(format.trim());
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function isGeminiProvider(provider: string): boolean {
  return provider === "gemini" || provider === "gemini-duplex";
}

/**
 * Parse one inbound JSON control/event frame across all live voice providers:
 * OpenAI Realtime, Gemini Live / Live Duplex, ElevenLabs Agents, xAI Grok Voice,
 * Deepgram Voice Agent, and Ultravox Live.
 */
export function parseLiveDataChannelEvent(provider: string, raw: string): ParsedLiveEvent {
  let event: unknown;
  try {
    event = JSON.parse(raw);
  } catch {
    return {};
  }
  const record = asRecord(event);
  if (!record) return {};

  // Gemini Live / Gemini Live Duplex (`events` DataChannel)
  if (isGeminiProvider(provider)) {
    const eventType = typeof record.event_type === "string" ? record.event_type : "";
    if (eventType === "interaction.connected") {
      return { connected: true };
    }
    if (eventType === "interaction.completed" || eventType === "interaction.cancelled") {
      return { ended: true };
    }
    if (eventType === "error") {
      const errObj = asRecord(record.error);
      const msg =
        (typeof errObj?.message === "string" && errObj.message.trim()) ||
        (typeof record.message === "string" && record.message.trim()) ||
        "Gemini Live reported an error.";
      return { errorMessage: msg };
    }
    if (eventType === "function_call" && record.name === "commit_reply") {
      const commitText = textFromArguments(record.arguments);
      if (commitText) {
        return {
          commitText,
          callId: typeof record.call_id === "string" ? record.call_id : undefined,
        };
      }
    }
    return {};
  }

  const type = typeof record.type === "string" ? record.type : "";

  // ElevenLabs Conversational AI WebSocket
  if (provider === "elevenlabs") {
    if (type === "conversation_initiation_metadata") {
      const meta = asRecord(record.conversation_initiation_metadata_event);
      const outputSampleRate = sampleRateFromElevenLabsFormat(meta?.agent_output_audio_format);
      return { connected: true, ...(outputSampleRate ? { outputSampleRate } : {}) };
    }
    if (type === "audio" || type === "audio_event") {
      const audioEvent = asRecord(record.audio_event);
      const b64 =
        typeof audioEvent?.audio_base_64 === "string" ? audioEvent.audio_base_64 : undefined;
      return b64 ? { audioBase64: b64 } : {};
    }
    if (type === "interruption") {
      return { interruptAudio: true };
    }
    if (type === "ping") {
      const pingEvent = asRecord(record.ping_event);
      const eventId = typeof pingEvent?.event_id === "number" ? pingEvent.event_id : undefined;
      return eventId !== undefined ? { pongEventId: eventId } : {};
    }
    if (type === "client_tool_call") {
      const call = asRecord(record.client_tool_call) ?? record;
      if (call.tool_name === "commit_reply") {
        const commitText = textFromArguments(call.parameters);
        if (commitText) {
          return {
            commitText,
            callId: typeof call.tool_call_id === "string" ? call.tool_call_id : undefined,
          };
        }
      }
    }
    if (type === "error") {
      const msg =
        (typeof record.message === "string" && record.message.trim()) ||
        (typeof record.error === "string" && record.error.trim()) ||
        "ElevenLabs Live reported an error.";
      return { errorMessage: msg };
    }
    return {};
  }

  // Deepgram Voice Agent WebSocket
  if (provider === "deepgram") {
    if (type === "Welcome" || type === "SettingsApplied") {
      return { connected: true };
    }
    if (type === "UserStartedSpeaking") {
      return { interruptAudio: true };
    }
    if (type === "FunctionCallRequest") {
      const list = Array.isArray(record.functions) ? record.functions : [];
      for (const item of list) {
        const fn = asRecord(item);
        if (!fn || fn.name !== "commit_reply") continue;
        const commitText = textFromArguments(fn.arguments);
        if (commitText) {
          return {
            commitText,
            callId: typeof fn.id === "string" ? fn.id : undefined,
          };
        }
      }
      // Single-function legacy shape fallback
      if (record.function_name === "commit_reply") {
        const commitText = textFromArguments(record.input);
        if (commitText) {
          return {
            commitText,
            callId:
              typeof record.function_call_id === "string" ? record.function_call_id : undefined,
          };
        }
      }
      return {};
    }
    if (type === "Error" || type === "error") {
      const msg =
        (typeof record.description === "string" && record.description.trim()) ||
        (typeof record.message === "string" && record.message.trim()) ||
        "Deepgram Voice reported an error.";
      return { errorMessage: msg };
    }
    return {};
  }

  // Ultravox Live WebSocket (`serverWebSocket` medium)
  if (provider === "ultravox") {
    if (type === "call_started") {
      return { connected: true };
    }
    if (type === "playback_clear_buffer") {
      return { interruptAudio: true };
    }
    if (type === "client_tool_invocation" && record.toolName === "commit_reply") {
      const commitText = textFromArguments(record.parameters);
      if (commitText) {
        return {
          commitText,
          callId: typeof record.invocationId === "string" ? record.invocationId : undefined,
        };
      }
    }
    if (type === "error") {
      const msg =
        (typeof record.message === "string" && record.message.trim()) ||
        "Ultravox Live reported an error.";
      return { errorMessage: msg };
    }
    return {};
  }

  // OpenAI Realtime (`oai-events` DataChannel) & xAI Grok Voice (`wss://api.x.ai/v1/realtime`)
  if (type === "session.updated") {
    return { sessionUpdated: true };
  }
  if (type === "response.output_audio.delta" || type === "response.audio.delta") {
    const delta = typeof record.delta === "string" ? record.delta : undefined;
    return delta ? { audioBase64: delta } : {};
  }
  if (type === "input_audio_buffer.speech_started") {
    return { interruptAudio: true };
  }
  if (type === "response.function_call_arguments.done") {
    if (record.name !== undefined && record.name !== "commit_reply") return {};
    const commitText = textFromArguments(record.arguments);
    return commitText ? { commitText } : {};
  }
  if (type === "response.done") {
    const response = asRecord(record.response);
    const output = Array.isArray(response?.output) ? response.output : [];
    for (const item of output) {
      const entry = asRecord(item);
      if (entry?.type === "function_call" && entry.name === "commit_reply") {
        const commitText = textFromArguments(entry.arguments);
        if (commitText) return { commitText };
      }
    }
  }
  if (type === "error") {
    const errObj = asRecord(record.error);
    const msg =
      (typeof errObj?.message === "string" && errObj.message.trim()) ||
      `${provider === "xai" ? "xAI Grok Voice" : "OpenAI Live"} reported an error.`;
    return { errorMessage: msg };
  }
  return {};
}

export function buildCommitToolAck(provider: string, callId: string): string | null {
  if (!callId) return null;
  if (isGeminiProvider(provider)) {
    return JSON.stringify({
      event_type: "function_result",
      call_id: callId,
      name: "commit_reply",
      is_error: false,
      result: { sent: true },
    });
  }
  if (provider === "elevenlabs") {
    return JSON.stringify({
      type: "client_tool_result",
      tool_call_id: callId,
      result: "Message sent to the chat.",
      is_error: false,
    });
  }
  if (provider === "deepgram") {
    return JSON.stringify({
      type: "FunctionCallResponse",
      id: callId,
      name: "commit_reply",
      content: JSON.stringify({ sent: true }),
    });
  }
  if (provider === "ultravox") {
    return JSON.stringify({
      type: "client_tool_result",
      invocationId: callId,
      result: "Message sent to the chat.",
    });
  }
  return null;
}

export function parseProviderError(body: string): { code?: string; message: string } {
  try {
    const value = JSON.parse(body) as unknown;
    const record = asRecord(value);
    const err = asRecord(record?.error);
    if (err) {
      const code =
        typeof err.code === "string"
          ? err.code
          : typeof err.status === "string"
            ? err.status
            : undefined;
      if (typeof err.message === "string" && err.message.trim()) {
        return { code, message: err.message.trim() };
      }
    }
  } catch {
    // Fall back to trimmed body snippet.
  }
  return { message: body.trim().slice(0, 200) || "Unexpected upstream error." };
}

function isQuotaError(code: string | undefined): boolean {
  return (
    code === "insufficient_quota" ||
    code === "credit_balance_exhausted" ||
    code === "RESOURCE_EXHAUSTED"
  );
}

function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToPcm16Buffer(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function pcm16BytesToFloat32(buffer: ArrayBuffer): Float32Array<ArrayBuffer> {
  const view = new DataView(buffer);
  const sampleCount = Math.floor(buffer.byteLength / 2);
  const out = new Float32Array(new ArrayBuffer(sampleCount * 4));
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

async function exchangeWebRtcSdp(
  session: RealtimeSession,
  offerSdp: string,
  signal: AbortSignal,
): Promise<string> {
  const isGemini = isGeminiProvider(session.provider);
  const label = isGemini ? "Gemini" : "OpenAI";
  let backedOff = false;

  for (;;) {
    const response = await fetch(session.webrtc_url, {
      method: "POST",
      headers: isGemini
        ? {
            "x-goog-api-key": session.client_secret,
            "Content-Type": "application/json",
          }
        : {
            Authorization: `Bearer ${session.client_secret}`,
            "Content-Type": "application/sdp",
          },
      body: isGemini ? JSON.stringify({ offer_sdp: offerSdp }) : offerSdp,
      signal,
    });

    const body = await response.text();
    if (response.ok) {
      if (!isGemini) return body;
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        throw new Error("Gemini returned a non-JSON WebRTC answer.");
      }
      const record = asRecord(parsed);
      const answerSdp = typeof record?.answer_sdp === "string" ? record.answer_sdp : "";
      if (!answerSdp) {
        throw new Error("Gemini WebRTC response was missing answer_sdp.");
      }
      return answerSdp;
    }

    const { code, message } = parseProviderError(body);
    if (response.status === 429 && !isQuotaError(code) && !backedOff) {
      backedOff = true;
      await new Promise((resolve) => window.setTimeout(resolve, 1500));
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      continue;
    }
    throw new Error(`${label} (${response.status}): ${message}`);
  }
}

export interface RealtimeCallHandle {
  stop: () => void;
}

export interface StartRealtimeVoiceCallOptions {
  provider: string;
  agent?: string;
  context?: string;
  onConnected?: () => void;
  onCommit: (text: string) => void;
  onError: (message: string) => void;
  onEnded: () => void;
}

/**
 * Open a live voice-agent call over WebRTC (OpenAI Live, Gemini Live, Gemini Live Duplex) or
 * WebSocket PCM16 (ElevenLabs Live, xAI Grok Voice, Deepgram Voice, Ultravox Live).
 */
export function startRealtimeVoiceCall(options: StartRealtimeVoiceCallOptions): RealtimeCallHandle {
  const controller = new AbortController();
  let stopped = false;
  let cleanupFns: Array<() => void> = [];

  const registerCleanup = (fn: () => void) => {
    cleanupFns.push(fn);
  };

  const teardown = () => {
    const fns = cleanupFns;
    cleanupFns = [];
    for (let i = fns.length - 1; i >= 0; i -= 1) {
      try {
        fns[i]();
      } catch {
        // Ignore teardown errors.
      }
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    controller.abort();
    teardown();
  };

  const finishCommit = (text: string) => {
    if (stopped) return;
    stopped = true;
    options.onCommit(text);
    teardown();
    options.onEnded();
  };

  const finishError = (message: string) => {
    if (stopped) return;
    stopped = true;
    teardown();
    options.onError(message);
  };

  const finishEnded = () => {
    if (stopped) return;
    stopped = true;
    teardown();
    options.onEnded();
  };

  const openWebRtcCall = async (session: RealtimeSession, stream: MediaStream) => {
    const isGemini = isGeminiProvider(session.provider);
    const isDuplex = session.provider === "gemini-duplex";
    const peer = new RTCPeerConnection();
    let dc: RTCDataChannel | null = null;
    registerCleanup(() => {
      if (isGemini && dc?.readyState === "open") {
        try {
          dc.send(GEMINI_COMPLETE_EVENT);
        } catch {
          // Ignore teardown send errors.
        }
      }
      dc = null;
      peer.close();
    });

    for (const track of stream.getTracks()) {
      peer.addTrack(track, stream);
    }
    if (isGemini && typeof peer.addTransceiver === "function") {
      peer.addTransceiver("video", { direction: "recvonly" });
    }

    const audio = document.createElement("audio");
    audio.autoplay = true;
    audio.setAttribute("playsinline", "");
    audio.style.display = "none";
    document.body?.appendChild(audio);
    registerCleanup(() => {
      audio.pause();
      audio.srcObject = null;
      audio.remove();
    });

    const remoteTracks: MediaStreamTrack[] = [];
    peer.ontrack = (event) => {
      if (stopped) return;
      const incomingStream = event.streams[0];
      if (incomingStream) {
        audio.srcObject = incomingStream;
      } else if (event.track) {
        if (!remoteTracks.includes(event.track)) remoteTracks.push(event.track);
        audio.srcObject = new MediaStream(remoteTracks);
      }
      void audio.play().catch(() => {});
    };

    peer.onconnectionstatechange = () => {
      if (stopped) return;
      if (peer.connectionState === "failed") {
        finishError(
          `${isGemini ? "Gemini Live" : "OpenAI Live"} connection failed. Please try again.`,
        );
      } else if (peer.connectionState === "closed") {
        finishEnded();
      }
    };

    let greeted = false;
    const sendGreeting = (channel: RTCDataChannel) => {
      if (greeted || stopped || isDuplex || channel.readyState !== "open") return;
      greeted = true;
      try {
        channel.send(isGemini ? GEMINI_GREETING_EVENT : OPENAI_RESPONSE_CREATE);
      } catch {
        // Ignore send failures during close race.
      }
    };

    const bindChannel = (channel: RTCDataChannel) => {
      dc = channel;
      channel.onopen = () => {
        if (stopped) return;
        options.onConnected?.();
        if (!isGemini) {
          sendGreeting(channel);
        }
      };
      channel.onmessage = (event) => {
        if (stopped || typeof event.data !== "string") return;
        const parsed = parseLiveDataChannelEvent(session.provider, event.data);
        if (parsed.connected && isGemini) {
          sendGreeting(channel);
          return;
        }
        if (parsed.commitText) {
          const ack = parsed.callId ? buildCommitToolAck(session.provider, parsed.callId) : null;
          if (ack && channel.readyState === "open") {
            try {
              channel.send(ack);
            } catch {
              // Best-effort ack before teardown.
            }
          }
          finishCommit(parsed.commitText);
          return;
        }
        if (parsed.errorMessage) {
          finishError(parsed.errorMessage);
          return;
        }
        if (parsed.ended) {
          finishEnded();
        }
      };
      channel.onclose = () => {
        finishEnded();
      };
    };

    const channel = peer.createDataChannel(isGemini ? "events" : "oai-events");
    bindChannel(channel);
    if (isGemini) {
      peer.ondatachannel = (event) => {
        if (!stopped && (!event.channel.label || event.channel.label === "events")) {
          bindChannel(event.channel);
        }
      };
    }

    const offer = await peer.createOffer();
    if (!offer.sdp) throw new Error("The browser could not build a WebRTC offer.");
    await peer.setLocalDescription(offer);
    const localSdp = peer.localDescription?.sdp ?? offer.sdp;

    const answerSdp = await exchangeWebRtcSdp(session, localSdp, controller.signal);
    if (stopped) return;

    await peer.setRemoteDescription({ type: "answer", sdp: answerSdp });
  };

  const openWebSocketCall = async (session: RealtimeSession, stream: MediaStream) => {
    const inputRate = session.input_sample_rate ?? 16_000;
    let outputRate = session.output_sample_rate ?? 24_000;
    const provider = session.provider;

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("This browser does not support Web Audio.");
    }
    const audioCtx = new AudioCtx();
    registerCleanup(() => {
      void audioCtx.close().catch(() => {});
    });
    if (audioCtx.state === "suspended") {
      await audioCtx.resume().catch(() => {});
    }
    if (stopped) return;

    // Echo-safe playback routing through MediaStreamDestination -> <audio> so Chromium/Safari
    // include the agent's voice in hardware AEC reference cancellation.
    const playbackGain = audioCtx.createGain();
    playbackGain.gain.value = 1;
    let playbackConnected = false;
    if (typeof audioCtx.createMediaStreamDestination === "function") {
      try {
        const dest = audioCtx.createMediaStreamDestination();
        playbackGain.connect(dest);
        const audio = document.createElement("audio");
        audio.autoplay = true;
        audio.setAttribute("playsinline", "");
        audio.style.display = "none";
        audio.srcObject = dest.stream;
        document.body?.appendChild(audio);
        registerCleanup(() => {
          audio.pause();
          audio.srcObject = null;
          audio.remove();
        });
        await audio.play();
        playbackConnected = true;
      } catch {
        try {
          playbackGain.disconnect();
        } catch {
          // ignore
        }
      }
    }
    if (!playbackConnected) {
      playbackGain.connect(audioCtx.destination);
    }

    const activeSources = new Set<AudioBufferSourceNode>();
    let nextPlayAt = 0;

    const clearPlayback = () => {
      for (const source of activeSources) {
        try {
          source.stop();
        } catch {
          // ignore
        }
      }
      activeSources.clear();
      nextPlayAt = 0;
    };
    registerCleanup(clearPlayback);

    const schedulePcm16 = (buffer: ArrayBuffer) => {
      if (stopped || buffer.byteLength < 2) return;
      const samples = pcm16BytesToFloat32(buffer);
      if (samples.length === 0) return;
      const audioBuf = audioCtx.createBuffer(1, samples.length, outputRate);
      audioBuf.copyToChannel(samples, 0);
      const source = audioCtx.createBufferSource();
      source.buffer = audioBuf;
      source.connect(playbackGain);
      const now = audioCtx.currentTime;
      const startAt = Math.max(now + 0.02, nextPlayAt);
      nextPlayAt = startAt + audioBuf.duration;
      activeSources.add(source);
      source.onended = () => {
        activeSources.delete(source);
      };
      source.start(startAt);
    };

    const ws =
      session.ws_protocols.length > 0
        ? new WebSocket(session.ws_url, session.ws_protocols)
        : new WebSocket(session.ws_url);
    ws.binaryType = "arraybuffer";
    registerCleanup(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "ended");
      }
    });

    // Queue deferred xAI `response.create` until `session.updated` arrives (or a short fallback).
    let pendingAfterSessionUpdate: Record<string, unknown>[] = [];
    let deferredTimer: number | null = null;
    registerCleanup(() => {
      if (deferredTimer !== null) {
        window.clearTimeout(deferredTimer);
        deferredTimer = null;
      }
    });
    const flushDeferredEvents = () => {
      if (deferredTimer !== null) {
        window.clearTimeout(deferredTimer);
        deferredTimer = null;
      }
      if (stopped || ws.readyState !== WebSocket.OPEN || pendingAfterSessionUpdate.length === 0) {
        return;
      }
      const toSend = pendingAfterSessionUpdate;
      pendingAfterSessionUpdate = [];
      for (const ev of toSend) {
        ws.send(JSON.stringify(ev));
      }
    };

    // Resampled microphone PCM16 capture (32ms chunks @ inputRate).
    const resampler = new StreamingPcmResampler(inputRate);
    const chunkSamples = Math.round(inputRate * 0.04); // 40ms frames
    let pendingSamples: number[] = [];

    const emitPcmFrame = (pcm: Int16Array) => {
      if (stopped || ws.readyState !== WebSocket.OPEN || pcm.length === 0) return;
      if (provider === "xai") {
        ws.send(
          JSON.stringify({
            type: "input_audio_buffer.append",
            audio: int16ToBase64(pcm),
          }),
        );
      } else if (provider === "elevenlabs") {
        ws.send(JSON.stringify({ user_audio_chunk: int16ToBase64(pcm) }));
      } else {
        // Deepgram & Ultravox accept raw binary little-endian PCM16 frames directly.
        const copy = new Uint8Array(new ArrayBuffer(pcm.byteLength));
        copy.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
        ws.send(copy.buffer);
      }
    };

    const handleCaptureSamples = (input: Float32Array) => {
      if (stopped || ws.readyState !== WebSocket.OPEN) return;
      const { pcm } = resampler.process(input, audioCtx.sampleRate);
      for (let i = 0; i < pcm.length; i += 1) {
        pendingSamples.push(pcm[i]);
      }
      while (pendingSamples.length >= chunkSamples) {
        const frame = new Int16Array(pendingSamples.slice(0, chunkSamples));
        pendingSamples = pendingSamples.slice(chunkSamples);
        emitPcmFrame(frame);
      }
    };

    const micSource = audioCtx.createMediaStreamSource(stream);
    const lowpass = audioCtx.createBiquadFilter();
    lowpass.type = "lowpass";
    lowpass.frequency.value = Math.min(7200, Math.floor(inputRate * 0.45));
    lowpass.Q.value = 0.707;
    const silent = audioCtx.createGain();
    silent.gain.value = 0;
    micSource.connect(lowpass);

    if (audioCtx.audioWorklet) {
      const blob = new Blob([PCM_CAPTURE_WORKLET], { type: "application/javascript" });
      const workletUrl = URL.createObjectURL(blob);
      registerCleanup(() => URL.revokeObjectURL(workletUrl));
      await audioCtx.audioWorklet.addModule(workletUrl);
      if (stopped) return;
      const workletNode = new AudioWorkletNode(audioCtx, "adi-voice-pcm-capture");
      workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (event.data instanceof Float32Array) {
          handleCaptureSamples(event.data);
        }
      };
      lowpass.connect(workletNode);
      workletNode.connect(silent);
      silent.connect(audioCtx.destination);
      registerCleanup(() => {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      });
    } else {
      const processor = audioCtx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (event) => {
        handleCaptureSamples(event.inputBuffer.getChannelData(0));
      };
      lowpass.connect(processor);
      processor.connect(silent);
      silent.connect(audioCtx.destination);
      registerCleanup(() => {
        processor.onaudioprocess = null;
        processor.disconnect();
      });
    }

    let opened = false;
    ws.onopen = () => {
      if (stopped) return;
      opened = true;
      options.onConnected?.();
      if (provider === "xai" && session.initial_events.length > 1) {
        ws.send(JSON.stringify(session.initial_events[0]));
        pendingAfterSessionUpdate = session.initial_events.slice(1);
        deferredTimer = window.setTimeout(flushDeferredEvents, 600);
      } else {
        for (const ev of session.initial_events) {
          ws.send(JSON.stringify(ev));
        }
      }
    };

    ws.onmessage = (event) => {
      if (stopped) return;
      if (event.data instanceof ArrayBuffer) {
        schedulePcm16(event.data);
        return;
      }
      if (typeof event.data !== "string") return;
      const parsed = parseLiveDataChannelEvent(provider, event.data);
      if (parsed.outputSampleRate) {
        outputRate = parsed.outputSampleRate;
      }
      if (parsed.sessionUpdated) {
        flushDeferredEvents();
      }
      if (parsed.pongEventId !== undefined && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "pong", event_id: parsed.pongEventId }));
      }
      if (parsed.interruptAudio) {
        clearPlayback();
      }
      if (parsed.audioBase64) {
        schedulePcm16(base64ToPcm16Buffer(parsed.audioBase64));
      }
      if (parsed.commitText) {
        const ack = parsed.callId ? buildCommitToolAck(provider, parsed.callId) : null;
        if (ack && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(ack);
          } catch {
            // Best-effort ack before teardown.
          }
        }
        finishCommit(parsed.commitText);
        return;
      }
      if (parsed.errorMessage) {
        finishError(parsed.errorMessage);
        return;
      }
      if (parsed.ended) {
        finishEnded();
      }
    };

    ws.onerror = () => {
      if (stopped) return;
      if (!opened) {
        finishError(`Could not connect to ${provider} live voice.`);
      }
    };

    ws.onclose = (event) => {
      if (stopped) return;
      if (!opened) {
        finishError(event.reason || `Live voice socket closed (${event.code}).`);
      } else if (event.code !== 1000 && event.reason) {
        finishError(event.reason);
      } else {
        finishEnded();
      }
    };
  };

  void (async () => {
    try {
      const session = await createRealtimeSession(
        {
          provider: options.provider,
          agent: options.agent,
          context: options.context,
        },
        controller.signal,
      );
      if (stopped) return;

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (stopped) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      registerCleanup(() => {
        for (const track of stream.getTracks()) track.stop();
      });

      if (session.transport === "websocket") {
        await openWebSocketCall(session, stream);
      } else {
        await openWebRtcCall(session, stream);
      }
      if (stopped) {
        teardown();
      }
    } catch (cause) {
      teardown();
      if (stopped) return;
      stopped = true;
      if (cause instanceof DOMException && cause.name === "NotAllowedError") {
        options.onError("Allow microphone access in your browser’s site settings.");
      } else {
        options.onError(
          cause instanceof Error && cause.message
            ? cause.message
            : "Could not start the live voice session.",
        );
      }
    }
  })();

  return { stop };
}
