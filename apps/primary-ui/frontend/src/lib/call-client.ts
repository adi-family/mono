import { StreamingPcmResampler, VoiceActivityGate, applyInt16FadeOut } from "./call-audio";
import {
  CALL_BUFFER_PRESETS,
  PeerAudioJitterBuffer,
  PendingDecodeSlot,
  VisualPlayoutQueue,
  aggregateBufferStats,
  type AudioPlayoutAction,
  type CallBufferMode,
  type CallBufferStats,
} from "./call-buffer";
import {
  AUDIO_RATE_16K_FLAG,
  AUDIO_SAMPLE_RATE,
  IMAGE_FORMAT_JPEG,
  IMAGE_FORMAT_WEBP,
  MEDIA_KIND_AUDIO,
  MEDIA_KIND_SCREEN,
  MEDIA_KIND_VIDEO,
  callWsUrl,
  imageMimeFromFlag,
  int16BytesToFloat32,
  packOutboundMediaFrame,
  unpackInboundMediaFrame,
  type CallPeerInfo,
} from "./call-protocol";
import { AdaptiveVideoController, ScreenChangeDetector, WorkerTicker } from "./call-visual";

export interface DecodedVisualFrame {
  kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN;
  senderSlot: number;
  bitmap: ImageBitmap;
}

export interface CallSnapshot {
  status: "connecting" | "connected" | "reconnecting" | "error";
  self: CallPeerInfo | null;
  participants: CallPeerInfo[];
  muted: boolean;
  deafened: boolean;
  video: boolean;
  screen: boolean;
  speaking: boolean;
  localVideoStream: MediaStream | null;
  localScreenStream: MediaStream | null;
  error: string | null;
  micNotice: string | null;
  bufferMode: CallBufferMode;
  bufferStats: CallBufferStats;
}

interface PeerPlaybackState {
  buffer: PeerAudioJitterBuffer;
  activeSources: Set<AudioBufferSourceNode>;
}

interface RawVisualFrame {
  flags: number;
  payload: Uint8Array<ArrayBuffer>;
}

interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
}

type ExtendedDisplayMediaOptions = DisplayMediaStreamOptions & {
  selfBrowserSurface?: "include" | "exclude";
  surfaceSwitching?: "include" | "exclude";
  systemAudio?: "include" | "exclude";
};

const PCM_CHUNK_SAMPLES = 512; // 32ms @ 16kHz (~32 KB/s)

// Keep visual backpressure ceilings strictly below audio so video/screen never starve voice.
const AUDIO_MAX_BUFFERED = 256 * 1024;
const AUDIO_OUTBOUND_QUEUE_MAX = 12; // ~384ms max outbound voice burst buffer

const VIDEO_TICK_MS = 75; // ~13 fps upper bound, paced by AdaptiveVideoController
const VIDEO_MAX_BUFFERED = 96 * 1024;
const VIDEO_QUEUE_MAX_FRAMES = 4;
const VIDEO_MIN_SPACING_MS = 55;

const SCREEN_FPS = 6;
const SCREEN_MAX_BUFFERED = 160 * 1024;
const SCREEN_QUEUE_MAX_FRAMES = 2;
const SCREEN_MIN_SPACING_MS = 80;
const SCREEN_DIFF_WIDTH = 64;
const SCREEN_DIFF_HEIGHT = 36;

const PLAYOUT_TICK_MS = 30;
const STATS_EMIT_INTERVAL_MS = 400;
const MAX_RECONNECT_ATTEMPTS = 10;

const WORKLET_CODE = `
class AdiPcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length) {
      this.port.postMessage(input[0].slice());
    }
    return true;
  }
}
registerProcessor("adi-pcm-capture", AdiPcmCapture);
`;

let cachedWebpSupport: boolean | null = null;
function supportsWebpEncode(): boolean {
  if (cachedWebpSupport !== null) return cachedWebpSupport;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 2;
    canvas.height = 2;
    cachedWebpSupport = canvas.toDataURL("image/webp").startsWith("data:image/webp");
  } catch {
    cachedWebpSupport = false;
  }
  return cachedWebpSupport;
}

/**
 * Browser media engine for server-relayed ADI calls:
 * - Single WebSocket connection per call with exponential-backoff auto-reconnect
 * - Anti-aliased streaming PCM16 capture with VAD/DTX silence gating and optional screen audio mixing
 * - Echo-safe `<audio>` AEC output routing + dynamics limiter + adaptive per-peer jitter buffers
 * - Background-tab-safe Web Worker timers, adaptive camera quality, and static-frame screen diffing
 */
export class CallClient {
  private ws: WebSocket | null = null;
  private closed = false;
  private roomKey = "";
  private displayName: string | undefined;
  private pendingInitialVideo = false;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;

  private audioCtx: AudioContext | null = null;
  private playbackLimiter: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;
  private audioOutputDest: MediaStreamAudioDestinationNode | null = null;
  private audioOutputEl: HTMLAudioElement | null = null;

  private captureBus: GainNode | null = null;
  private captureFilter: BiquadFilterNode | null = null;
  private captureNode: AudioNode | null = null;
  private captureSilentSink: GainNode | null = null;
  private workletUrl: string | null = null;

  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micGain: GainNode | null = null;
  private micRecovering = false;

