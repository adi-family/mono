import {
  deliverToChat,
  fetchAdiTargets,
  normalizeBaseUrl,
  probeAdiHealth,
  resolveAdiBaseUrl,
} from "../shared/api";
import type { SendToChatRequest } from "../shared/types";
import {
  getExt,
  scriptingInject,
  storageGet,
  storageSet,
  tabsCaptureVisible,
  tabsCreate,
  tabsQueryActive,
  tabsSendMessage,
  type ExtMessageSender,
} from "./webext";

const CONFIG_URL_KEY = "adi.capture.baseUrl";
const LAST_TARGET_KEY = "adi.capture.lastTargetKey";
const CONTEXT_MENU_ID = "adi-capture-element";

type BgRequest =
  | { type: "start-picker"; tabId?: number }
  | { type: "capture-visible-tab" }
  | { type: "check-health" }
  | { type: "get-config" }
  | { type: "set-config"; baseUrl: string }
  | { type: "list-targets" }
  | { type: "send-to-chat"; request: SendToChatRequest }
  | { type: "open-chat"; url: string }
  | { type: "get-last-target" }
  | { type: "set-last-target"; key: string };

async function getConfiguredBaseUrl(): Promise<string | null> {
  const stored = await storageGet<string>(CONFIG_URL_KEY);
  return typeof stored === "string" && stored.trim() ? normalizeBaseUrl(stored) : null;
}

async function resolveActiveBaseUrl(): Promise<string> {
  const preferred = await getConfiguredBaseUrl();
  return resolveAdiBaseUrl(preferred);
}

async function startPickerOnTab(tabId?: number): Promise<void> {
  const resolvedTabId = tabId ?? (await tabsQueryActive())?.id;
  if (typeof resolvedTabId !== "number") {
    throw new Error("No active tab to capture");
  }

  // Ping an already-injected content script first; inject on demand if absent.
  try {
    const ping = (await tabsSendMessage(resolvedTabId, { type: "adi-start-picker" })) as {
      ok?: boolean;
    };
    if (ping?.ok) return;
  } catch {
    // Not injected yet — proceed to inject.
  }

  await scriptingInject(resolvedTabId, "content.js");
  await tabsSendMessage(resolvedTabId, { type: "adi-start-picker" });
}

async function handleMessage(
  raw: unknown,
  sender: ExtMessageSender,
): Promise<Record<string, unknown>> {
  const msg = raw as BgRequest | null;
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
    return { ok: false, error: "Invalid message" };
  }

  try {
    switch (msg.type) {
      case "start-picker": {
        await startPickerOnTab(msg.tabId ?? sender.tab?.id);
        return { ok: true };
      }

      case "capture-visible-tab": {
        const dataUrl = await tabsCaptureVisible(sender.tab?.windowId);
        return { ok: true, dataUrl };
      }

      case "get-config": {
        const baseUrl = await getConfiguredBaseUrl();
        return { ok: true, baseUrl: baseUrl ?? "" };
      }

      case "set-config": {
        const normalized = normalizeBaseUrl(msg.baseUrl);
        await storageSet(CONFIG_URL_KEY, normalized);
        const health = normalized ? await probeAdiHealth(normalized) : null;
        return { ok: true, baseUrl: normalized, health };
      }

      case "check-health": {
        const configured = await getConfiguredBaseUrl();
        try {
          const resolved = await resolveAdiBaseUrl(configured);
          const health = await probeAdiHealth(resolved);
          return { ok: true, reachable: true, baseUrl: resolved, version: health?.version ?? "" };
        } catch (error) {
          return {
            ok: true,
            reachable: false,
            baseUrl: configured ?? "https://app.adi",
            error: error instanceof Error ? error.message : "Unreachable",
          };
        }
      }

      case "list-targets": {
        const baseUrl = await resolveActiveBaseUrl();
        const data = await fetchAdiTargets(baseUrl);
        return { ok: true, ...data };
      }

      case "send-to-chat": {
        const baseUrl = await resolveActiveBaseUrl();
        const result = await deliverToChat(baseUrl, msg.request);
        return { ok: true, result };
      }

      case "open-chat": {
        if (typeof msg.url === "string" && /^https?:\/\//i.test(msg.url)) {
          await tabsCreate(msg.url);
        }
        return { ok: true };
      }

      case "get-last-target": {
        const key = await storageGet<string>(LAST_TARGET_KEY);
        return { ok: true, key };
      }

      case "set-last-target": {
        await storageSet(LAST_TARGET_KEY, msg.key);
        return { ok: true };
      }

      default:
        return { ok: false, error: "Unknown action" };
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Extension background error",
    };
  }
}

function registerContextMenu(): void {
  const ext = getExt();
  if (!ext.contextMenus) return;
  try {
    ext.contextMenus.removeAll(() => {
      ext.contextMenus?.create({
        id: CONTEXT_MENU_ID,
        title: "Capture element for ADI",
        contexts: ["page", "image", "link", "selection"],
      });
    });
  } catch {
    // Ignore duplicate menu registration during hot reload.
  }
}

const ext = getExt();

ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handleMessage(message, sender).then(sendResponse);
  return true;
});

ext.runtime.onInstalled?.addListener(() => {
  registerContextMenu();
});

ext.contextMenus?.onClicked.addListener((info, tab) => {
  if (info.menuItemId === CONTEXT_MENU_ID) {
    void startPickerOnTab(tab?.id);
  }
});

ext.commands?.onCommand.addListener((command) => {
  if (command === "start-capture") {
    void startPickerOnTab();
  }
});
