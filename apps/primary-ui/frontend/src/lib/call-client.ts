import {
  AUDIO_RATE_16K_FLAG,
  AUDIO_SAMPLE_RATE,
  IMAGE_FORMAT_JPEG,
  IMAGE_FORMAT_WEBP,
  MEDIA_KIND_AUDIO,
  MEDIA_KIND_SCREEN,
  MEDIA_KIND_VIDEO,
  callWsUrl,
  float32ToInt16Pcm,
  imageMimeFromFlag,
  int16BytesToFloat32,
  packOutboundMediaFrame,
  unpackInboundMediaFrame,
  type CallPeerInfo,
} from "./call-protocol";

export interface DecodedVisualFrame {
  kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN;
  senderSlot: number;
  bitmap: ImageBitmap;
}

export interface CallSnapshot {
  status: "connecting" | "connected" | "error";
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
}

interface PeerPlaybackState {
  nextPlayAt: number;
}

const PCM_CHUNK_SAMPLES = 512; // 32ms @ 16kHz (~32 KB/s)
const SPEAKING_RMS_THRESHOLD = 0.015;
const SPEAKING_HANGOVER_MS = 380;

const VIDEO_FPS = 12;
const VIDEO_MAX_WIDTH = 480;
const VIDEO_MAX_BUFFERED = 256 * 1024;

const SCREEN_FPS = 6;
const SCREEN_MAX_WIDTH = 1280;
const SCREEN_MAX_BUFFERED = 512 * 1024;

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
 * - Single WebSocket connection per call (1 upload per participant, fanned out by adi-app)
 * - Web Audio PCM16 low-latency voice capture & per-peer jitter-buffered playback
 * - Adaptive-backpressure camera video & screen share frame streaming
 */
export class CallClient {
  private ws: WebSocket | null = null;
  private closed = false;
  private audioCtx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micNode: AudioNode | null = null;
  private workletUrl: string | null = null;
  private pcmPending: number[] = [];
  private peerPlayback = new Map<number, PeerPlaybackState>();

  private videoStream: MediaStream | null = null;
  private videoTimer: number | null = null;
  private videoBusy = false;
  private videoEl: HTMLVideoElement | null = null;
  private videoCanvas: HTMLCanvasElement | null = null;

  private screenStream: MediaStream | null = null;
  private screenTimer: number | null = null;
  private screenBusy = false;
  private screenEl: HTMLVideoElement | null = null;
  private screenCanvas: HTMLCanvasElement | null = null;

  private lastSpokeAt = 0;
  private speakingTimer: number | null = null;
  private decodingSlots = new Set<string>();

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