  private screenAudioSource: MediaStreamAudioSourceNode | null = null;
  private screenAudioGain: GainNode | null = null;

  private resampler = new StreamingPcmResampler(AUDIO_SAMPLE_RATE);
  private voiceGate = new VoiceActivityGate();
  private pcmPending: number[] = [];
  private outboundAudioQueue: Uint8Array<ArrayBuffer>[] = [];

  private bufferMode: CallBufferMode = "auto";
  private peerPlayback = new Map<number, PeerPlaybackState>();
  private decodeSlots = new Map<string, PendingDecodeSlot<RawVisualFrame>>();
  private visualQueues = new Map<string, VisualPlayoutQueue<DecodedVisualFrame>>();

  private ticker: WorkerTicker | null = null;
  private playoutTimerId: number | null = null;
  private lastStatsEmitAt = 0;

  private videoStream: MediaStream | null = null;
  private videoTimerId: number | null = null;
  private videoBusy = false;
  private videoEl: HTMLVideoElement | null = null;
  private videoCanvas: HTMLCanvasElement | null = null;
  private videoController = new AdaptiveVideoController();

  private screenStream: MediaStream | null = null;
  private screenTimerId: number | null = null;
  private screenBusy = false;
  private screenEl: HTMLVideoElement | null = null;
  private screenCanvas: HTMLCanvasElement | null = null;
  private screenDiffCanvas: HTMLCanvasElement | null = null;
  private screenDetector = new ScreenChangeDetector();

  private wakeLock: WakeLockSentinelLike | null = null;
  private onOnlineBound: (() => void) | null = null;
  private onVisibilityChangeBound: (() => void) | null = null;
  private onDeviceChangeBound: (() => void) | null = null;

  private snapshot: CallSnapshot = {
    status: "connecting",
    self: null,
    participants: [],
    muted: false,
    deafened: false,
    video: false,
    screen: false,
    speaking: false,
    localVideoStream: null,
    localScreenStream: null,
    error: null,
    micNotice: null,
    bufferMode: "auto",
    bufferStats: aggregateBufferStats("auto", []),
  };

  private readonly onSnapshot: (snapshot: CallSnapshot) => void;
  private readonly onVisualFrame: (frame: DecodedVisualFrame) => void;

  constructor(
    onSnapshot: (snapshot: CallSnapshot) => void,
    onVisualFrame: (frame: DecodedVisualFrame) => void,
  ) {
    this.onSnapshot = onSnapshot;
    this.onVisualFrame = onVisualFrame;
  }

  private emit(patch: Partial<CallSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.onSnapshot(this.snapshot);
  }

  private sendControl(payload: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private pushState() {
    this.sendControl({
      type: "state",
      muted: this.snapshot.muted,
      video: this.snapshot.video,
      screen: this.snapshot.screen,
      speaking: this.snapshot.speaking && !this.snapshot.muted,
    });
  }

  async connect(
    roomKey: string,
    options?: { displayName?: string; withVideo?: boolean; bufferMode?: CallBufferMode },
  ) {
    this.closed = false;
    this.roomKey = roomKey;
    this.displayName = options?.displayName;
    this.pendingInitialVideo = Boolean(options?.withVideo);
    this.reconnectAttempt = 0;

    if (options?.bufferMode) {
      this.bufferMode = options.bufferMode;
    }
    this.emit({
      status: "connecting",
      error: null,
      micNotice: null,
      bufferMode: this.bufferMode,
      bufferStats: aggregateBufferStats(this.bufferMode, []),
    });

    this.installLifecycleListeners();

    // Initialize Web Audio inside the user gesture call stack so playback & AEC aren't blocked.
    await this.ensureAudioContext();
    await this.startMicrophone();
    this.startPlayoutLoop();
    void this.acquireWakeLock();

    this.openSocket();
  }

  /** Manually trigger a reconnect if auto-reconnect exhausted its retry budget. */
  reconnect() {
    if (this.closed || !this.roomKey) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    this.emit({ status: "connecting", error: null });
    this.openSocket();
  }

  private openSocket() {
    if (this.closed || !this.roomKey) return;
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close(1000, "reconnect");
      } catch {
        /* ignore */
      }
    }

