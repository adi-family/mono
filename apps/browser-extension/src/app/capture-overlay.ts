import {
  createTaskFromCapture,
  deliverToChat,
  fetchAdiDestinations,
  fetchAgentChats,
  fetchTaskCreateContext,
} from "../shared/api";
import { CaptureController } from "../shared/controller";
import { captureElementInPage } from "../shared/dom-capture";
import { copyPngToClipboardOrDownload } from "../shared/image";
import type {
  CapturedImage,
  CaptureHostBridge,
  CaptureRect,
  CopyResult,
  CreateTaskRequest,
  CreateTaskResult,
  PickerMode,
  SendToChatRequest,
  SendToChatResult,
  TaskDefaults,
} from "../shared/types";

const LAST_DEST_STORAGE_KEY = "adi.capture.lastDestinationKey.v1";
const LAST_TASK_DEFAULTS_STORAGE_KEY = "adi.capture.lastTaskDefaults.v1";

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
    start(mode?: PickerMode): void;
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

function createAppBridge(): CaptureHostBridge {
  return {
    async captureRegion(rect: CaptureRect, element?: Element | null) {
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

      // Same-origin in-page DOM renderer works immediately inside ADI.app's WKWebView (even
      // before rebuilding the macOS bundle) and in any browser without permission prompts.
      const dataUrl = await captureElementInPage(element ?? null, rect);
      return { dataUrl, cropped: true };
    },

    async copyImage(image: CapturedImage): Promise<CopyResult> {
      if (hasNativeBridge()) {
        await callNative("copy", { dataUrl: image.dataUrl, filename: image.filename });
        return { method: "clipboard" };
      }
      return copyPngToClipboardOrDownload(image.dataUrl, image.filename);
    },

    async getTaskContext(source?: string) {
      return fetchTaskCreateContext("", source);
    },

    async createTask(request: CreateTaskRequest) {
      return createTaskFromCapture("", request);
    },

    openTask(result: CreateTaskResult) {
      const event = new CustomEvent("adi:capture-navigate", {
        detail: { path: result.taskPath, url: result.taskUrl },
        cancelable: true,
      });
      const handled = !window.dispatchEvent(event);
      if (!handled) {
        window.location.assign(result.taskPath);
      }
    },

    async getLastTaskDefaults() {
      try {
        const raw = localStorage.getItem(LAST_TASK_DEFAULTS_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as TaskDefaults;
        return parsed && typeof parsed === "object" ? parsed : null;
      } catch {
        return null;
      }
    },

    async setLastTaskDefaults(defaults: TaskDefaults) {
      try {
        localStorage.setItem(LAST_TASK_DEFAULTS_STORAGE_KEY, JSON.stringify(defaults));
      } catch {
        // Ignore private browsing / quota errors.
      }
    },

    async listDestinations() {
      return fetchAdiDestinations("");
    },

    async listAgentChats(agent: string, source?: string) {
      return fetchAgentChats("", agent, source);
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

    async getLastDestinationKey() {
      try {
        return localStorage.getItem(LAST_DEST_STORAGE_KEY);
      } catch {
        return null;
      }
    },

    async setLastDestinationKey(key: string) {
      try {
        localStorage.setItem(LAST_DEST_STORAGE_KEY, key);
      } catch {
        // Ignore private browsing / quota errors.
      }
    },
  };
}

if (!win.__adiAppCapture) {
  const controller = new CaptureController(createAppBridge());
  win.__adiAppCapture = {
    start: (mode?: PickerMode) => controller.start(mode),
    stop: () => controller.stop(),
    isActive: () => controller.isActive(),
  };
}
