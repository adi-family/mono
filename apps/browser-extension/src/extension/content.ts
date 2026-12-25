import { CaptureController } from "../shared/controller";
import type {
  AgentChatsResponse,
  CaptureHostBridge,
  DestinationsResponse,
  SendToChatRequest,
  SendToChatResult,
} from "../shared/types";
import { getExt, runtimeSendMessage } from "./webext";

interface BgResponse {
  ok: boolean;
  error?: string;
  dataUrl?: string;
  baseUrl?: string;
  destinations?: DestinationsResponse["destinations"];
  chats?: AgentChatsResponse["chats"];
  result?: SendToChatResult;
  key?: string | null;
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

    async listDestinations() {
      const res = await runtimeSendMessage<BgResponse>({ type: "list-destinations" });
      if (!res?.ok || !Array.isArray(res.destinations)) {
        throw new Error(res?.error || "Could not load ADI agents");
      }
      return { baseUrl: res.baseUrl ?? "https://app.adi", destinations: res.destinations };
    },

    async listAgentChats(agent: string, source?: string) {
      const res = await runtimeSendMessage<BgResponse>({
        type: "list-agent-chats",
        agent,
        source,
      });
      if (!res?.ok || !Array.isArray(res.chats)) {
        throw new Error(res?.error || "Could not load agent chats");
      }
      return { chats: res.chats };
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

    async getLastDestinationKey() {
      const res = await runtimeSendMessage<BgResponse>({ type: "get-last-destination" });
      return res?.ok ? (res.key ?? null) : null;
    },

    async setLastDestinationKey(key: string) {
      await runtimeSendMessage({ type: "set-last-destination", key });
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
