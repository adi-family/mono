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
  audioSampleRateFromFlag,
  callWsUrl,
  imageMimeFromFlag,
  int16BytesToFloat32,
  normalizeCallSource,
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
  audioLocked: boolean;
  audioInputDeviceId: string;
  videoInputDeviceId: string;
  audioOutputDeviceId: string;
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

type SinkAwareAudioElement = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type SinkAwareAudioContext = AudioContext & {
  setSinkId?: (sinkId: string) => Promise<void>;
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
const MAX_INITIAL_RECONNECT_ATTEMPTS = 2;
const CLIENT_HEARTBEAT_INTERVAL_MS = 15_000;
const CLIENT_DEAD_SOCKET_TIMEOUT_MS = 35_000;
const HEARTBEAT_TIMEOUT_CLOSE_CODE = 4008;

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

/** What the page says when the chosen camera is not there, and when another one stands in for it. */
const CAMERA_GONE =
  "The chosen camera is not connected. Connect it again, or click Camera to use the default one.";
const CAMERA_REPLACED = "The chosen camera was not connected, so another one was used.";

/** Asks for exactly this camera, or for the default one when there is no id. */
function openCamera(deviceId: string): Promise<MediaStream> {
  const video: MediaTrackConstraints = {
    width: { ideal: 640 },
    height: { ideal: 360 },
    frameRate: { ideal: 15 },
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  };
  return navigator.mediaDevices.getUserMedia({ video });
}

function describeCameraError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === "NotAllowedError" || err.name === "SecurityError") {
      return "Camera permission was denied. Allow camera access in your browser settings and try again.";
    }
    if (err.name === "NotFoundError") {
      return "No camera device was found.";
    }
    if (err.name === "NotReadableError") {
      return "Camera is currently in use by another application.";
    }
  }
  return isCameraMissing(err) ? CAMERA_GONE : "Could not access camera.";
}

/**
 * Whether the camera asked for is not there. The device is all that a request insists on, so it is
 * the only reason for an OverconstrainedError, which is not a DOMException in every browser.
 */
function isCameraMissing(err: unknown): boolean {
  const name = (err as { name?: string } | undefined)?.name;
  return name === "OverconstrainedError" || name === "NotFoundError";
}

function describeScreenError(err: unknown): string | null {
  if (err instanceof DOMException) {
    if (err.name === "AbortError") {
      return null;
    }
    if (err.name === "NotAllowedError") {
      // Chrome's text for a denial by macOS. Firefox and Safari blame "the user agent or the
      // platform" when somebody only closes the picker.
      if (/denied by system/i.test(err.message)) {
        return "Screen recording permission was denied by the OS. Grant permission in System Settings → Privacy & Security → Screen Recording, then retry.";
      }
      return null;
    }
    if (err.name === "NotReadableError") {
      return "Could not capture the selected screen or window — check Screen Recording permissions in System Settings.";
    }
    if (err.name === "NotFoundError") {
      return "No capturable screen or window was found.";
    }
    if (err.name === "SecurityError") {
      return "Screen sharing requires a secure context (HTTPS or localhost).";
    }
  }
  return err instanceof Error && err.message ? err.message : "Could not start screen sharing.";
}

/**
 * Browser media engine for server-relayed ADI calls:
 * - Single WebSocket connection per call with app-level heartbeat and smart reconnect
 * - Anti-aliased streaming PCM16 capture with VAD/DTX silence gating and optional screen audio mixing
 * - Echo-safe `<audio>` AEC output routing + dynamics limiter + adaptive per-peer jitter buffers
 * - Background-tab-safe Web Worker timers, adaptive camera quality, and static-frame screen diffing
 */
export class CallClient {
  private ws: WebSocket | null = null;
  private closed = false;
  /** The call was given up: no device may be opened until somebody clicks Reconnect. */
  private captureSuspended = false;
  private roomKey = "";
  private source: string | undefined;
  private displayName: string | undefined;
  private pendingInitialVideo = false;
  private hasConnectedOnce = false;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private lastServerActivityAt = 0;
  private lastPingSentAt = 0;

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
  private micGen = 0;
  /**
   * The latest request for a microphone has not been answered yet, and it never is when somebody
   * ignores the browser's question.
   */
  private micOpening = false;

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
  private lastRawVisual = new Map<string, RawVisualFrame>();
  private visualGen = 0;
  private visualConsumersActive = false;

  private ticker: WorkerTicker | null = null;
  private playoutTimerId: number | null = null;
  private lastStatsEmitAt = 0;

  private videoToggleGen = 0;
  /** The latest request for a camera has not been answered yet. See `micOpening`. */
  private videoOpening = false;
  private videoStream: MediaStream | null = null;
  /** The device behind `videoStream`. The snapshot has the one that was asked for last. */
  private videoDeviceId = "";
  /** The page has said that the camera in the snapshot is gone, so the default one will do. */
  private videoDeviceLost = false;
  private videoTimerId: number | null = null;
  private videoBusy = false;
  private videoEl: HTMLVideoElement | null = null;
  private videoCanvas: HTMLCanvasElement | null = null;
  private videoController = new AdaptiveVideoController();

