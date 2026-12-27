import type { PickerMode } from "../shared/types";
import { runtimeSendMessage, tabsQueryActive } from "./webext";

interface HealthResp {
  ok: boolean;
  reachable?: boolean;
  baseUrl?: string;
  version?: string;
  error?: string;
}

interface ConfigResp {
  ok: boolean;
  baseUrl?: string;
  health?: { ok: boolean; baseUrl: string; version?: string } | null;
}

const captureElementBtn = document.getElementById("capture-element-btn") as HTMLButtonElement;
const captureAreaBtn = document.getElementById("capture-area-btn") as HTMLButtonElement;
const saveUrlBtn = document.getElementById("save-url-btn") as HTMLButtonElement;
const urlInput = document.getElementById("server-url") as HTMLInputElement;
const statusDot = document.getElementById("status-dot") as HTMLElement;
const statusText = document.getElementById("status-text") as HTMLElement;
const feedback = document.getElementById("feedback") as HTMLElement;
const shortcutElementHint = document.getElementById("shortcut-element-hint") as HTMLElement;
const shortcutAreaHint = document.getElementById("shortcut-area-hint") as HTMLElement;

if (/Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)) {
  shortcutElementHint.textContent = "⌥⇧E";
  shortcutAreaHint.textContent = "⌥⇧A";
}

function setFeedback(text: string, isError = false) {
  feedback.textContent = text;
  feedback.classList.toggle("err", isError);
}

async function refreshHealth() {
  statusDot.className = "dot";
  statusText.textContent = "Checking…";
  try {
    const res = await runtimeSendMessage<HealthResp>({ type: "check-health" });
    if (res?.reachable) {
      statusDot.className = "dot ok";
      statusText.textContent = res.version ? `Online · v${res.version}` : "Online";
      if (!urlInput.value && res.baseUrl) {
        urlInput.placeholder = res.baseUrl;
      }
    } else {
      statusDot.className = "dot err";
      statusText.textContent = "Offline";
    }
  } catch {
    statusDot.className = "dot err";
    statusText.textContent = "Offline";
  }
}

async function loadConfig() {
  try {
    const cfg = await runtimeSendMessage<ConfigResp>({ type: "get-config" });
    if (cfg?.ok && cfg.baseUrl) {
      urlInput.value = cfg.baseUrl;
    }
  } catch {
    // Ignore storage read failure in popup.
  }
}

async function launchCapture(mode: PickerMode) {
  captureElementBtn.disabled = true;
  captureAreaBtn.disabled = true;
  setFeedback("");
  try {
    const tab = await tabsQueryActive();
    if (!tab?.id) {
      throw new Error("No active browser tab found");
    }
    const res = await runtimeSendMessage<{ ok?: boolean; error?: string }>({
      type: "start-picker",
      tabId: tab.id,
      mode,
    });
    if (!res?.ok) {
      throw new Error(res?.error || "Cannot capture on this browser page");
    }
    window.close();
  } catch (error) {
    setFeedback(
      error instanceof Error ? error.message : "Could not start capture on this page",
      true,
    );
    captureElementBtn.disabled = false;
    captureAreaBtn.disabled = false;
  }
}

captureElementBtn.addEventListener("click", () => void launchCapture("element"));
captureAreaBtn.addEventListener("click", () => void launchCapture("area"));

saveUrlBtn.addEventListener("click", async () => {
  saveUrlBtn.disabled = true;
  setFeedback("");
  try {
    const res = await runtimeSendMessage<ConfigResp>({
      type: "set-config",
      baseUrl: urlInput.value,
    });
    if (res?.ok) {
      urlInput.value = res.baseUrl ?? "";
      setFeedback(res.baseUrl ? `Saved ${res.baseUrl}` : "Reset to automatic detection");
      await refreshHealth();
    }
  } catch (error) {
    setFeedback(error instanceof Error ? error.message : "Failed to save URL", true);
  } finally {
    saveUrlBtn.disabled = false;
  }
});

void loadConfig().then(refreshHealth);
