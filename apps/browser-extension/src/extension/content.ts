import { CaptureController } from "../shared/controller";
import type {
  CaptureHostBridge,
  SendToChatRequest,
  SendToChatResult,
  TargetsResponse,
} from "../shared/types";
import { getExt, runtimeSendMessage } from "./webext";

interface BgResponse<T = Record<string, unknown>> {
  ok: boolean;
  error?: string;
  dataUrl?: string;
  baseUrl?: string;
  targets?: TargetsResponse["targets"];
  result?: SendToChatResult;
  key?: string | null;
  extra?: T;
}

function createWebExtensionBridge(): CaptureHostBridge {
  return {
    async captureRegion() {
      const res = await runtimeSendMessage<BgResponse>({ type: "capture-visible-tab" });
      if (!res?.ok || !res.dataUrl) {
        throw new Error(res?.error || "Browser refused to capture this tab");
      }
      return { dataUrl: res.dataUrl, cropped: false };
    },

    async listTargets() {
      const res = await runtimeSendMessage<BgResponse>({ type: "list-targets" });
      if (!res?.ok || !Array.isArray(res.targets)) {
        throw new Error(res?.error || "Could not load ADI chats");
      }
      return { baseUrl: res.baseUrl ?? "https://app.adi", targets: res.targets };
    },

    async sendToChat(request: SendToChatRequest) {
      const res = await runtimeSendMessage<BgResponse>({ type: "send-to-chat", request });
      if (!res?.ok || !res.result) {
        throw new Error(res?.error || "Could not send screenshot to ADI chat");
      }
      return res.result;
    },

    openChat(result: SendToChatResult) {
      void runtimeSendMessage({ type: "open-chat", url: result.chatUrl });
    },

    async getLastTargetKey() {
      const res = await runtimeSendMessage<BgResponse>({ type: "get-last-target" });
      return res?.ok ? (res.key ?? null) : null;
    },

    async setLastTargetKey(key: string) {
      await runtimeSendMessage({ type: "set-last-target", key });
    },
  };
}

interface ContentWindow extends Window {
  __adiCaptureController?: CaptureController;
}

const win = window as ContentWindow;

if (!win.__adiCaptureController) {
  const controller = new CaptureController(createWebExtensionBridge());
  win.__adiCaptureController = controller;

  const ext = getExt();
  ext.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
    const msg = raw as { type?: string } | null;
    if (msg?.type === "adi-start-picker") {
      controller.start();
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === "adi-stop-picker") {
      controller.stop();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
}