  private screenToggleGen = 0;
  /** The request behind the last pick, or the last stop. Answers to earlier requests do not count. */
  private screenSettledGen = 0;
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
    audioLocked: false,
    audioInputDeviceId: "",
    videoInputDeviceId: "",
    audioOutputDeviceId: "",
    localVideoStream: null,
    localScreenStream: null,
    error: null,
    micNotice: null,
    bufferMode: "auto",
    bufferStats: aggregateBufferStats("auto", []),
  };

  private readonly onSnapshot: (snapshot: CallSnapshot) => void;
  private readonly onVisualFrame: (frame: DecodedVisualFrame) => void;
  private readonly onBufferStats?: (stats: CallBufferStats) => void;

  constructor(
    onSnapshot: (snapshot: CallSnapshot) => void,
    onVisualFrame: (frame: DecodedVisualFrame) => void,
    onBufferStats?: (stats: CallBufferStats) => void,
  ) {
    this.onSnapshot = onSnapshot;
    this.onVisualFrame = onVisualFrame;
    this.onBufferStats = onBufferStats;
  }

  private emit(patch: Partial<CallSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.onSnapshot(this.snapshot);
  }

  private emitBufferStats(stats: CallBufferStats) {
    this.snapshot = { ...this.snapshot, bufferStats: stats };
    if (this.onBufferStats) {
      this.onBufferStats(stats);
    } else {
      this.onSnapshot(this.snapshot);
    }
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
    options?: {
      source?: string;
      displayName?: string;
      withVideo?: boolean;
      bufferMode?: CallBufferMode;
    },
  ) {
    this.closed = false;
    this.captureSuspended = false;
    this.roomKey = roomKey;
    this.source = normalizeCallSource(options?.source);
    this.displayName = options?.displayName?.trim() || undefined;
    this.pendingInitialVideo = Boolean(options?.withVideo);
    this.hasConnectedOnce = false;
    this.reconnectAttempt = 0;

    if (options?.bufferMode) {
      this.bufferMode = options.bufferMode;
    }
    const initialStats = aggregateBufferStats(this.bufferMode, []);
    this.emit({
      status: "connecting",
      error: null,
      micNotice: null,
      bufferMode: this.bufferMode,
      bufferStats: initialStats,
    });
    this.onBufferStats?.(initialStats);

    this.installLifecycleListeners();

    // Initialize Web Audio inside the user gesture call stack so playback & AEC aren't blocked.
    await this.ensureAudioContext();
    await this.startMicrophone();
    if (this.closed) return;
    this.startPlayoutLoop();
    void this.acquireWakeLock();

    this.openSocket();
  }

  /** Manually trigger a reconnect if auto-reconnect exhausted its retry budget or failed fast. */
  reconnect() {
    // A double click must not open a second socket next to the attempt that is under way.
    if (this.closed || !this.roomKey || this.snapshot.status === "connecting") return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    this.emit({ status: "connecting", error: null });
    if (this.captureSuspended) this.rejoin();
    else this.openSocket();
  }

  /**
   * Returns to a call that was given up. It does not wait for the microphone: an ignored question
   * would leave the call at "connecting", where the page offers no other way on than to leave.
   */
  private rejoin() {
    this.captureSuspended = false;
    if (!this.snapshot.muted) {
      // Nobody followed what was plugged in while the call was down.
      void this.startMicrophone(this.snapshot.audioInputDeviceId, true);
    }
    this.startPlayoutLoop();
    void this.acquireWakeLock();
    this.openSocket();
  }

  clearError() {
    if (this.snapshot.error !== null) {
      this.emit({ error: null });
    }
  }

  rename(name: string) {
    const clean = name.trim().slice(0, 64);
    if (!clean) return;
    this.displayName = clean;
    this.sendControl({ type: "rename", name: clean });
    if (this.snapshot.self) {
      this.emit({ self: { ...this.snapshot.self, name: clean } });
    }
  }

  setVisualConsumersActive(active: boolean) {
    this.visualConsumersActive = active;
    if (!active) {
      for (const slot of this.decodeSlots.values()) {
        slot.clear();
      }
      this.decodeSlots.clear();
      for (const queue of this.visualQueues.values()) {
        queue.clear();
      }
      this.visualQueues.clear();
    }
  }

  /** Immediately decode and paint the retained latest frame for a stream when a canvas mounts. */
  replayVisual(kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN, senderSlot: number) {
    if (this.closed || !this.visualConsumersActive) return;
    const key = `${kind}:${senderSlot}`;
    const cached = this.lastRawVisual.get(key);
    if (!cached) return;
    const copy = new Uint8Array(new ArrayBuffer(cached.payload.byteLength));
    copy.set(cached.payload);
    this.submitRawVisual(key, kind, senderSlot, { flags: cached.flags, payload: copy }, 0);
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

    let url: string;
    try {
      url = callWsUrl(this.roomKey, this.displayName, this.source);
    } catch (err) {
      this.giveUp(err instanceof Error ? err.message : "Invalid call target.");
      return;
    }

    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.closed || this.ws !== ws) return;
      this.reconnectAttempt = 0;
      const now = performance.now();
      this.lastServerActivityAt = now;
      this.lastPingSentAt = now;
      this.pushState();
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
      this.lastServerActivityAt = performance.now();
      if (typeof event.data === "string") {
        this.handleControlMessage(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        this.handleBinaryFrame(event.data);
      }
    });

    ws.addEventListener("error", () => {
      if (this.closed || this.ws !== ws) return;
      // Let `close` inspect the close code and decide between fail-fast and reconnect.
    });

    ws.addEventListener("close", (event) => {
      if (this.closed || this.ws !== ws) return;
      this.ws = null;
      this.outboundAudioQueue = [];
      this.pcmPending = [];
      this.cleanupAllRemotePeers();
      this.handleSocketClose(event);
    });
  }

  private handleSocketClose(event: CloseEvent) {
    if (this.closed) return;

    // Fatal application/protocol close codes (4000-4999 except our own 4008 heartbeat timeout,
    // plus 1003/1008) fail fast instead of burning 68s in a reconnect loop.
    const isFatalCode =
      event.code === 1003 ||
      event.code === 1008 ||
      (event.code >= 4000 && event.code <= 4999 && event.code !== HEARTBEAT_TIMEOUT_CLOSE_CODE);

    if (isFatalCode) {
      this.giveUp(event.reason || "Call closed by server.");
      return;
    }

    this.scheduleReconnect();
  }

  /**
   * Stops trying to get back into the call. Whoever was in it may have walked away long ago, so all
   * that hears or sees them, or keeps the screen on, is off until somebody clicks Reconnect. The
   * audio context stays, because it captures nothing by itself.
   */
  private giveUp(error: string) {
    this.captureSuspended = true;
    this.releaseCapture();
    this.stopPlayoutLoop();
    this.releaseWakeLock();
    const stats = this.computeBufferStats();
    this.emit({
      status: "error",
      participants: [],
      video: false,
      screen: false,
      speaking: false,
      localVideoStream: null,
      localScreenStream: null,
      error,
      micNotice: null,
      bufferStats: stats,
    });
    this.onBufferStats?.(stats);
  }

  private scheduleReconnect() {
    if (this.closed) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const maxAttempts = this.hasConnectedOnce
      ? MAX_RECONNECT_ATTEMPTS
      : MAX_INITIAL_RECONNECT_ATTEMPTS;

    if (this.reconnectAttempt >= maxAttempts) {
      this.giveUp(
        !this.hasConnectedOnce && this.source
          ? `Could not connect to call on ${this.source} — ensure the node is reachable and supports relayed calls.`
          : !this.hasConnectedOnce
            ? "Could not connect to call server — click Reconnect to try again."
            : "Call disconnected — click Reconnect to rejoin.",
      );
      return;
    }

    this.reconnectAttempt += 1;
    const baseDelay = Math.min(10_000, 1000 * 2 ** (this.reconnectAttempt - 1));
    const jitter = Math.round(Math.random() * 400);
    const delayMs = baseDelay + jitter;

    const stats = this.computeBufferStats();
    this.emit({
      status: "reconnecting",
      participants: [],
      error: null,
      bufferStats: stats,
    });
    this.onBufferStats?.(stats);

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
        // A call that was given up waits for Reconnect: coming back by itself would open the
        // microphone when nobody may be there any more.
        if (this.snapshot.status === "reconnecting") {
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
            void this.audioCtx
              .resume()
              .catch(() => {})
              .finally(() => this.syncAudioLocked());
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
        if (this.closed) return;
        const activeMicTrack = this.micStream?.getAudioTracks()[0];
        if (
          (activeMicTrack && activeMicTrack.readyState === "ended") ||
          (!this.micStream && !this.snapshot.muted)
        ) {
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
    if (!nav.wakeLock || !this.needsWakeLock()) return;
    try {
      const lock = await nav.wakeLock.request("screen");
      // Meanwhile the call may have ended, or got the lock that another request asked for.
      if (this.needsWakeLock()) this.wakeLock = lock;
      else await lock.release();
    } catch {
      /* Wake lock unavailable or denied — non-fatal */
    }
  }

  private needsWakeLock(): boolean {
    if (this.closed || this.captureSuspended) return false;
    return !this.wakeLock || Boolean(this.wakeLock.released);
  }

  private releaseWakeLock() {
    const lock = this.wakeLock;
    this.wakeLock = null;
    if (lock && !lock.released) {
      void lock.release().catch(() => {});
    }
  }

  private syncAudioLocked() {
    if (this.closed) return;
    const locked = Boolean(this.audioCtx && this.audioCtx.state === "suspended");
    if (locked !== this.snapshot.audioLocked) {
      this.emit({ audioLocked: locked });
    }
  }

  /** Resume a suspended AudioContext/output element from a user tap (Safari/mobile). */
  async unlockAudio() {
    if (this.closed) return;
    if (!this.audioCtx) {
      await this.ensureAudioContext();
    }
    if (this.audioCtx?.state === "suspended") {
      await this.audioCtx.resume().catch(() => {});
    }
    if (this.audioOutputEl?.paused && this.audioOutputEl.srcObject) {
      await this.audioOutputEl.play().catch(() => {});
    }
    this.syncAudioLocked();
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
      if (this.closed) return;

      ctx.onstatechange = () => {
        if (this.closed) return;
        this.syncAudioLocked();
        if (ctx.state === "suspended") {
          void ctx.resume().catch(() => {});
        }
      };
    }

    if (this.audioCtx.state === "suspended") {
      await this.audioCtx.resume().catch(() => {});
    }
    this.syncAudioLocked();
  }

  private async attachEchoSafeOutput(ctx: AudioContext, gain: GainNode) {
    if (typeof ctx.createMediaStreamDestination === "function" && typeof Audio !== "undefined") {
      let dest: MediaStreamAudioDestinationNode | null = null;
      let audioEl: SinkAwareAudioElement | null = null;
      try {
        dest = ctx.createMediaStreamDestination();
        gain.connect(dest);
        audioEl = new Audio() as SinkAwareAudioElement;
        audioEl.autoplay = true;
        audioEl.setAttribute("playsinline", "");
        audioEl.srcObject = dest.stream;
        if (this.snapshot.audioOutputDeviceId && typeof audioEl.setSinkId === "function") {
          await audioEl.setSinkId(this.snapshot.audioOutputDeviceId).catch(() => {});
        }
        await audioEl.play();
        if (this.closed || this.audioCtx !== ctx) {
          audioEl.pause();
          audioEl.srcObject = null;
          try {
            gain.disconnect(dest);
          } catch {
            /* ignore */
          }
          return;
        }
        this.audioOutputDest = dest;
        this.audioOutputEl = audioEl;
        return;
      } catch {
        // Autoplay or MediaStreamDestination failed — clean up element and fall back to ctx.destination.
        if (audioEl) {
          audioEl.pause();
          audioEl.srcObject = null;
        }
        try {
          if (dest) gain.disconnect(dest);
          else gain.disconnect();
        } catch {
          /* ignore */
        }
      }
    }
    if (this.closed || this.audioCtx !== ctx) return;
    gain.connect(ctx.destination);
    const sinkCtx = ctx as SinkAwareAudioContext;
    if (this.snapshot.audioOutputDeviceId && typeof sinkCtx.setSinkId === "function") {
      await sinkCtx.setSinkId(this.snapshot.audioOutputDeviceId).catch(() => {});
    }
  }

  private async ensureCaptureGraph(): Promise<GainNode | null> {
    await this.ensureAudioContext();
    const ctx = this.audioCtx;
    if (!ctx || this.closed) return null;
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

  /** With `orDefault`, the default microphone will do when the device asked for is not there. */
  private async startMicrophone(deviceId?: string, orDefault = false) {
    if (this.closed || this.captureSuspended) return;
    const gen = ++this.micGen;
    if (!navigator.mediaDevices?.getUserMedia) {
      this.emit({
        muted: true,
        micNotice: "Microphone unavailable in this browser — joined in listen-only mode.",
      });
      this.pushState();
      return;
    }
    const targetDeviceId = deviceId ?? this.snapshot.audioInputDeviceId;
    this.micOpening = true;
    try {
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        ...(targetDeviceId
          ? { deviceId: orDefault ? { ideal: targetDeviceId } : { exact: targetDeviceId } }
          : {}),
      };
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      if (this.closed || this.micGen !== gen) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.micOpening = false;
      this.detachMicrophone();
      this.micStream = stream;
      const track = stream.getAudioTracks()[0];
      const activeDeviceId = track?.getSettings?.().deviceId ?? targetDeviceId ?? "";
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
      if (!ctx || !bus || this.closed || this.micStream !== stream) return;

      const source = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      gain.gain.value = this.snapshot.muted ? 0 : 1;
      source.connect(gain);
      gain.connect(bus);

      this.micSource = source;
      this.micGain = gain;
      this.emit({
        micNotice: null,
        audioInputDeviceId: activeDeviceId,
      });
    } catch {
      if (this.closed || this.micGen !== gen) return;
      this.micOpening = false;
      // The microphone in use until now is still open: with a shared tab's sound it would be heard
      // behind a page that shows muted, and Unmute only asks for a device when there is none.
      this.detachMicrophone();
      this.emit({
        muted: true,
        speaking: false,
        audioInputDeviceId: "",
        micNotice: this.hasConnectedOnce
          ? "Could not open the microphone — you are muted. Unmute to try again."
          : "Microphone access denied — joined muted (you can still listen & share screen).",
      });
      this.pushState();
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
    if (this.closed || this.captureSuspended) return;
    // Browsers report one loss twice: the track ends, and the devices change.
    if (this.micOpening && !this.micStream) return;
    // Unmute only asks for a microphone when there is none, so a dead one must not stay.
    this.detachMicrophone();
    // The samples that would have ended `speaking` stop with it.
    this.emit({ speaking: false });
    this.pushState();
    if (this.micOpening) {
      // The open request decides: a device that somebody has just chosen must not lose to the
      // default one. It may never be answered, so the page has to say that nobody is heard.
      this.emit({
        micNotice:
          "The microphone was disconnected — nobody can hear you. Mute and unmute to try again.",
      });
      return;
    }
    // Fall back to default device if a previously pinned device was unplugged, also when Unmute
    // asks again before this request is answered.
    this.emit({
      audioInputDeviceId: "",
      micNotice: "Audio device changed — reconnecting microphone…",
    });
    await this.startMicrophone("");
  }

  /** Tells a caller who is not muted that nobody hears them while a microphone is still asked for. */
  private noteMissingMicrophone() {
    if (this.snapshot.muted || this.micStream || !this.micOpening) return;
    this.emit({
      micNotice:
        "Waiting for the microphone — nobody can hear you yet. Mute and unmute to try again.",
    });
  }

  async setAudioInputDevice(deviceId: string) {
    if (this.closed) return;
    this.emit({ audioInputDeviceId: deviceId });
    // An open request has to be replaced even for a muted caller, or its answer would undo this
    // choice.
    if (this.micStream || this.micOpening || !this.snapshot.muted) {
      await this.startMicrophone(deviceId);
    }
  }

  async setVideoInputDevice(deviceId: string) {
    if (this.closed) return;
    this.videoDeviceLost = false;
    const { error } = this.snapshot;
    // Both are about the choice before this one, and would read as if they were about this one.
    const outdated = error === CAMERA_GONE || error === CAMERA_REPLACED;
    this.emit({ videoInputDeviceId: deviceId, error: outdated ? null : error });
    // `snapshot.video` is not set yet for a camera that is still starting. An open request has to be
    // replaced even when no camera is on, or its answer would undo this choice.
    if (this.videoStream || this.videoOpening) {
      await this.setVideo(true);
    }
  }

  async setAudioOutputDevice(deviceId: string) {
    if (this.closed) return;
    this.emit({ audioOutputDeviceId: deviceId });
    const audioEl = this.audioOutputEl as SinkAwareAudioElement | null;
    if (audioEl && typeof audioEl.setSinkId === "function") {
      try {
        await audioEl.setSinkId(deviceId);
      } catch {
        this.emit({ error: "Could not switch speaker output device." });
      }
      return;
    }
    const sinkCtx = this.audioCtx as SinkAwareAudioContext | null;
    if (sinkCtx && typeof sinkCtx.setSinkId === "function") {
      try {
        await sinkCtx.setSinkId(deviceId);
      } catch {
        this.emit({ error: "Could not switch speaker output device." });
      }
    }
  }

  private async attachScreenAudio(stream: MediaStream) {
    this.detachScreenAudio();
    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) return;
    const bus = await this.ensureCaptureGraph();
    const ctx = this.audioCtx;
    if (!ctx || !bus || this.closed || this.screenStream !== stream) return;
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

  private sendOrQueueAudioChunk(chunk: Int16Array) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const payload = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const frame = packOutboundMediaFrame(MEDIA_KIND_AUDIO, AUDIO_RATE_16K_FLAG, payload);
    if (this.outboundAudioQueue.length === 0 && this.ws.bufferedAmount < AUDIO_MAX_BUFFERED) {
      this.ws.send(frame);
    } else {
      if (this.outboundAudioQueue.length >= AUDIO_OUTBOUND_QUEUE_MAX) {
        this.outboundAudioQueue.shift();
      }
      this.outboundAudioQueue.push(frame);
    }
  }

  private handleCaptureSamples(samples: Float32Array, sampleRate: number) {
    const hasScreenAudio = this.screenAudioSource !== null;
    // Samples can still arrive just after the devices were switched off.
    if (this.closed || this.captureSuspended || (this.snapshot.muted && !hasScreenAudio)) {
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

    // Never queue outbound audio while socket is still CONNECTING or closed.
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.pcmPending = [];
      return;
    }

    for (let i = 0; i < pcm.length; i += 1) {
      this.pcmPending.push(pcm[i]);
    }

    if (decision.fadeOut) {
      while (this.pcmPending.length > PCM_CHUNK_SAMPLES) {
        const chunk = new Int16Array(this.pcmPending.splice(0, PCM_CHUNK_SAMPLES));
        this.sendOrQueueAudioChunk(chunk);
      }
      // Fade the remaining samples smoothly to zero and zero-pad to a full PCM frame so the
      // DTX fade-out packet is always transmitted instead of being silently discarded.
      const tail = new Int16Array(this.pcmPending.splice(0));
      applyInt16FadeOut(tail);
      const padded = new Int16Array(PCM_CHUNK_SAMPLES);
      padded.set(tail.subarray(0, PCM_CHUNK_SAMPLES), 0);
      this.sendOrQueueAudioChunk(padded);
      this.pcmPending = [];
    } else {
      while (this.pcmPending.length >= PCM_CHUNK_SAMPLES) {
        const chunk = new Int16Array(this.pcmPending.splice(0, PCM_CHUNK_SAMPLES));
        this.sendOrQueueAudioChunk(chunk);
      }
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
    if (typeof msg.error === "string" && (!msg.type || msg.type === "error")) {
      // Server returned a fatal JSON error (e.g. room full / invalid room / unauthorized).
      const errorText = msg.error;
      const ws = this.ws;
      this.ws = null;
      if (ws) {
        try {
          ws.close(1000, "fatal error");
        } catch {
          /* ignore */
        }
      }
      this.cleanupAllRemotePeers();
      this.giveUp(errorText);
      return;
    }

    switch (msg.type) {
      case "pong":
        break;
      case "welcome": {
        this.hasConnectedOnce = true;
        const self = (msg.self as CallPeerInfo | undefined) ?? null;
        const participants = Array.isArray(msg.participants)
          ? (msg.participants as CallPeerInfo[])
          : [];
        this.emit({ status: "connected", self, participants, error: null });
        // Reconnect does not wait for the microphone, and a later choice may have replaced the
        // request that `connect` waited for.
        this.noteMissingMicrophone();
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
        const stats = this.computeBufferStats();
        this.emit({
          participants: this.snapshot.participants.filter((p) => p.slot !== slot),
          bufferStats: stats,
        });
        this.onBufferStats?.(stats);
        break;
      }
      case "peer_state": {
        const slot = typeof msg.slot === "number" ? msg.slot : -1;
        if (msg.video === false) {
          this.clearPeerVisual(MEDIA_KIND_VIDEO, slot);
        }
        if (msg.screen === false) {
          this.clearPeerVisual(MEDIA_KIND_SCREEN, slot);
        }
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
      this.playRemoteAudio(frame.senderSlot, frame.flags, frame.payload);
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

    const nowMs = performance.now();

    // App-level heartbeat & dead-socket detection when the WS is open.
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (
        this.lastServerActivityAt > 0 &&
        nowMs - this.lastServerActivityAt >= CLIENT_DEAD_SOCKET_TIMEOUT_MS
      ) {
        try {
          this.ws.close(HEARTBEAT_TIMEOUT_CLOSE_CODE, "heartbeat timeout");
        } catch {
          /* ignore */
        }
      } else if (nowMs - this.lastPingSentAt >= CLIENT_HEARTBEAT_INTERVAL_MS) {
        this.lastPingSentAt = nowMs;
        this.sendControl({ type: "ping" });
      }
    }

    this.flushOutboundAudioQueue();

    const ctx = this.audioCtx;
    if (ctx && ctx.state === "running" && !this.snapshot.deafened) {
      const nowSec = ctx.currentTime;
      for (const peer of this.peerPlayback.values()) {
        const actions = peer.buffer.tick(nowSec);
        if (actions.length > 0) {
          this.applyAudioActions(peer, actions);
        }
      }
    }

    if (this.visualConsumersActive) {
      for (const queue of this.visualQueues.values()) {
        const ready = queue.popReady(nowMs);
        if (ready) {
          this.onVisualFrame(ready);
        }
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
        this.emitBufferStats(nextStats);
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

  private clearPeerVisual(
    kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN,
    senderSlot: number,
  ) {
    const key = `${kind}:${senderSlot}`;
    this.decodeSlots.get(key)?.clear();
    this.decodeSlots.delete(key);
    this.visualQueues.get(key)?.clear();
    this.visualQueues.delete(key);
    this.lastRawVisual.delete(key);
  }

  private cleanupPeerMedia(senderSlot: number) {
    const peer = this.peerPlayback.get(senderSlot);
    if (peer) {
      this.stopPeerAudioSources(peer);
      peer.buffer.reset();
      this.peerPlayback.delete(senderSlot);
    }
    this.clearPeerVisual(MEDIA_KIND_VIDEO, senderSlot);
    this.clearPeerVisual(MEDIA_KIND_SCREEN, senderSlot);
  }

  private cleanupAllRemotePeers() {
    this.visualGen += 1;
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
    this.lastRawVisual.clear();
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

  private playRemoteAudio(senderSlot: number, flags: number, payload: Uint8Array) {
    if (this.snapshot.deafened || !this.audioCtx || !this.masterGain) return;
    if (this.audioCtx.state === "suspended") {
      // Do not push frames into the jitter buffer while AudioContext is suspended (currentTime is
      // frozen); surface `audioLocked` so the UI offers a tap-to-enable button.
      this.syncAudioLocked();
      return;
    }
    const sampleRate = audioSampleRateFromFlag(flags);
    if (sampleRate === null) return;

    const floats = int16BytesToFloat32(payload);
    if (floats.length === 0) return;

    const peer = this.getOrCreatePeerPlayback(senderSlot);
    const prevState = peer.buffer.telemetry(this.audioCtx.currentTime).state;
    const actions = peer.buffer.push(floats, sampleRate, this.audioCtx.currentTime);
    if (actions.length > 0) {
      this.applyAudioActions(peer, actions);
    }
    const nextState = peer.buffer.telemetry(this.audioCtx.currentTime).state;
    if (nextState !== prevState) {
      this.lastStatsEmitAt = performance.now();
      this.emitBufferStats(this.computeBufferStats());
    }
  }

  private decodeRemoteVisual(
    kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN,
    flags: number,
    senderSlot: number,
    payload: Uint8Array,
  ) {
    if (!this.snapshot.participants.some((p) => p.slot === senderSlot)) {
      return;
    }
    const decodeKey = `${kind}:${senderSlot}`;
    const copy = new Uint8Array(new ArrayBuffer(payload.byteLength));
    copy.set(payload);
    const raw: RawVisualFrame = { flags, payload: copy };
    // Always retain the latest compressed frame so remounting/uncollapsing CallStage repaints
    // immediately without waiting up to 4s for the next static-screen keepalive.
    this.lastRawVisual.set(decodeKey, raw);

    // Skip ImageBitmap decoding completely when no canvas consumer is mounted.
    if (!this.visualConsumersActive) {
      return;
    }

    this.submitRawVisual(decodeKey, kind, senderSlot, raw);
  }

  private submitRawVisual(
    decodeKey: string,
    kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN,
    senderSlot: number,
    raw: RawVisualFrame,
    delayOverrideMs?: number,
  ) {
    let slot = this.decodeSlots.get(decodeKey);
    if (!slot) {
      slot = new PendingDecodeSlot<RawVisualFrame>();
      this.decodeSlots.set(decodeKey, slot);
    }
    const immediate = slot.submit(raw);
    if (immediate) {
      this.decodeNextVisual(
        decodeKey,
        kind,
        senderSlot,
        immediate,
        slot,
        this.visualGen,
        delayOverrideMs,
      );
    }
  }

  private decodeNextVisual(
    decodeKey: string,
    kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN,
    senderSlot: number,
    raw: RawVisualFrame,
    slotRef: PendingDecodeSlot<RawVisualFrame>,
    gen: number,
    delayOverrideMs?: number,
  ) {
    const blob = new Blob([raw.payload], { type: imageMimeFromFlag(raw.flags) });
    void createImageBitmap(blob)
      .then((bitmap) => {
        // Verify the peer is still present, generation matches, slot wasn't cleared, and a
        // consumer is still mounted; otherwise release the GPU bitmap immediately.
        if (
          this.closed ||
          this.visualGen !== gen ||
          !this.visualConsumersActive ||
          this.decodeSlots.get(decodeKey) !== slotRef ||
          !this.snapshot.participants.some((p) => p.slot === senderSlot)
        ) {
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
          delayOverrideMs !== undefined
            ? delayOverrideMs
            : kind === MEDIA_KIND_SCREEN
              ? Math.min(peerAudioTarget * 0.45, 90)
              : Math.min(Math.max(peerAudioTarget * 0.8, 40), 260);
        queue.enqueue({ kind, senderSlot, bitmap }, performance.now(), visualDelayMs);
      })
      .catch(() => {})
      .finally(() => {
        if (
          this.closed ||
          this.visualGen !== gen ||
          !this.visualConsumersActive ||
          this.decodeSlots.get(decodeKey) !== slotRef
        ) {
          return;
        }
        const pending = slotRef.finish();
        if (pending) {
          this.decodeNextVisual(decodeKey, kind, senderSlot, pending, slotRef, gen);
        }
      });
  }

  setBufferMode(mode: CallBufferMode) {
    this.bufferMode = mode;
    for (const peer of this.peerPlayback.values()) {
      peer.buffer.setMode(mode);
    }
    const stats = this.computeBufferStats();
    this.emit({
      bufferMode: mode,
      bufferStats: stats,
    });
    this.onBufferStats?.(stats);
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

    // There is no microphone after one could not be opened or went away: ask again when the user
    // unmutes.
    if (!muted && !this.micStream) {
      void this.startMicrophone();
      this.noteMissingMicrophone();
    }
    if (!muted && this.audioCtx?.state === "suspended") {
      void this.unlockAudio();
    }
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
    } else if (this.audioCtx?.state === "suspended") {
      void this.unlockAudio();
    }
    const stats = this.computeBufferStats();
    this.emit({ deafened, bufferStats: stats });
    this.onBufferStats?.(stats);
  }

  /**
   * Follows the rules of `setScreen`, but people choose a camera before the request, so only the
   * answer to the latest one counts. The camera in use is the one in `videoStream`. Another camera
   * may show what nobody meant to show, so the default one stands in for the chosen one only when
   * that is not there and the page had said so before the click.
   */
  async setVideo(enabled: boolean) {
    const gen = ++this.videoToggleGen;
    if (!enabled) {
      this.videoOpening = false;
      this.endVideo();
      return;
    }
    if (this.captureSuspended) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      this.emit({ error: "Camera is unavailable in this browser." });
      return;
    }
    this.videoOpening = true;
    const chosen = this.snapshot.videoInputDeviceId;
    const orDefault = this.videoDeviceLost;
    try {
      let asked = chosen;
      let stream: MediaStream;
      try {
        stream = await openCamera(asked);
      } catch (err) {
        if (this.closed || this.videoToggleGen !== gen) return;
        if (!orDefault || !isCameraMissing(err)) throw err;
        // One request with `ideal` would not do: browsers weigh the device against the size of the
        // picture, so a camera with only large ones can lose to the default although it is back.
        asked = "";
        stream = await openCamera(asked);
      }
      if (this.closed || this.videoToggleGen !== gen) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.videoOpening = false;
      this.videoDeviceLost = false;
      this.stopVideo();
      this.videoStream = stream;
      this.videoController.reset();
      const track = stream.getVideoTracks()[0];
      this.videoDeviceId = track?.getSettings?.().deviceId ?? asked;
      // The default camera is the chosen one if that has come back just now.
      const standsIn = asked !== chosen && this.videoDeviceId !== chosen;
      // Set now and not when the camera is live: by then the menu may show a later choice, or the
      // page the reason why that one failed.
      this.emit({
        videoInputDeviceId: this.videoDeviceId,
        error: standsIn ? CAMERA_REPLACED : null,
      });
      if (track) {
        if ("contentHint" in track) {
          track.contentHint = "motion";
        }
        track.addEventListener("ended", () => {
          if (this.videoStream !== stream) return;
          this.endVideo();
          // Otherwise a later choice is being opened already.
          if (this.snapshot.videoInputDeviceId === this.videoDeviceId) {
            this.videoDeviceLost = true;
            this.emit({ error: CAMERA_GONE });
          }
        });
      }

      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      await video.play().catch(() => {});
      if (this.videoStream !== stream) {
        video.srcObject = null;
        return;
      }
      this.videoEl = video;
      this.videoCanvas = document.createElement("canvas");

      this.emit({ video: true, localVideoStream: stream });
      this.pushState();

      this.videoTimerId = this.ensureTicker().start(VIDEO_TICK_MS, () => {
        void this.captureAndSendVisual("video");
      });
    } catch (err) {
      if (this.closed || this.videoToggleGen !== gen) return;
      this.videoOpening = false;
      const missing = chosen !== "" && isCameraMissing(err);
      if (this.videoStream) {
        // Another camera is still on, and the menu has to name that one.
        this.emit({
          error: missing ? CAMERA_REPLACED : describeCameraError(err),
          videoInputDeviceId: this.videoDeviceId,
        });
        return;
      }
      // It was unplugged while it was off, when it had no track that could end.
      if (missing) this.videoDeviceLost = true;
      this.emit({ error: describeCameraError(err) });
    }
  }

  /** The camera is off. Unlike `setVideo(false)`, this does not cancel a request that is open. */
  private endVideo() {
    this.stopVideo();
    this.emit({ video: false, localVideoStream: null });
    this.pushState();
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

  /**
   * A double click leaves two requests open. The pick for the first counts as well, because people
   * choose in the picker and not with the request, unless there is a pick for the second already.
   * From the pick on, the share in use is the one in `screenStream`, even while a later picker is
   * open. Whatever replaces or ends a share has already stopped it, so one that finds itself out of
   * use must stop nothing: the next may be live.
   */
  async setScreen(enabled: boolean) {
    const gen = ++this.screenToggleGen;
    if (!enabled) {
      this.screenSettledGen = gen;
      this.endScreen();
      return;
    }
    if (this.captureSuspended) return;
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
        // Do not retry without audio on permission/abort errors; let the outer catch report
        // OS permission issues (e.g. macOS Screen Recording) while staying silent on cancel.
        if (
          err instanceof DOMException &&
          (err.name === "NotAllowedError" ||
            err.name === "AbortError" ||
            err.name === "NotReadableError" ||
            err.name === "SecurityError")
        ) {
          throw err;
        }
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: baseVideo,
          audio: false,
        });
      }
      if (this.closed || gen < this.screenSettledGen) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.screenSettledGen = gen;
      this.stopScreen();
      this.screenStream = stream;
      this.screenDetector.reset();
      // Cleared now and not when the share is live: a later request may have failed by then, and its
      // reason has to stay.
      this.emit({ error: null });
      const track = stream.getVideoTracks()[0];
      if (track) {
        if ("contentHint" in track) {
          track.contentHint = "detail";
        }
        track.addEventListener("ended", () => {
          if (this.screenStream === stream) {
            this.endScreen();
          }
        });
      }

      if (stream.getAudioTracks().length > 0) {
        await this.attachScreenAudio(stream);
        if (this.screenStream !== stream) return;
      }

      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      await video.play().catch(() => {});
      if (this.screenStream !== stream) {
        video.srcObject = null;
        return;
      }
      this.screenEl = video;
      this.screenCanvas = document.createElement("canvas");
      this.screenDiffCanvas = document.createElement("canvas");
      this.screenDiffCanvas.width = SCREEN_DIFF_WIDTH;
      this.screenDiffCanvas.height = SCREEN_DIFF_HEIGHT;

      this.emit({ screen: true, localScreenStream: stream });
      this.pushState();

      // Driven by WorkerTicker so screen capture keeps running smoothly when user switches windows.
      this.screenTimerId = this.ensureTicker().start(Math.round(1000 / SCREEN_FPS), () => {
        void this.captureAndSendVisual("screen");
      });
    } catch (err) {
      if (this.closed || gen < this.screenSettledGen) return;
      const message = describeScreenError(err);
      if (message) {
        this.emit({ error: message });
      }
    }
  }

  /** The share is over. Unlike `setScreen(false)`, this does not cancel a picker that is open. */
  private endScreen() {
    this.stopScreen();
    this.emit({ screen: false, localScreenStream: null });
    this.pushState();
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
      if (payload.byteLength === 0) return;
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

  /** Switches off all that captures, and drops the devices that are still being asked for. */
  private releaseCapture() {
    this.micGen += 1;
    this.micOpening = false;
    this.videoToggleGen += 1;
    this.videoOpening = false;
    this.screenSettledGen = ++this.screenToggleGen;
    this.stopVideo();
    this.stopScreen();
    this.detachMicrophone();
    this.outboundAudioQueue = [];
    this.pcmPending = [];
    this.resampler.reset();
    this.voiceGate.reset();
  }

  disconnect() {
    this.closed = true;
    this.releaseCapture();
    this.removeLifecycleListeners();
    this.releaseWakeLock();

    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.stopPlayoutLoop();
    this.ticker?.dispose();
    this.ticker = null;

    this.cleanupAllRemotePeers();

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