    const url = callWsUrl(this.roomKey, this.displayName);
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.closed || this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.pushState();
      this.flushOutboundAudioQueue();
      if (this.snapshot.screen) {
        this.screenDetector.forceRefresh();
      }
      if (this.pendingInitialVideo) {
        this.pendingInitialVideo = false;
        void this.setVideo(true);
      }
    });

    ws.addEventListener("message", (event) => {
      if (this.closed || this.ws !== ws) return;
      if (typeof event.data === "string") {
        this.handleControlMessage(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        this.handleBinaryFrame(event.data);
      }
    });

    ws.addEventListener("error", () => {
      if (this.closed || this.ws !== ws) return;
      // Let `close` handle reconnect scheduling; avoid flipping straight to fatal error.
    });

    ws.addEventListener("close", () => {
      if (this.closed || this.ws !== ws) return;
      this.ws = null;
      this.cleanupAllRemotePeers();
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect() {
    if (this.closed) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      this.emit({
        status: "error",
        participants: [],
        error: "Call disconnected — click Reconnect to rejoin.",
        bufferStats: this.computeBufferStats(),
      });
      return;
    }

    this.reconnectAttempt += 1;
    const baseDelay = Math.min(10_000, 1000 * 2 ** (this.reconnectAttempt - 1));
    const jitter = Math.round(Math.random() * 400);
    const delayMs = baseDelay + jitter;

    this.emit({
      status: "reconnecting",
      participants: [],
      error: null,
      bufferStats: this.computeBufferStats(),
    });

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closed) {
        this.openSocket();
      }
    }, delayMs);
  }

  private installLifecycleListeners() {
    if (!this.onOnlineBound) {
      this.onOnlineBound = () => {
        if (this.closed) return;
        if (this.snapshot.status === "reconnecting" || this.snapshot.status === "error") {
          this.reconnect();
        }
      };
      window.addEventListener("online", this.onOnlineBound);
    }

    if (!this.onVisibilityChangeBound) {
      this.onVisibilityChangeBound = () => {
        if (this.closed) return;
        if (document.visibilityState === "visible") {
          void this.acquireWakeLock();
          if (this.audioCtx?.state === "suspended") {
            void this.audioCtx.resume().catch(() => {});
          }
          if (this.audioOutputEl?.paused && this.audioOutputEl.srcObject) {
            void this.audioOutputEl.play().catch(() => {});
          }
        }
      };
      document.addEventListener("visibilitychange", this.onVisibilityChangeBound);
    }

    if (!this.onDeviceChangeBound && navigator.mediaDevices?.addEventListener) {
      this.onDeviceChangeBound = () => {
        if (this.closed || this.micRecovering) return;
        const activeMicTrack = this.micStream?.getAudioTracks()[0];
        if (activeMicTrack && activeMicTrack.readyState === "ended") {
          void this.recoverMicrophone();
        }
      };
      navigator.mediaDevices.addEventListener("devicechange", this.onDeviceChangeBound);
    }
  }

  private removeLifecycleListeners() {
    if (this.onOnlineBound) {
      window.removeEventListener("online", this.onOnlineBound);
      this.onOnlineBound = null;
    }
    if (this.onVisibilityChangeBound) {
      document.removeEventListener("visibilitychange", this.onVisibilityChangeBound);
      this.onVisibilityChangeBound = null;
    }
    if (this.onDeviceChangeBound && navigator.mediaDevices?.removeEventListener) {
      navigator.mediaDevices.removeEventListener("devicechange", this.onDeviceChangeBound);
      this.onDeviceChangeBound = null;
    }
  }

  private async acquireWakeLock() {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock || this.closed || (this.wakeLock && !this.wakeLock.released)) return;
    try {
      this.wakeLock = await nav.wakeLock.request("screen");
    } catch {
      /* Wake lock unavailable or denied — non-fatal */
    }
  }

  private releaseWakeLock() {
    const lock = this.wakeLock;
    this.wakeLock = null;
    if (lock && !lock.released) {
      void lock.release().catch(() => {});
    }
  }

  private async ensureAudioContext() {
    if (!this.audioCtx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();

      // Dynamics limiter prevents clipping when multiple participants talk simultaneously.
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -10;
      limiter.knee.value = 12;
      limiter.ratio.value = 8;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.15;

      const gain = ctx.createGain();
      gain.gain.value = this.snapshot.deafened ? 0 : 1;

      limiter.connect(gain);

      this.audioCtx = ctx;
      this.playbackLimiter = limiter;
      this.masterGain = gain;

      // Route playback through a MediaStreamDestination -> <audio> element so Chromium/Safari
      // feed remote voices into the hardware Acoustic Echo Canceller (AEC) reference path.
      await this.attachEchoSafeOutput(ctx, gain);

      ctx.onstatechange = () => {
        if (!this.closed && ctx.state === "suspended") {
          void ctx.resume().catch(() => {});
        }
      };
    }

    if (this.audioCtx.state === "suspended") {
      await this.audioCtx.resume().catch(() => {});
    }
  }

  private async attachEchoSafeOutput(ctx: AudioContext, gain: GainNode) {
    if (typeof ctx.createMediaStreamDestination === "function" && typeof Audio !== "undefined") {
      try {
        const dest = ctx.createMediaStreamDestination();
        gain.connect(dest);
        const audioEl = new Audio();
        audioEl.autoplay = true;
        audioEl.setAttribute("playsinline", "");
        audioEl.srcObject = dest.stream;
        await audioEl.play();
        this.audioOutputDest = dest;
        this.audioOutputEl = audioEl;
        return;
      } catch {
        // Autoplay or MediaStreamDestination failed — fall back to direct AudioContext destination.
        try {
          gain.disconnect();
        } catch {
          /* ignore */
        }
      }
    }
    gain.connect(ctx.destination);
  }

  private async ensureCaptureGraph(): Promise<GainNode | null> {
    await this.ensureAudioContext();
    const ctx = this.audioCtx;
    if (!ctx) return null;
    if (this.captureBus) return this.captureBus;

    const bus = ctx.createGain();
    bus.gain.value = 1;

    // Anti-aliasing low-pass filter below 8kHz Nyquist for 16kHz outbound PCM.
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = "lowpass";
    lowpass.frequency.value = 7200;
    lowpass.Q.value = 0.707;
    bus.connect(lowpass);

    const silent = ctx.createGain();
    silent.gain.value = 0;

    this.captureBus = bus;
    this.captureFilter = lowpass;
    this.captureSilentSink = silent;

    if (ctx.audioWorklet) {
      try {
        const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
        const url = URL.createObjectURL(blob);
        this.workletUrl = url;
        await ctx.audioWorklet.addModule(url);
        if (this.closed) return null;
        const node = new AudioWorkletNode(ctx, "adi-pcm-capture");
        node.port.onmessage = (event: MessageEvent<Float32Array>) => {
          if (event.data instanceof Float32Array) {
            this.handleCaptureSamples(event.data, ctx.sampleRate);
          }
        };
        lowpass.connect(node);
        node.connect(silent);
        silent.connect(ctx.destination);
        this.captureNode = node;
        return bus;
      } catch {
        // Fall through to ScriptProcessorNode.
      }
    }

    const processor = ctx.createScriptProcessor(2048, 1, 1);
    processor.onaudioprocess = (event) => {
      const channel = event.inputBuffer.getChannelData(0);
      this.handleCaptureSamples(channel, ctx.sampleRate);
    };
    lowpass.connect(processor);
    processor.connect(silent);
    silent.connect(ctx.destination);
    this.captureNode = processor;
    return bus;
  }

  private async startMicrophone() {
    if (!navigator.mediaDevices?.getUserMedia) {
      this.emit({
        muted: true,
        micNotice: "Microphone unavailable in this browser — joined in listen-only mode.",
      });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      if (this.closed) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.detachMicrophone();
      this.micStream = stream;
      const track = stream.getAudioTracks()[0];
      if (track) {
        track.enabled = !this.snapshot.muted;
        track.addEventListener("ended", () => {
          if (!this.closed && this.micStream === stream) {
            void this.recoverMicrophone();
          }
        });
      }

      const bus = await this.ensureCaptureGraph();
      const ctx = this.audioCtx;
      if (!ctx || !bus || this.closed) return;

      const source = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      gain.gain.value = this.snapshot.muted ? 0 : 1;
      source.connect(gain);
      gain.connect(bus);

      this.micSource = source;
      this.micGain = gain;
      this.emit({ micNotice: null });
    } catch {
      this.emit({
        muted: true,
        micNotice: "Microphone access denied — joined muted (you can still listen & share screen).",
      });
    }
  }

  private detachMicrophone() {
    try {
      this.micSource?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      this.micGain?.disconnect();
    } catch {
      /* ignore */
    }
    this.micSource = null;
    this.micGain = null;
    this.micStream?.getTracks().forEach((t) => t.stop());
    this.micStream = null;
  }

  private async recoverMicrophone() {
    if (this.closed || this.micRecovering) return;
    this.micRecovering = true;
    try {
      this.emit({ micNotice: "Audio device changed — reconnecting microphone…" });
      await this.startMicrophone();
    } finally {
      this.micRecovering = false;
    }
  }

  private async attachScreenAudio(stream: MediaStream) {
    this.detachScreenAudio();
    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) return;
    const bus = await this.ensureCaptureGraph();
    const ctx = this.audioCtx;
    if (!ctx || !bus || this.closed) return;
    try {
      const audioOnlyStream = new MediaStream(audioTracks);
      const source = ctx.createMediaStreamSource(audioOnlyStream);
      const gain = ctx.createGain();
      gain.gain.value = 0.85;
      source.connect(gain);
      gain.connect(bus);
      this.screenAudioSource = source;
      this.screenAudioGain = gain;
    } catch {
      /* ignore if browser denies connecting display audio track */
    }
  }

  private detachScreenAudio() {
    try {
      this.screenAudioSource?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      this.screenAudioGain?.disconnect();
    } catch {
      /* ignore */
    }
    this.screenAudioSource = null;
    this.screenAudioGain = null;
  }

  private handleCaptureSamples(samples: Float32Array, sampleRate: number) {
    const hasScreenAudio = this.screenAudioSource !== null;
    if (this.closed || (this.snapshot.muted && !hasScreenAudio)) {
      if (this.snapshot.speaking) {
        this.emit({ speaking: false });
        this.pushState();
      }
      this.voiceGate.reset();
      this.pcmPending = [];
      return;
    }

    const { pcm, rms } = this.resampler.process(samples, sampleRate);
    const nowMs = performance.now();
    const decision = this.voiceGate.evaluate(rms, nowMs, hasScreenAudio);

    const effectiveSpeaking = decision.speaking && !this.snapshot.muted;
    if (effectiveSpeaking !== this.snapshot.speaking) {
      this.emit({ speaking: effectiveSpeaking });
      this.pushState();
    }

    if (!decision.transmit) {
      this.pcmPending = [];
      return;
    }

    if (
      !this.ws ||
      this.ws.readyState === WebSocket.CLOSING ||
      this.ws.readyState === WebSocket.CLOSED
    ) {
      return;
    }

    for (let i = 0; i < pcm.length; i += 1) {
      this.pcmPending.push(pcm[i]);
    }

    while (this.pcmPending.length >= PCM_CHUNK_SAMPLES) {
      const chunk = new Int16Array(this.pcmPending.splice(0, PCM_CHUNK_SAMPLES));
      if (decision.fadeOut) {
        applyInt16FadeOut(chunk);
      }
      const payload = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const frame = packOutboundMediaFrame(MEDIA_KIND_AUDIO, AUDIO_RATE_16K_FLAG, payload);
      if (
        this.ws.readyState === WebSocket.OPEN &&
        this.outboundAudioQueue.length === 0 &&
        this.ws.bufferedAmount < AUDIO_MAX_BUFFERED
      ) {
        this.ws.send(frame);
      } else {
        if (this.outboundAudioQueue.length >= AUDIO_OUTBOUND_QUEUE_MAX) {
          this.outboundAudioQueue.shift();
        }
        this.outboundAudioQueue.push(frame);
      }
    }

    if (decision.fadeOut) {
      this.pcmPending = [];
    }
    this.flushOutboundAudioQueue();
  }

  private flushOutboundAudioQueue() {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
    while (this.outboundAudioQueue.length > 0 && this.ws.bufferedAmount < AUDIO_MAX_BUFFERED) {
      const next = this.outboundAudioQueue.shift();
      if (next) {
        this.ws.send(next);
      }
    }
  }

  private handleControlMessage(raw: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (msg.type) {
      case "welcome": {
        const self = (msg.self as CallPeerInfo | undefined) ?? null;
        const participants = Array.isArray(msg.participants)
          ? (msg.participants as CallPeerInfo[])
          : [];
        this.emit({ status: "connected", self, participants, error: null });
        this.pushState();
        break;
      }
      case "peer_joined": {
        const peer = msg.peer as CallPeerInfo | undefined;
        if (!peer) break;
        const participants = [
          ...this.snapshot.participants.filter((p) => p.slot !== peer.slot),
          peer,
        ];
        this.emit({ participants });
        // Send an immediate crisp screen frame so the new joiner doesn't wait for a change.
        if (this.snapshot.screen) {
          this.screenDetector.forceRefresh();
        }
        break;
      }
      case "peer_left": {
        const slot = typeof msg.slot === "number" ? msg.slot : -1;
        this.cleanupPeerMedia(slot);
        this.emit({
          participants: this.snapshot.participants.filter((p) => p.slot !== slot),
          bufferStats: this.computeBufferStats(),
        });
        break;
      }
      case "peer_state": {
        const slot = typeof msg.slot === "number" ? msg.slot : -1;
        this.emit({
          participants: this.snapshot.participants.map((p) =>
            p.slot === slot
              ? {
                  ...p,
                  name: typeof msg.name === "string" ? msg.name : p.name,
                  muted: typeof msg.muted === "boolean" ? msg.muted : p.muted,
                  video: typeof msg.video === "boolean" ? msg.video : p.video,
                  screen: typeof msg.screen === "boolean" ? msg.screen : p.screen,
                  speaking: typeof msg.speaking === "boolean" ? msg.speaking : p.speaking,
                }
              : p,
          ),
        });
        break;
      }
    }
  }

  private handleBinaryFrame(buffer: ArrayBuffer) {
    const frame = unpackInboundMediaFrame(buffer);
    if (!frame) return;

    if (frame.kind === MEDIA_KIND_AUDIO) {
      this.playRemoteAudio(frame.senderSlot, frame.payload);
      return;
    }

    if (frame.kind === MEDIA_KIND_VIDEO || frame.kind === MEDIA_KIND_SCREEN) {
      this.decodeRemoteVisual(frame.kind, frame.flags, frame.senderSlot, frame.payload);
    }
  }

  private ensureTicker(): WorkerTicker {
    if (!this.ticker) {
      this.ticker = new WorkerTicker();
    }
    return this.ticker;
  }

  private startPlayoutLoop() {
    if (this.playoutTimerId !== null) return;
    this.playoutTimerId = this.ensureTicker().start(PLAYOUT_TICK_MS, () => {
      this.runPlayoutTick();
    });
  }

  private stopPlayoutLoop() {
    if (this.playoutTimerId !== null) {
      this.ticker?.stop(this.playoutTimerId);
      this.playoutTimerId = null;
    }
  }

  private runPlayoutTick() {
    if (this.closed) return;

    this.flushOutboundAudioQueue();

    const ctx = this.audioCtx;
    if (ctx && !this.snapshot.deafened) {
      const nowSec = ctx.currentTime;
      for (const peer of this.peerPlayback.values()) {
        const actions = peer.buffer.tick(nowSec);
        if (actions.length > 0) {
          this.applyAudioActions(peer, actions);
        }
      }
    }

    const nowMs = performance.now();
    for (const queue of this.visualQueues.values()) {
      const ready = queue.popReady(nowMs);
      if (ready) {
        this.onVisualFrame(ready);
      }
    }

    const nextStats = this.computeBufferStats();
    const stateChanged = nextStats.state !== this.snapshot.bufferStats.state;
    if (stateChanged || nowMs - this.lastStatsEmitAt >= STATS_EMIT_INTERVAL_MS) {
      this.lastStatsEmitAt = nowMs;
      const prev = this.snapshot.bufferStats;
      if (
        stateChanged ||
        prev.bufferedMs !== nextStats.bufferedMs ||
        prev.targetMs !== nextStats.targetMs ||
        prev.jitterMs !== nextStats.jitterMs ||
        prev.underruns !== nextStats.underruns ||
        prev.bufferingPeers !== nextStats.bufferingPeers
      ) {
        this.emit({ bufferStats: nextStats });
      }
    }
  }

  private computeBufferStats(): CallBufferStats {
    const nowSec = this.audioCtx?.currentTime ?? 0;
    const telemetries = Array.from(this.peerPlayback.values()).map((peer) =>
      peer.buffer.telemetry(nowSec),
    );
    return aggregateBufferStats(this.bufferMode, telemetries);
  }

  private getOrCreatePeerPlayback(senderSlot: number): PeerPlaybackState {
    let peer = this.peerPlayback.get(senderSlot);
    if (!peer) {
      peer = {
        buffer: new PeerAudioJitterBuffer(this.bufferMode),
        activeSources: new Set(),
      };
      this.peerPlayback.set(senderSlot, peer);
    }
    return peer;
  }

  private stopPeerAudioSources(peer: PeerPlaybackState) {
    for (const src of peer.activeSources) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        /* already stopped */
      }
      try {
        src.disconnect();
      } catch {
        /* ignore */
      }
    }
    peer.activeSources.clear();
  }

  private cleanupPeerMedia(senderSlot: number) {
    const peer = this.peerPlayback.get(senderSlot);
    if (peer) {
      this.stopPeerAudioSources(peer);
      peer.buffer.reset();
      this.peerPlayback.delete(senderSlot);
    }
    for (const kind of [MEDIA_KIND_VIDEO, MEDIA_KIND_SCREEN] as const) {
      const key = `${kind}:${senderSlot}`;
      this.decodeSlots.get(key)?.clear();
      this.decodeSlots.delete(key);
      this.visualQueues.get(key)?.clear();
      this.visualQueues.delete(key);
    }
  }

  private cleanupAllRemotePeers() {
    for (const peer of this.peerPlayback.values()) {
      this.stopPeerAudioSources(peer);
      peer.buffer.reset();
    }
    this.peerPlayback.clear();
    for (const slot of this.decodeSlots.values()) {
      slot.clear();
    }
    this.decodeSlots.clear();
    for (const queue of this.visualQueues.values()) {
      queue.clear();
    }
    this.visualQueues.clear();
  }

  private applyAudioActions(peer: PeerPlaybackState, actions: AudioPlayoutAction[]) {
    const ctx = this.audioCtx;
    const sink = this.playbackLimiter ?? this.masterGain;
    if (!ctx || !sink) return;

    for (const action of actions) {
      if (action.type === "reset") {
        this.stopPeerAudioSources(peer);
        continue;
      }

      const audioBuffer = ctx.createBuffer(1, action.samples.length, action.sampleRate);
      audioBuffer.copyToChannel(action.samples as Float32Array<ArrayBuffer>, 0);

      const src = ctx.createBufferSource();
      src.buffer = audioBuffer;
      src.playbackRate.value = action.playbackRate;
      src.connect(sink);
      peer.activeSources.add(src);
      src.onended = () => {
        peer.activeSources.delete(src);
        try {
          src.disconnect();
        } catch {
          /* ignore */
        }
      };
      src.start(action.startAtSec);
    }
  }

  private playRemoteAudio(senderSlot: number, payload: Uint8Array) {
    if (this.snapshot.deafened || !this.audioCtx || !this.masterGain) return;
    if (this.audioCtx.state === "suspended") {
      void this.audioCtx.resume().catch(() => {});
    }
    const floats = int16BytesToFloat32(payload);
    if (floats.length === 0) return;

    const peer = this.getOrCreatePeerPlayback(senderSlot);
    const prevState = peer.buffer.telemetry(this.audioCtx.currentTime).state;
    const actions = peer.buffer.push(floats, AUDIO_SAMPLE_RATE, this.audioCtx.currentTime);
    if (actions.length > 0) {
      this.applyAudioActions(peer, actions);
    }
    const nextState = peer.buffer.telemetry(this.audioCtx.currentTime).state;
    if (nextState !== prevState) {
      this.lastStatsEmitAt = performance.now();
      this.emit({ bufferStats: this.computeBufferStats() });
    }
  }

  private decodeRemoteVisual(
    kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN,
    flags: number,
    senderSlot: number,
    payload: Uint8Array,
  ) {
    const decodeKey = `${kind}:${senderSlot}`;
    let slot = this.decodeSlots.get(decodeKey);
    if (!slot) {
      slot = new PendingDecodeSlot<RawVisualFrame>();
      this.decodeSlots.set(decodeKey, slot);
    }
    const copy = new Uint8Array(new ArrayBuffer(payload.byteLength));
    copy.set(payload);
    const immediate = slot.submit({ flags, payload: copy });
    if (immediate) {
      this.decodeNextVisual(decodeKey, kind, senderSlot, immediate);
    }
  }

  private decodeNextVisual(
    decodeKey: string,
    kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN,
    senderSlot: number,
    raw: RawVisualFrame,
  ) {
    const blob = new Blob([raw.payload], { type: imageMimeFromFlag(raw.flags) });
    void createImageBitmap(blob)
      .then((bitmap) => {
        if (this.closed) {
          bitmap.close();
          return;
        }
        let queue = this.visualQueues.get(decodeKey);
        if (!queue) {
          const isScreen = kind === MEDIA_KIND_SCREEN;
          queue = new VisualPlayoutQueue<DecodedVisualFrame>({
            maxFrames: isScreen ? SCREEN_QUEUE_MAX_FRAMES : VIDEO_QUEUE_MAX_FRAMES,
            minSpacingMs: isScreen ? SCREEN_MIN_SPACING_MS : VIDEO_MIN_SPACING_MS,
            dispose: (frame) => frame.bitmap.close(),
          });
          this.visualQueues.set(decodeKey, queue);
        }
        const peerAudioTarget =
          this.peerPlayback.get(senderSlot)?.buffer.getTargetMs() ??
          CALL_BUFFER_PRESETS[this.bufferMode].initialTargetMs;
        const visualDelayMs =
          kind === MEDIA_KIND_SCREEN
            ? Math.min(peerAudioTarget * 0.45, 90)
            : Math.min(Math.max(peerAudioTarget * 0.8, 40), 260);
        queue.enqueue({ kind, senderSlot, bitmap }, performance.now(), visualDelayMs);
      })
      .catch(() => {})
      .finally(() => {
        const slot = this.decodeSlots.get(decodeKey);
        if (!slot || this.closed) return;
        const pending = slot.finish();
        if (pending) {
          this.decodeNextVisual(decodeKey, kind, senderSlot, pending);
        }
      });
  }

  setBufferMode(mode: CallBufferMode) {
    this.bufferMode = mode;
    for (const peer of this.peerPlayback.values()) {
      peer.buffer.setMode(mode);
    }
    this.emit({
      bufferMode: mode,
      bufferStats: this.computeBufferStats(),
    });
  }

  setMuted(muted: boolean) {
    this.micStream?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
    if (this.micGain) {
      this.micGain.gain.value = muted ? 0 : 1;
    }
    this.emit({ muted, speaking: muted ? false : this.snapshot.speaking });
    this.pushState();
  }

  setDeafened(deafened: boolean) {
    if (this.masterGain) {
      this.masterGain.gain.value = deafened ? 0 : 1;
    }
    if (deafened) {
      for (const peer of this.peerPlayback.values()) {
        this.stopPeerAudioSources(peer);
        peer.buffer.reset();
      }
    }
    this.emit({ deafened, bufferStats: this.computeBufferStats() });
  }

  async setVideo(enabled: boolean) {
    if (!enabled) {
      this.stopVideo();
      this.emit({ video: false, localVideoStream: null });
      this.pushState();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      this.emit({ error: "Camera is unavailable in this browser." });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 360 },
          frameRate: { ideal: 15 },
        },
      });
      if (this.closed) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.stopVideo();
      this.videoStream = stream;
      this.videoController.reset();
      const track = stream.getVideoTracks()[0];
      if (track) {
        if ("contentHint" in track) {
          track.contentHint = "motion";
        }
        track.addEventListener("ended", () => {
          if (this.videoStream === stream) {
            void this.setVideo(false);
          }
        });
      }

      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      await video.play().catch(() => {});
      this.videoEl = video;
      this.videoCanvas = document.createElement("canvas");

      this.emit({ video: true, localVideoStream: stream, error: null });
      this.pushState();

      this.videoTimerId = this.ensureTicker().start(VIDEO_TICK_MS, () => {
        void this.captureAndSendVisual("video");
      });
    } catch {
      this.emit({ error: "Could not access camera." });
    }
  }

  private stopVideo() {
    if (this.videoTimerId !== null) {
      this.ticker?.stop(this.videoTimerId);
      this.videoTimerId = null;
    }
    this.videoBusy = false;
    this.videoStream?.getTracks().forEach((t) => t.stop());
    this.videoStream = null;
    if (this.videoEl) {
      this.videoEl.srcObject = null;
      this.videoEl = null;
    }
    this.videoCanvas = null;
    this.videoController.reset();
  }

  async setScreen(enabled: boolean) {
    if (!enabled) {
      this.stopScreen();
      this.emit({ screen: false, localScreenStream: null });
      this.pushState();
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      this.emit({ error: "Screen sharing is unavailable in this browser." });
      return;
    }
    try {
      let stream: MediaStream;
      const baseVideo: MediaTrackConstraints = {
        width: { max: 1920 },
        height: { max: 1080 },
        frameRate: { ideal: 8 },
      };
      try {
        const displayOpts: ExtendedDisplayMediaOptions = {
          video: baseVideo,
          audio: true,
          selfBrowserSurface: "exclude",
          surfaceSwitching: "include",
          systemAudio: "include",
        };
        stream = await navigator.mediaDevices.getDisplayMedia(displayOpts);
      } catch (err) {
        // User cancellation should stay silent; only fall back without audio on constraint/type errors.
        if (
          err instanceof DOMException &&
          (err.name === "NotAllowedError" || err.name === "AbortError")
        ) {
          return;
        }
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: baseVideo,
          audio: false,
        });
      }
      if (this.closed) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.stopScreen();
      this.screenStream = stream;
      this.screenDetector.reset();
      const track = stream.getVideoTracks()[0];
      if (track) {
        if ("contentHint" in track) {
          track.contentHint = "detail";
        }
        track.addEventListener("ended", () => {
          if (this.screenStream === stream) {
            void this.setScreen(false);
          }
        });
      }

      if (stream.getAudioTracks().length > 0) {
        await this.attachScreenAudio(stream);
      }

      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      await video.play().catch(() => {});
      this.screenEl = video;
      this.screenCanvas = document.createElement("canvas");
      this.screenDiffCanvas = document.createElement("canvas");
      this.screenDiffCanvas.width = SCREEN_DIFF_WIDTH;
      this.screenDiffCanvas.height = SCREEN_DIFF_HEIGHT;

      this.emit({ screen: true, localScreenStream: stream, error: null });
      this.pushState();

      // Driven by WorkerTicker so screen capture keeps running smoothly when user switches windows.
      this.screenTimerId = this.ensureTicker().start(Math.round(1000 / SCREEN_FPS), () => {
        void this.captureAndSendVisual("screen");
      });
    } catch {
      // User cancelled picker or browser refused — leave screen off silently.
    }
  }

  private stopScreen() {
    if (this.screenTimerId !== null) {
      this.ticker?.stop(this.screenTimerId);
      this.screenTimerId = null;
    }
    this.screenBusy = false;
    this.detachScreenAudio();
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    if (this.screenEl) {
      this.screenEl.srcObject = null;
      this.screenEl = null;
    }
    this.screenCanvas = null;
    this.screenDiffCanvas = null;
    this.screenDetector.reset();
  }

  private async captureAndSendVisual(mode: "video" | "screen") {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
    // Skip encoding when no other participant is in the room yet!
    if (this.snapshot.participants.length === 0) return;

    const isScreen = mode === "screen";
    if (isScreen ? this.screenBusy : this.videoBusy) return;

    const video = isScreen ? this.screenEl : this.videoEl;
    const canvas = isScreen ? this.screenCanvas : this.videoCanvas;
    if (!video || !canvas || video.videoWidth === 0 || video.videoHeight === 0) return;

    const nowMs = performance.now();
    let maxWidth: number;
    let quality: number;

    if (isScreen) {
      if (this.ws.bufferedAmount > SCREEN_MAX_BUFFERED) return;
      const diffCanvas = this.screenDiffCanvas;
      const diffCtx = diffCanvas?.getContext("2d", { willReadFrequently: true });
      if (diffCanvas && diffCtx) {
        diffCtx.drawImage(video, 0, 0, SCREEN_DIFF_WIDTH, SCREEN_DIFF_HEIGHT);
        const signature = diffCtx.getImageData(0, 0, SCREEN_DIFF_WIDTH, SCREEN_DIFF_HEIGHT).data;
        const decision = this.screenDetector.evaluate(signature, nowMs);
        if (!decision.send) return;
        maxWidth = decision.maxWidth;
        quality = decision.quality;
      } else {
        maxWidth = 1280;
        quality = 0.68;
      }
    } else {
      const decision = this.videoController.decide(
        this.ws.bufferedAmount,
        VIDEO_MAX_BUFFERED,
        nowMs,
        document.visibilityState === "hidden",
      );
      if (!decision.send) return;
      maxWidth = decision.tier.maxWidth;
      quality = decision.tier.quality;
    }

    if (isScreen) this.screenBusy = true;
    else this.videoBusy = true;

    try {
      const scale = Math.min(1, maxWidth / video.videoWidth);
      const width = Math.max(2, Math.round(video.videoWidth * scale));
      const height = Math.max(2, Math.round(video.videoHeight * scale));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, width, height);

      const useWebp = supportsWebpEncode();
      const mime = useWebp ? "image/webp" : "image/jpeg";

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, mime, quality),
      );
      if (!blob || this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
      const payload = new Uint8Array(await blob.arrayBuffer());
      const frame = packOutboundMediaFrame(
        isScreen ? MEDIA_KIND_SCREEN : MEDIA_KIND_VIDEO,
        useWebp ? IMAGE_FORMAT_WEBP : IMAGE_FORMAT_JPEG,
        payload,
      );
      this.ws.send(frame);
    } finally {
      if (isScreen) this.screenBusy = false;
      else this.videoBusy = false;
    }
  }

  disconnect() {
    this.closed = true;
    this.removeLifecycleListeners();
    this.releaseWakeLock();

    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.stopPlayoutLoop();
    this.stopVideo();
    this.stopScreen();
    this.ticker?.dispose();
    this.ticker = null;

    this.cleanupAllRemotePeers();
    this.outboundAudioQueue = [];
    this.resampler.reset();
    this.voiceGate.reset();
    this.pcmPending = [];

    this.detachMicrophone();
    this.detachScreenAudio();

    try {
      this.captureNode?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      this.captureFilter?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      this.captureBus?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      this.captureSilentSink?.disconnect();
    } catch {
      /* ignore */
    }
    this.captureNode = null;
    this.captureFilter = null;
    this.captureBus = null;
    this.captureSilentSink = null;

    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }

    if (this.audioOutputEl) {
      this.audioOutputEl.pause();
      this.audioOutputEl.srcObject = null;
      this.audioOutputEl = null;
    }
    try {
      this.audioOutputDest?.disconnect();
    } catch {
      /* ignore */
    }
    this.audioOutputDest = null;
    try {
      this.playbackLimiter?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      this.masterGain?.disconnect();
    } catch {
      /* ignore */
    }
    this.playbackLimiter = null;
    this.masterGain = null;

    if (this.audioCtx) {
      this.audioCtx.onstatechange = null;
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }

    if (this.ws) {
      try {
        this.ws.close(1000, "leave");
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }
}