  async connect(roomKey: string, options?: { displayName?: string; withVideo?: boolean }) {
    this.closed = false;
    this.emit({ status: "connecting", error: null, micNotice: null });

    // Initialize Web Audio inside the user gesture call stack so playback isn't blocked.
    await this.ensureAudioContext();
    await this.startMicrophone();

    const url = callWsUrl(roomKey, options?.displayName);
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.closed || this.ws !== ws) return;
      this.pushState();
      if (options?.withVideo) {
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
      this.emit({ status: "error", error: "Call connection error." });
    });

    ws.addEventListener("close", () => {
      if (this.closed || this.ws !== ws) return;
      this.emit({ status: "error", error: "Call disconnected." });
    });
  }

  private async ensureAudioContext() {
    if (!this.audioCtx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const gain = ctx.createGain();
      gain.gain.value = this.snapshot.deafened ? 0 : 1;
      gain.connect(ctx.destination);
      this.audioCtx = ctx;
      this.masterGain = gain;
    }
    if (this.audioCtx.state === "suspended") {
      await this.audioCtx.resume().catch(() => {});
    }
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
      this.micStream = stream;
      await this.ensureAudioContext();
      const ctx = this.audioCtx;
      if (!ctx) return;

      const source = ctx.createMediaStreamSource(stream);
      this.micSource = source;

      // Prefer AudioWorklet (off-main-thread capture); fall back to ScriptProcessorNode.
      if (ctx.audioWorklet) {
        try {
          const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
          const url = URL.createObjectURL(blob);
          this.workletUrl = url;
          await ctx.audioWorklet.addModule(url);
          if (this.closed) return;
          const node = new AudioWorkletNode(ctx, "adi-pcm-capture");
          node.port.onmessage = (event: MessageEvent<Float32Array>) => {
            if (event.data instanceof Float32Array) {
              this.handleMicSamples(event.data, ctx.sampleRate);
            }
          };
          source.connect(node);
          // Connect to a silent sink so some browsers keep pulling the worklet graph.
          const silent = ctx.createGain();
          silent.gain.value = 0;
          node.connect(silent);
          silent.connect(ctx.destination);
          this.micNode = node;
          return;
        } catch {
          // Fall through to ScriptProcessorNode.
        }
      }

      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (event) => {
        const channel = event.inputBuffer.getChannelData(0);
        this.handleMicSamples(channel, ctx.sampleRate);
      };
      const silent = ctx.createGain();
      silent.gain.value = 0;
      source.connect(processor);
      processor.connect(silent);
      silent.connect(ctx.destination);
      this.micNode = processor;
    } catch {
      this.emit({
        muted: true,
        micNotice: "Microphone access denied — joined muted (you can still listen & share screen).",
      });
    }
  }

  private handleMicSamples(samples: Float32Array, sampleRate: number) {
    if (this.closed || this.snapshot.muted) {
      if (this.snapshot.speaking) {
        this.emit({ speaking: false });
        this.pushState();
      }
      return;
    }

    const { pcm, rms } = float32ToInt16Pcm(samples, sampleRate, AUDIO_SAMPLE_RATE);
    const now = performance.now();
    if (rms >= SPEAKING_RMS_THRESHOLD) {
      this.lastSpokeAt = now;
      if (!this.snapshot.speaking) {
        this.emit({ speaking: true });
        this.pushState();
      }
      if (this.speakingTimer !== null) window.clearTimeout(this.speakingTimer);
      this.speakingTimer = window.setTimeout(() => {
        if (performance.now() - this.lastSpokeAt >= SPEAKING_HANGOVER_MS - 20) {
          if (this.snapshot.speaking) {
            this.emit({ speaking: false });
            this.pushState();
          }
        }
      }, SPEAKING_HANGOVER_MS);
    }

    if (this.ws?.readyState !== WebSocket.OPEN) return;

    for (let i = 0; i < pcm.length; i += 1) {
      this.pcmPending.push(pcm[i]);
    }
    while (this.pcmPending.length >= PCM_CHUNK_SAMPLES) {
      const chunk = new Int16Array(this.pcmPending.splice(0, PCM_CHUNK_SAMPLES));
      const payload = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const frame = packOutboundMediaFrame(MEDIA_KIND_AUDIO, AUDIO_RATE_16K_FLAG, payload);
      if (this.ws.bufferedAmount < 64 * 1024) {
        this.ws.send(frame);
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
        break;
      }
      case "peer_left": {
        const slot = typeof msg.slot === "number" ? msg.slot : -1;
        this.peerPlayback.delete(slot);
        this.emit({
          participants: this.snapshot.participants.filter((p) => p.slot !== slot),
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

  private playRemoteAudio(senderSlot: number, payload: Uint8Array) {
    if (this.snapshot.deafened || !this.audioCtx || !this.masterGain) return;
    if (this.audioCtx.state === "suspended") {
      void this.audioCtx.resume().catch(() => {});
    }
    const floats = int16BytesToFloat32(payload);
    if (floats.length === 0) return;

    const ctx = this.audioCtx;
    const audioBuffer = ctx.createBuffer(1, floats.length, AUDIO_SAMPLE_RATE);
    audioBuffer.copyToChannel(floats as Float32Array<ArrayBuffer>, 0);

    const src = ctx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(this.masterGain);

    let peer = this.peerPlayback.get(senderSlot);
    if (!peer) {
      peer = { nextPlayAt: ctx.currentTime + 0.04 };
      this.peerPlayback.set(senderSlot, peer);
    }
    // Keep jitter buffer tight (25ms floor, 160ms ceiling so latency never drifts).
    const now = ctx.currentTime;
    if (peer.nextPlayAt < now + 0.015 || peer.nextPlayAt > now + 0.16) {
      peer.nextPlayAt = now + 0.035;
    }
    src.start(peer.nextPlayAt);
    peer.nextPlayAt += audioBuffer.duration;
  }

  private decodeRemoteVisual(
    kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN,
    flags: number,
    senderSlot: number,
    payload: Uint8Array,
  ) {
    const decodeKey = `${kind}:${senderSlot}`;
    // Drop superseded frames if this peer's previous bitmap is still decoding.
    if (this.decodingSlots.has(decodeKey)) return;
    this.decodingSlots.add(decodeKey);
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    const blob = new Blob([copy], { type: imageMimeFromFlag(flags) });
    void createImageBitmap(blob)
      .then((bitmap) => {
        if (this.closed) {
          bitmap.close();
          return;
        }
        this.onVisualFrame({ kind, senderSlot, bitmap });
      })
      .catch(() => {})
      .finally(() => {
        this.decodingSlots.delete(decodeKey);
      });
  }

  setMuted(muted: boolean) {
    this.micStream?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
    this.emit({ muted, speaking: muted ? false : this.snapshot.speaking });
    this.pushState();
  }

  setDeafened(deafened: boolean) {
    if (this.masterGain) {
      this.masterGain.gain.value = deafened ? 0 : 1;
    }
    this.emit({ deafened });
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
      const track = stream.getVideoTracks()[0];
      track?.addEventListener("ended", () => {
        if (this.videoStream === stream) {
          void this.setVideo(false);
        }
      });

      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      await video.play().catch(() => {});
      this.videoEl = video;
      this.videoCanvas = document.createElement("canvas");

      this.emit({ video: true, localVideoStream: stream, error: null });
      this.pushState();

      this.videoTimer = window.setInterval(
        () => {
          void this.captureAndSendVisual("video");
        },
        Math.round(1000 / VIDEO_FPS),
      );
    } catch {
      this.emit({ error: "Could not access camera." });
    }
  }

  private stopVideo() {
    if (this.videoTimer !== null) {
      window.clearInterval(this.videoTimer);
      this.videoTimer = null;
    }
    this.videoBusy = false;
    this.videoStream?.getTracks().forEach((t) => t.stop());
    this.videoStream = null;
    if (this.videoEl) {
      this.videoEl.srcObject = null;
      this.videoEl = null;
    }
    this.videoCanvas = null;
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
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { max: 1440 },
          height: { max: 900 },
          frameRate: { ideal: 8 },
        },
        audio: false,
      });
      if (this.closed) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.stopScreen();
      this.screenStream = stream;
      const track = stream.getVideoTracks()[0];
      track?.addEventListener("ended", () => {
        if (this.screenStream === stream) {
          void this.setScreen(false);
        }
      });

      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      await video.play().catch(() => {});
      this.screenEl = video;
      this.screenCanvas = document.createElement("canvas");

      this.emit({ screen: true, localScreenStream: stream, error: null });
      this.pushState();

      this.screenTimer = window.setInterval(
        () => {
          void this.captureAndSendVisual("screen");
        },
        Math.round(1000 / SCREEN_FPS),
      );
    } catch {
      // User cancelled picker or browser refused — leave screen off silently.
    }
  }

  private stopScreen() {
    if (this.screenTimer !== null) {
      window.clearInterval(this.screenTimer);
      this.screenTimer = null;
    }
    this.screenBusy = false;
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    if (this.screenEl) {
      this.screenEl.srcObject = null;
      this.screenEl = null;
    }
    this.screenCanvas = null;
  }

  private async captureAndSendVisual(mode: "video" | "screen") {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
    // Skip encoding when no other participant is in the room yet!
    if (this.snapshot.participants.length === 0) return;

    const isScreen = mode === "screen";
    if (isScreen ? this.screenBusy : this.videoBusy) return;
    const maxBuffered = isScreen ? SCREEN_MAX_BUFFERED : VIDEO_MAX_BUFFERED;
    if (this.ws.bufferedAmount > maxBuffered) return;

    const video = isScreen ? this.screenEl : this.videoEl;
    const canvas = isScreen ? this.screenCanvas : this.videoCanvas;
    if (!video || !canvas || video.videoWidth === 0 || video.videoHeight === 0) return;

    if (isScreen) this.screenBusy = true;
    else this.videoBusy = true;

    try {
      const maxWidth = isScreen ? SCREEN_MAX_WIDTH : VIDEO_MAX_WIDTH;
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
      const quality = isScreen ? 0.68 : 0.6;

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
    if (this.speakingTimer !== null) {
      window.clearTimeout(this.speakingTimer);
      this.speakingTimer = null;
    }
    this.stopVideo();
    this.stopScreen();

    try {
      this.micNode?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      this.micSource?.disconnect();
    } catch {
      /* ignore */
    }
    this.micNode = null;
    this.micSource = null;
    this.micStream?.getTracks().forEach((t) => t.stop());
    this.micStream = null;
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
    void this.audioCtx?.close().catch(() => {});
    this.audioCtx = null;
    this.masterGain = null;
    this.peerPlayback.clear();
    this.pcmPending = [];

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
