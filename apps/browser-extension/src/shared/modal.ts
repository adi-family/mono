import { iconSvg } from "./icons";
import {
  copyPngToClipboardOrDownload,
  dataUrlToBlob,
  formatBytes,
  triggerPngDownload,
} from "./image";
import type { CapturedImage, CaptureHostBridge, ChatTarget, SendToChatResult } from "./types";

export interface CaptureModalCallbacks {
  onRetake: () => void;
  onClose: () => void;
}

export interface CaptureModalHandle {
  close(): void;
}

/**
 * Post-capture action modal rendered inside the Shadow DOM.
 * Provides immediate Copy PNG, Download PNG, and Send straight to any ADI chat (recent agent
 * thread, custom chat room, or new agent chat) with optional note and URL/selector context.
 */
export function openCaptureModal(
  shadow: ShadowRoot,
  image: CapturedImage,
  bridge: CaptureHostBridge,
  callbacks: CaptureModalCallbacks,
): CaptureModalHandle {
  const scrim = document.createElement("div");
  scrim.className = "scrim";
  scrim.setAttribute("role", "dialog");
  scrim.setAttribute("aria-modal", "true");
  scrim.setAttribute("aria-label", "Captured screenshot");

  const dialog = document.createElement("div");
  dialog.className = "dialog";

  // Header
  const head = document.createElement("div");
  head.className = "dialog-head";

  const titleWrap = document.createElement("div");
  const title = document.createElement("h2");
  title.className = "dialog-title";
  title.innerHTML = `${iconSvg("camera", 16)}<span>Capture</span>`;
  const metaLine = document.createElement("div");
  metaLine.className = "dialog-meta";
  metaLine.textContent = `${image.width} × ${image.height} · ${formatBytes(image.bytes)}`;
  titleWrap.append(title, metaLine);

  const headActions = document.createElement("div");
  headActions.className = "dialog-head-actions";

  const retakeBtn = document.createElement("button");
  retakeBtn.type = "button";
  retakeBtn.className = "btn quiet";
  retakeBtn.innerHTML = `${iconSvg("crop", 14)}<span>Retake</span>`;

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "btn quiet icon-only";
  closeBtn.setAttribute("aria-label", "Close");
  closeBtn.innerHTML = iconSvg("x", 16);

  headActions.append(retakeBtn, closeBtn);
  head.append(titleWrap, headActions);

  // Body
  const body = document.createElement("div");
  body.className = "dialog-body";

  // Preview + quick Copy / Download row
  const previewFrame = document.createElement("div");
  previewFrame.className = "preview-frame";

  const previewStage = document.createElement("div");
  previewStage.className = "preview-stage";
  const img = document.createElement("img");
  img.src = image.dataUrl;
  img.alt = "Captured element screenshot";
  previewStage.appendChild(img);

  const previewFoot = document.createElement("div");
  previewFoot.className = "preview-foot";
  const selectorEl = document.createElement("span");
  selectorEl.className = "preview-selector";
  selectorEl.textContent = image.meta.selector;
  selectorEl.title = image.meta.selector;

  const quickActions = document.createElement("div");
  quickActions.className = "quick-actions";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "btn";
  copyBtn.innerHTML = `${iconSvg("copy", 14)}<span>Copy image</span>`;

  const downloadBtn = document.createElement("button");
  downloadBtn.type = "button";
  downloadBtn.className = "btn quiet";
  downloadBtn.innerHTML = `${iconSvg("download", 14)}<span>Save PNG</span>`;

  quickActions.append(copyBtn, downloadBtn);
  previewFoot.append(selectorEl, quickActions);
  previewFrame.append(previewStage, previewFoot);

  // Send to ADI chat target selector
  const targetGroup = document.createElement("div");
  targetGroup.className = "field-group";

  const targetHeader = document.createElement("div");
  targetHeader.className = "section-label";
  const targetLabel = document.createElement("span");
  targetLabel.textContent = "Send to ADI chat";
  const refreshTargetsBtn = document.createElement("button");
  refreshTargetsBtn.type = "button";
  refreshTargetsBtn.className = "btn quiet";
  refreshTargetsBtn.style.padding = "2px 6px";
  refreshTargetsBtn.style.fontSize = "12px";
  refreshTargetsBtn.innerHTML = `${iconSvg("refresh-cw", 14)}<span>Refresh</span>`;
  targetHeader.append(targetLabel, refreshTargetsBtn);

  const searchWrap = document.createElement("div");
  searchWrap.className = "search-wrap";
  const searchIcon = document.createElement("span");
  searchIcon.className = "search-ico";
  searchIcon.innerHTML = iconSvg("search", 14);
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "input";
  searchInput.placeholder = "Filter chats and agents…";
  searchInput.setAttribute("aria-label", "Filter chats and agents");
  searchWrap.append(searchIcon, searchInput);

  const targetList = document.createElement("div");
  targetList.className = "target-list";
  targetList.setAttribute("role", "listbox");
  targetList.setAttribute("aria-label", "ADI chat destination");

  targetGroup.append(targetHeader, searchWrap, targetList);

  // Note + page context checkbox
  const noteGroup = document.createElement("div");
  noteGroup.className = "field-group";
  const noteLabel = document.createElement("label");
  noteLabel.className = "section-label";
  noteLabel.textContent = "Note (optional)";
  const noteInput = document.createElement("textarea");
  noteInput.className = "textarea";
  noteInput.placeholder = "Add instructions or context for ADI…";
  noteGroup.append(noteLabel, noteInput);

  const contextRow = document.createElement("label");
  contextRow.className = "check-row";
  const contextCheckbox = document.createElement("input");
  contextCheckbox.type = "checkbox";
  contextCheckbox.checked = true;
  const contextText = document.createElement("span");
  contextText.textContent = "Include page URL and element selector";
  contextRow.append(contextCheckbox, contextText);

  const statusWrap = document.createElement("div");
  statusWrap.style.display = "none";

  body.append(previewFrame, targetGroup, noteGroup, contextRow, statusWrap);

  // Footer
  const foot = document.createElement("div");
  foot.className = "dialog-foot";

  const cancelFootBtn = document.createElement("button");
  cancelFootBtn.type = "button";
  cancelFootBtn.className = "btn quiet";
  cancelFootBtn.textContent = "Close";

  const sendBtn = document.createElement("button");
  sendBtn.type = "button";
  sendBtn.className = "btn primary";
  sendBtn.disabled = true;
  sendBtn.innerHTML = `${iconSvg("arrow-up", 16)}<span>Send to ADI chat</span>`;

  foot.append(cancelFootBtn, sendBtn);
  dialog.append(head, body, foot);
  scrim.appendChild(dialog);
  shadow.appendChild(scrim);

  let closed = false;
  let allTargets: ChatTarget[] = [];
  let selectedKey: string | null = null;
  let loadingTargets = false;
  let sending = false;
  let sentResult: SendToChatResult | null = null;
  let targetError: string | null = null;

  function selectedTarget(): ChatTarget | undefined {
    return allTargets.find((t) => t.key === selectedKey);
  }

  function showStatus(
    kind: "ok" | "err",
    message: string,
    action?: { label: string; onClick: () => void },
  ) {
    statusWrap.style.display = "block";
    statusWrap.innerHTML = "";
    const line = document.createElement("div");
    line.className = `status-line ${kind}`;

    const left = document.createElement("div");
    left.className = "status-left";
    const dot = document.createElement("span");
    dot.className = kind === "ok" ? "dot-ok" : "dot-err";
    const text = document.createElement("span");
    text.textContent = message;
    left.append(dot, text);
    line.appendChild(left);

    if (action) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn";
      btn.innerHTML = `<span>${action.label}</span>${iconSvg("external-link", 14)}`;
      btn.addEventListener("click", action.onClick);
      line.appendChild(btn);
    }

    statusWrap.appendChild(line);
  }

  function updateSendButton() {
    const target = selectedTarget();
    sendBtn.disabled = sending || loadingTargets || !target;
    if (sending) {
      sendBtn.innerHTML = `<span>Sending…</span>`;
    } else if (sentResult) {
      sendBtn.innerHTML = `${iconSvg("check", 16)}<span>Send again</span>`;
    } else {
      sendBtn.innerHTML = `${iconSvg("arrow-up", 16)}<span>Send to ADI chat</span>`;
    }
  }

  function renderTargets() {
    targetList.innerHTML = "";

    if (loadingTargets) {
      const empty = document.createElement("div");
      empty.className = "target-empty";
      empty.textContent = "Loading ADI chats…";
      targetList.appendChild(empty);
      updateSendButton();
      return;
    }

    if (targetError) {
      const empty = document.createElement("div");
      empty.className = "target-empty";
      const msg = document.createElement("span");
      msg.textContent = targetError;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "btn";
      retry.textContent = "Retry";
      retry.addEventListener("click", () => void loadTargets());
      empty.append(msg, retry);
      targetList.appendChild(empty);
      updateSendButton();
      return;
    }

    const query = searchInput.value.trim().toLowerCase();
    const filtered = query
      ? allTargets.filter(
          (t) =>
            t.title.toLowerCase().includes(query) ||
            t.subtitle.toLowerCase().includes(query) ||
            (t.agent?.toLowerCase().includes(query) ?? false),
        )
      : allTargets;

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "target-empty";
      empty.textContent = query ? "No matching chats or agents." : "No chats or agents available.";
      targetList.appendChild(empty);
      updateSendButton();
      return;
    }

    if (!selectedKey || !allTargets.some((t) => t.key === selectedKey)) {
      selectedKey = filtered[0].key;
    }

    const recent = filtered.filter((t) => t.kind === "thread" || t.kind === "custom");
    const agents = filtered.filter((t) => t.kind === "agent");

    const appendGroup = (heading: string, items: ChatTarget[]) => {
      if (items.length === 0) return;
      const label = document.createElement("div");
      label.className = "target-group-label";
      label.textContent = heading;
      targetList.appendChild(label);

      for (const item of items) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "target-item";
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(item.key === selectedKey));

        const iconName =
          item.kind === "agent" ? "bot" : item.kind === "custom" ? "users" : "message-square";
        const ico = document.createElement("span");
        ico.className = "ico";
        ico.innerHTML = iconSvg(iconName, 14);

        const textWrap = document.createElement("span");
        textWrap.className = "target-text";

        const titleRow = document.createElement("span");
        titleRow.className = "target-title";
        if (item.running) {
          const liveDot = document.createElement("span");
          liveDot.className = "dot-live";
          titleRow.appendChild(liveDot);
        }
        const titleText = document.createElement("span");
        titleText.textContent = item.title;
        titleRow.appendChild(titleText);

        const sub = document.createElement("span");
        sub.className = "target-sub";
        sub.textContent = item.subtitle;

        textWrap.append(titleRow, sub);
        row.append(ico, textWrap);

        row.addEventListener("click", () => {
          selectedKey = item.key;
          void bridge.setLastTargetKey?.(item.key).catch(() => {});
          renderTargets();
        });

        targetList.appendChild(row);
      }
    };

    appendGroup("Recent chats", recent);
    appendGroup("New chat with agent", agents);
    updateSendButton();
  }

  async function loadTargets() {
    loadingTargets = true;
    targetError = null;
    renderTargets();
    try {
      const [res, lastKey] = await Promise.all([
        bridge.listTargets(),
        bridge.getLastTargetKey?.().catch(() => null) ?? Promise.resolve(null),
      ]);
      if (closed) return;
      allTargets = res.targets;
      if (lastKey && allTargets.some((t) => t.key === lastKey)) {
        selectedKey = lastKey;
      } else if (!selectedKey && allTargets.length > 0) {
        selectedKey = allTargets[0].key;
      }
    } catch (error) {
      if (closed) return;
      targetError = error instanceof Error ? error.message : "Could not load ADI chats";
    } finally {
      if (!closed) {
        loadingTargets = false;
        renderTargets();
      }
    }
  }

  async function handleCopy() {
    copyBtn.disabled = true;
    try {
      const result = bridge.copyImage
        ? await bridge.copyImage(image)
        : await copyPngToClipboardOrDownload(image.dataUrl, image.filename);
      if (closed) return;
      if (result.method === "clipboard") {
        copyBtn.innerHTML = `${iconSvg("check", 14)}<span>Copied</span>`;
        showStatus("ok", "Screenshot copied to clipboard.");
      } else {
        copyBtn.innerHTML = `${iconSvg("download", 14)}<span>Saved PNG</span>`;
        showStatus("ok", "Clipboard unavailable on this page — downloaded PNG instead.");
      }
      setTimeout(() => {
        if (!closed) {
          copyBtn.innerHTML = `${iconSvg("copy", 14)}<span>Copy image</span>`;
        }
      }, 2200);
    } catch (error) {
      if (closed) return;
      showStatus("err", error instanceof Error ? error.message : "Could not copy image");
    } finally {
      if (!closed) copyBtn.disabled = false;
    }
  }

  function handleDownload() {
    const blob = dataUrlToBlob(image.dataUrl, "image/png");
    triggerPngDownload(blob, image.filename);
    showStatus("ok", `Saved ${image.filename}.`);
  }

  async function handleSend() {
    const target = selectedTarget();
    if (!target || sending) return;
    sending = true;
    updateSendButton();
    try {
      const result = await bridge.sendToChat({
        target,
        imageDataUrl: image.dataUrl,
        filename: image.filename,
        note: noteInput.value,
        includeContext: contextCheckbox.checked,
        meta: image.meta,
      });
      if (closed) return;
      sentResult = result;
      void bridge.setLastTargetKey?.(target.key).catch(() => {});
      showStatus("ok", `Sent to ${target.title}.`, {
        label: "Open chat",
        onClick: () => {
          bridge.openChat(result);
          close();
        },
      });
    } catch (error) {
      if (closed) return;
      showStatus("err", error instanceof Error ? error.message : "Failed to send to ADI chat");
    } finally {
      if (!closed) {
        sending = false;
        updateSendButton();
      }
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    window.removeEventListener("keydown", onKeyDown, true);
    scrim.remove();
    callbacks.onClose();
  }

  function onKeyDown(event: KeyboardEvent) {
    if (closed) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void handleSend();
    }
  }

  copyBtn.addEventListener("click", () => void handleCopy());
  downloadBtn.addEventListener("click", handleDownload);
  sendBtn.addEventListener("click", () => void handleSend());
  refreshTargetsBtn.addEventListener("click", () => void loadTargets());
  searchInput.addEventListener("input", renderTargets);
  closeBtn.addEventListener("click", close);
  cancelFootBtn.addEventListener("click", close);
  retakeBtn.addEventListener("click", () => {
    if (closed) return;
    closed = true;
    window.removeEventListener("keydown", onKeyDown, true);
    scrim.remove();
    callbacks.onRetake();
  });
  scrim.addEventListener("click", (event) => {
    if (event.target === scrim) close();
  });

  window.addEventListener("keydown", onKeyDown, true);
  void loadTargets();

  return { close };
}
