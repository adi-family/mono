import { CaptureController } from "../shared/controller";
import type {
  AgentChatsResponse,
  CaptureHostBridge,
  CreateTaskRequest,
  CreateTaskResult,
  DestinationsResponse,
  PickerMode,
  SendToChatRequest,
  SendToChatResult,
  TaskContextResponse,
  TaskDefaults,
} from "../shared/types";
import { getExt, runtimeSendMessage } from "./webext";

interface BgResponse {
  ok: boolean;
  error?: string;
  dataUrl?: string;
  baseUrl?: string;
  destinations?: DestinationsResponse["destinations"];
  chats?: AgentChatsResponse["chats"];
  machines?: TaskContextResponse["machines"];
  projects?: TaskContextResponse["projects"];
  assignees?: TaskContextResponse["assignees"];
  result?: SendToChatResult | CreateTaskResult;
  defaults?: TaskDefaults | null;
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

    async getTaskContext(source?: string) {
      const res = await runtimeSendMessage<BgResponse>({ type: "get-task-context", source });
      if (!res?.ok || !Array.isArray(res.projects) || !Array.isArray(res.assignees)) {
        throw new Error(res?.error || "Could not load ADI projects and agents");
      }
      return {
        baseUrl: res.baseUrl ?? "https://app.adi",
        machines: Array.isArray(res.machines) ? res.machines : [],
        projects: res.projects,
        assignees: res.assignees,
      };
    },

    async createTask(request: CreateTaskRequest) {
      const res = await runtimeSendMessage<BgResponse>({ type: "create-task", request });
      if (!res?.ok || !res.result) {
        throw new Error(res?.error || "Could not create ADI task");
      }
      return res.result as CreateTaskResult;
    },

    openTask(result: CreateTaskResult) {
      void runtimeSendMessage({ type: "open-url", url: result.taskUrl });
    },

    async getLastTaskDefaults() {
      const res = await runtimeSendMessage<BgResponse>({ type: "get-last-task-defaults" });
      return res?.ok ? (res.defaults ?? null) : null;
    },

    async setLastTaskDefaults(defaults: TaskDefaults) {
      await runtimeSendMessage({ type: "set-last-task-defaults", defaults });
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
      return res.result as SendToChatResult;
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
    const msg = raw as { type?: string; mode?: PickerMode } | null;
    if (msg?.type === "adi-start-picker") {
      controller.start(msg.mode === "area" ? "area" : "element");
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
