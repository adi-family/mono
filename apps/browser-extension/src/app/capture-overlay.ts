import { deliverToChat, fetchAdiTargets } from "../shared/api";
import { CaptureController } from "../shared/controller";
import { copyPngToClipboardOrDownload } from "../shared/image";
import type {
  CapturedImage,
  CaptureHostBridge,
  CaptureRect,
  CopyResult,
  SendToChatRequest,
  SendToChatResult,
} from "../shared/types";

const LAST_TARGET_STORAGE_KEY = "adi.capture.lastTargetKey.v1";

interface NativeHandler {
  postMessage(payload: unknown): void;
}

interface NativeWebKit {
  messageHandlers?: {
    adiCapture?: NativeHandler;
  };
}

interface PendingNative {
  resolve: (value: string) => void;
  reject: (err: Error) => void;
}

interface AppCaptureWindow extends Window {
  webkit?: NativeWebKit;
  __adiNativeCaptureCallback?: (
    requestId: string,
    payload: string | null,
    error?: string | null,
  ) => void;
  __adiAppCapture?: {
    start(): void;
    stop(): void;
    isActive(): boolean;
  };
}

const win = window as AppCaptureWindow;
const pendingNative = new Map<string, PendingNative>();
let nextReqId = 1;

win.__adiNativeCaptureCallback = (requestId, payload, error) => {
  const entry = pendingNative.get(requestId);
  if (!entry) return;
  pendingNative.delete(requestId);
  if (error) {
    entry.reject(new Error(error));
  } else {
    entry.resolve(payload ?? "");
  }
};

function callNative(action: string, payload: Record<string, unknown>): Promise<string> {
  const handler = win.webkit?.messageHandlers?.adiCapture;
  if (!handler) {
    return Promise.reject(new Error("Native ADI capture bridge is unavailable"));
  }
  const requestId = `cap-${Date.now()}-${nextReqId++}`;
  return new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (pendingNative.delete(requestId)) {
        reject(new Error("Native capture timed out"));
      }
    }, 15_000);
    pendingNative.set(requestId, {
      resolve: (val) => {
        clearTimeout(timeout);
        resolve(val);
      },
      reject: (err) => {
        clearTimeout(timeout);
        reject(err);
      },
    });
    handler.postMessage({ action, requestId, ...payload });
  });
}

function hasNativeBridge(): boolean {
  return Boolean(win.webkit?.messageHandlers?.adiCapture);
}

/**
 * Browser fallback when running inside `app.adi` in a regular browser tab without the native
 * macOS WKWebView bridge: captures a single frame via `getDisplayMedia` (`preferCurrentTab`).
 */
async function captureViaDisplayMedia(): Promise<string> {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== "function") {
    throw new Error(
      "Install the ADI Capture browser extension or use ADI.app to capture screenshots here.",
    );
  }
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { displaySurface: "browser" } as MediaTrackConstraints,
    audio: false,
    preferCurrentTab: true,
  } as DisplayMediaStreamOptions);

  try {
    const video = document.createElement("video");
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    // Allow one decoded frame to land on the video element.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const width = video.videoWidth || window.innerWidth;
    const height = video.videoHeight || window.innerHeight;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not create canvas context");
    ctx.drawImage(video, 0, 0, width, height);
    return canvas.toDataURL("image/png");
  } finally {
    for (const track of stream.getTracks()) {
      track.stop();
    }
  }
}

function createAppBridge(): CaptureHostBridge {
  return {
    async captureRegion(rect: CaptureRect) {
      if (hasNativeBridge()) {
        const dataUrl = await callNative("capture", {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        });
        if (!dataUrl) {
          throw new Error("ADI.app returned an empty screenshot");
        }
        return { dataUrl, cropped: true };
      }
      const fullDataUrl = await captureViaDisplayMedia();
      return { dataUrl: fullDataUrl, cropped: false };
    },

    async copyImage(image: CapturedImage): Promise<CopyResult> {
      if (hasNativeBridge()) {
        await callNative("copy", { dataUrl: image.dataUrl, filename: image.filename });
        return { method: "clipboard" };
      }
      return copyPngToClipboardOrDownload(image.dataUrl, image.filename);
    },

    async listTargets() {
      return fetchAdiTargets("");
    },

    async sendToChat(request: SendToChatRequest) {
      return deliverToChat("", request);
    },

    openChat(result: SendToChatResult) {
      const event = new CustomEvent("adi:capture-navigate", {
        detail: { path: result.chatPath, url: result.chatUrl },
        cancelable: true,
      });
      const handled = !window.dispatchEvent(event);
      if (!handled) {
        window.location.assign(result.chatPath);
      }
    },

    async getLastTargetKey() {
      try {
        return localStorage.getItem(LAST_TARGET_STORAGE_KEY);
      } catch {
        return null;
      }
    },

    async setLastTargetKey(key: string) {
      try {
        localStorage.setItem(LAST_TARGET_STORAGE_KEY, key);
      } catch {
        // Ignore private browsing / quota errors.
      }
    },
  };
}

if (!win.__adiAppCapture) {
  const controller = new CaptureController(createAppBridge());
  win.__adiAppCapture = {
    start: () => controller.start(),
    stop: () => controller.stop(),
    isActive: () => controller.isActive(),
  };
}
