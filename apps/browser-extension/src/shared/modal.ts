import { iconSvg } from "./icons";
import {
  copyPngToClipboardOrDownload,
  dataUrlToBlob,
  formatBytes,
  triggerPngDownload,
} from "./image";
import type {
  AgentChatOption,
  CapturedImage,
  CaptureHostBridge,
  ChatTarget,
  DestinationOption,
  SendToChatResult,
} from "./types";

export interface CaptureModalCallbacks {
  onRetake: () => void;
  onClose: () => void;
}

export interface CaptureModalHandle {
  close(): void;
}

const NEW_CHAT_KEY = "__new__";

function formatRelativeAge(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d`;
  try {
    return new Date(timestampMs).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

/**
 * Post-capture action modal rendered inside the Shadow DOM.
 *
 * Flow:
 * 1. Preview + Copy image / Save PNG.
 * 2. Pick Agent or Custom Chat (ordered like the ADI sidebar: featured/starred agents, custom
 *    chats, then all agents).
 * 3. For an agent, pick which chat to send to — defaults automatically to the latest active
 *    (running -> starred -> most recent) chat, or `+ New chat`.
 * 4. Page URL and element selector are always attached automatically.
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

  // Step 1: Select Agent or Custom Chat (matching ADI sidebar)
  const destGroup = document.createElement("div");
  destGroup.className = "field-group";

  const destHeader = document.createElement("div");
  destHeader.className = "section-label";
  const destLabel = document.createElement("span");
  destLabel.textContent = "Agent or chat";
  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "btn quiet";
  refreshBtn.style.padding = "2px 6px";
  refreshBtn.style.fontSize = "12px";
  refreshBtn.innerHTML = `${iconSvg("refresh-cw", 14)}<span>Refresh</span>`;
  destHeader.append(destLabel, refreshBtn);

  const searchWrap = document.createElement("div");
  searchWrap.className = "search-wrap";
  const searchIcon = document.createElement("span");
  searchIcon.className = "search-ico";
  searchIcon.innerHTML = iconSvg("search", 14);
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "input";
  searchInput.placeholder = "Filter agents and chats…";
  searchInput.setAttribute("aria-label", "Filter agents and chats");
  searchWrap.append(searchIcon, searchInput);

  const destList = document.createElement("div");
  destList.className = "target-list";
  destList.setAttribute("role", "listbox");
  destList.setAttribute("aria-label", "ADI agent or chat room");

  destGroup.append(destHeader, searchWrap, destList);

  // Step 2: Select Chat for the chosen agent (latest active auto-selected, plus New chat)
  const chatGroup = document.createElement("div");
  chatGroup.className = "field-group";
  chatGroup.style.display = "none";

  const chatHeader = document.createElement("div");
  chatHeader.className = "section-label";
  const chatLabel = document.createElement("span");
  chatLabel.textContent = "Chat";
  const newChatQuickBtn = document.createElement("button");
  newChatQuickBtn.type = "button";
  newChatQuickBtn.className = "btn quiet";
  newChatQuickBtn.style.padding = "2px 6px";
  newChatQuickBtn.style.fontSize = "12px";
  newChatQuickBtn.innerHTML = `${iconSvg("plus", 14)}<span>New chat</span>`;
  chatHeader.append(chatLabel, newChatQuickBtn);

  const chatList = document.createElement("div");
  chatList.className = "chat-list";
  chatList.setAttribute("role", "listbox");
  chatList.setAttribute("aria-label", "Agent chat thread");

  chatGroup.append(chatHeader, chatList);

  // Optional Note (page URL and element selector are always included automatically)
  const noteGroup = document.createElement("div");
  noteGroup.className = "field-group";
  const noteLabel = document.createElement("label");
  noteLabel.className = "section-label";
  noteLabel.textContent = "Note (optional)";
  const noteInput = document.createElement("textarea");
  noteInput.className = "textarea";
  noteInput.placeholder = "Add instructions or context for ADI…";
  noteGroup.append(noteLabel, noteInput);

  const statusWrap = document.createElement("div");
  statusWrap.style.display = "none";

  body.append(previewFrame, destGroup, chatGroup, noteGroup, statusWrap);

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
  let destinations: DestinationOption[] = [];
  let selectedDestKey: string | null = null;
  let loadingDests = false;
  let destError: string | null = null;

  // Per-agent chat cache and current selection state.
  const chatsCache = new Map<string, AgentChatOption[]>();
  let loadingChatsForKey: string | null = null;
  let chatError: string | null = null;
  let selectedChatKey: string = NEW_CHAT_KEY;

  let sending = false;
  let sentResult: SendToChatResult | null = null;

  function selectedDestination(): DestinationOption | undefined {
    return destinations.find((d) => d.key === selectedDestKey);
  }

  function currentAgentChats(): AgentChatOption[] {
    const dest = selectedDestination();
    if (!dest || dest.kind !== "agent") return [];
    return chatsCache.get(dest.key) ?? [];
  }

  function resolveSendTarget(): ChatTarget | null {
    const dest = selectedDestination();
    if (!dest) return null;

    if (dest.kind === "custom" && dest.roomId) {
      return {
        key: dest.key,
        kind: "custom",
        title: dest.title,
        subtitle: dest.subtitle,
        roomId: dest.roomId,
        source: dest.source,
      };
    }

    if (dest.kind === "agent" && dest.agent) {
      if (selectedChatKey !== NEW_CHAT_KEY) {
        const chosen = currentAgentChats().find((c) => c.key === selectedChatKey);
        if (chosen?.runId) {
          return {
            key: `${dest.key}:${chosen.runId}`,
            kind: "thread",
            title: chosen.title,
            subtitle: dest.title,
            agent: dest.agent,
            runId: chosen.runId,
            source: dest.source,
          };
        }
      }
      return {
        key: `${dest.key}:new`,
        kind: "agent",
        title: dest.title,
        subtitle: "New chat",
        agent: dest.agent,
        source: dest.source,
      };
    }

    return null;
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
    const dest = selectedDestination();
    const target = resolveSendTarget();
    const waitingChats = dest?.kind === "agent" && loadingChatsForKey === dest.key;
    sendBtn.disabled = sending || loadingDests || waitingChats || !target;
    if (sending) {
      sendBtn.innerHTML = `<span>Sending…</span>`;
    } else if (sentResult) {
      sendBtn.innerHTML = `${iconSvg("check", 16)}<span>Send again</span>`;
    } else if (target?.kind === "agent") {
      sendBtn.innerHTML = `${iconSvg("arrow-up", 16)}<span>Start new chat</span>`;
    } else {
      sendBtn.innerHTML = `${iconSvg("arrow-up", 16)}<span>Send to ADI chat</span>`;
    }
  }

  function renderChatList() {
    const dest = selectedDestination();
    if (!dest || dest.kind !== "agent") {
      chatGroup.style.display = "none";
      updateSendButton();
      return;
    }

    chatGroup.style.display = "flex";
    chatLabel.textContent = `Chat · ${dest.title}`;
    chatList.innerHTML = "";

    if (loadingChatsForKey === dest.key) {
      const empty = document.createElement("div");
      empty.className = "target-empty";
      empty.textContent = "Loading chats…";
      chatList.appendChild(empty);
      updateSendButton();
      return;
    }

    if (chatError) {
      const empty = document.createElement("div");
      empty.className = "target-empty";
      const msg = document.createElement("span");
      msg.textContent = chatError;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "btn";
      retry.textContent = "Retry";
      retry.addEventListener("click", () => void loadAgentChats(dest, true));
      empty.append(msg, retry);
      chatList.appendChild(empty);
      updateSendButton();
      return;
    }

    const chats = chatsCache.get(dest.key) ?? [];

    // Option to start a fresh chat with this agent.
    const newRow = document.createElement("button");
    newRow.type = "button";
    newRow.className = "target-item";
    newRow.setAttribute("role", "option");
    newRow.setAttribute("aria-selected", String(selectedChatKey === NEW_CHAT_KEY));

    const newIco = document.createElement("span");
    newIco.className = "ico";
    newIco.innerHTML = iconSvg("plus", 14);

    const newText = document.createElement("span");
    newText.className = "target-text";
    const newTitle = document.createElement("span");
    newTitle.className = "target-title";
    newTitle.textContent = `New chat with ${dest.title}`;
    newText.appendChild(newTitle);
    newRow.append(newIco, newText);
    newRow.addEventListener("click", () => {
      selectedChatKey = NEW_CHAT_KEY;
      renderChatList();
    });
    chatList.appendChild(newRow);

    for (const chat of chats) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "target-item";
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(selectedChatKey === chat.key));

      const ico = document.createElement("span");
      ico.className = "ico";
      ico.innerHTML = iconSvg("message-square", 14);

      const textWrap = document.createElement("span");
      textWrap.className = "target-text";
      const titleRow = document.createElement("span");
      titleRow.className = "target-title";
      if (chat.running) {
        const liveDot = document.createElement("span");
        liveDot.className = "dot-live";
        titleRow.appendChild(liveDot);
      }
      const titleSpan = document.createElement("span");
      titleSpan.textContent = chat.title;
      titleRow.appendChild(titleSpan);
      textWrap.appendChild(titleRow);

      const right = document.createElement("span");
      right.className = "target-meta-right";
      if (chat.starred) {
        const star = document.createElement("span");
        star.className = "star-ico";
        star.innerHTML = iconSvg("star", 14);
        right.appendChild(star);
      }
      const age = formatRelativeAge(chat.lastActivity);
      if (age) {
        const ageSpan = document.createElement("span");
        ageSpan.textContent = age;
        right.appendChild(ageSpan);
      }

      row.append(ico, textWrap, right);
      row.addEventListener("click", () => {
        selectedChatKey = chat.key;
        renderChatList();
      });
      chatList.appendChild(row);
    }

    updateSendButton();
  }

  async function loadAgentChats(dest: DestinationOption, force = false) {
    if (dest.kind !== "agent" || !dest.agent) {
      renderChatList();
      return;
    }

    if (!force && chatsCache.has(dest.key)) {
      const cached = chatsCache.get(dest.key) ?? [];
      selectedChatKey = cached.length > 0 ? cached[0].key : NEW_CHAT_KEY;
      chatError = null;
      renderChatList();
      return;
    }

    loadingChatsForKey = dest.key;
    chatError = null;
    renderChatList();

    try {
      const res = await bridge.listAgentChats(dest.agent, dest.source);
      if (closed) return;
      chatsCache.set(dest.key, res.chats);
      if (selectedDestKey === dest.key) {
        loadingChatsForKey = null;
        // Auto-select the latest active chat (running -> starred -> most recent), or New chat.
        selectedChatKey = res.chats.length > 0 ? res.chats[0].key : NEW_CHAT_KEY;
        renderChatList();
      }
    } catch (error) {
      if (closed) return;
      if (selectedDestKey === dest.key) {
        loadingChatsForKey = null;
        chatError = error instanceof Error ? error.message : "Could not load chats";
        selectedChatKey = NEW_CHAT_KEY;
        renderChatList();
      }
    }
  }

  function selectDestination(dest: DestinationOption) {
    selectedDestKey = dest.key;
    void bridge.setLastDestinationKey?.(dest.key).catch(() => {});
    renderDestinations();
    if (dest.kind === "agent") {
      void loadAgentChats(dest);
    } else {
      chatError = null;
      loadingChatsForKey = null;
      renderChatList();
    }
  }

  function renderDestinations() {
    destList.innerHTML = "";

    if (loadingDests) {
      const empty = document.createElement("div");
      empty.className = "target-empty";
      empty.textContent = "Loading ADI agents and chats…";
      destList.appendChild(empty);
      updateSendButton();
      return;
    }

    if (destError) {
      const empty = document.createElement("div");
      empty.className = "target-empty";
      const msg = document.createElement("span");
      msg.textContent = destError;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "btn";
      retry.textContent = "Retry";
      retry.addEventListener("click", () => void loadDestinations(true));
      empty.append(msg, retry);
      destList.appendChild(empty);
      updateSendButton();
      return;
    }

    const query = searchInput.value.trim().toLowerCase();
    const filtered = query
      ? destinations.filter(
          (d) =>
            d.title.toLowerCase().includes(query) ||
            d.subtitle.toLowerCase().includes(query) ||
            (d.agent?.toLowerCase().includes(query) ?? false) ||
            (d.source?.toLowerCase().includes(query) ?? false),
        )
      : destinations;

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "target-empty";
      empty.textContent = query ? "No matching agents or chats." : "No agents available.";
      destList.appendChild(empty);
      updateSendButton();
      return;
    }

    const starredAgents = filtered.filter((d) => d.kind === "agent" && d.starred);
    const customChats = filtered.filter((d) => d.kind === "custom");
    const otherAgents = filtered.filter((d) => d.kind === "agent" && !d.starred);

    const appendGroup = (heading: string, items: DestinationOption[]) => {
      if (items.length === 0) return;
      const label = document.createElement("div");
      label.className = "target-group-label";
      label.textContent = heading;
      destList.appendChild(label);

      for (const item of items) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "target-item";
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(item.key === selectedDestKey));

        const ico = document.createElement("span");
        ico.className = "ico";
        ico.innerHTML = iconSvg(item.kind === "custom" ? "users" : "bot", 14);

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

        textWrap.appendChild(titleRow);
        if (item.kind === "custom" && item.subtitle) {
          const sub = document.createElement("span");
          sub.className = "target-sub";
          sub.textContent = item.subtitle;
          textWrap.appendChild(sub);
        }

        const right = document.createElement("span");
        right.className = "target-meta-right";
        if (item.source) {
          const pill = document.createElement("span");
          pill.className = "node-pill";
          pill.textContent = item.source;
          right.appendChild(pill);
        }
        if (item.kind === "agent" && item.starred) {
          const star = document.createElement("span");
          star.className = "star-ico";
          star.innerHTML = iconSvg("star", 14);
          right.appendChild(star);
        }

        row.append(ico, textWrap, right);
        row.addEventListener("click", () => selectDestination(item));
        destList.appendChild(row);
      }
    };

    appendGroup("Starred agents", starredAgents);
    appendGroup("Custom chats", customChats);
    appendGroup("All agents", otherAgents);
    updateSendButton();
  }

  async function loadDestinations(forceRefresh = false) {
    loadingDests = true;
    destError = null;
    if (forceRefresh) chatsCache.clear();
    renderDestinations();
    try {
      const [res, lastKey] = await Promise.all([
        bridge.listDestinations(),
        bridge.getLastDestinationKey?.().catch(() => null) ?? Promise.resolve(null),
      ]);
      if (closed) return;
      destinations = res.destinations;
      const initial =
        (lastKey && destinations.find((d) => d.key === lastKey)) ??
        (selectedDestKey && destinations.find((d) => d.key === selectedDestKey)) ??
        destinations[0];
      loadingDests = false;
      if (initial) {
        selectedDestKey = initial.key;
        renderDestinations();
        if (initial.kind === "agent") {
          void loadAgentChats(initial, forceRefresh);
        } else {
          renderChatList();
        }
      } else {
        renderDestinations();
      }
    } catch (error) {
      if (closed) return;
      loadingDests = false;
      destError = error instanceof Error ? error.message : "Could not load ADI agents";
      renderDestinations();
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
    const target = resolveSendTarget();
    if (!target || sending) return;
    sending = true;
    updateSendButton();
    try {
      const result = await bridge.sendToChat({
        target,
        imageDataUrl: image.dataUrl,
        filename: image.filename,
        note: noteInput.value,
        meta: image.meta,
      });
      if (closed) return;
      sentResult = result;
      if (selectedDestKey) {
        void bridge.setLastDestinationKey?.(selectedDestKey).catch(() => {});
      }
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
  refreshBtn.addEventListener("click", () => void loadDestinations(true));
  newChatQuickBtn.addEventListener("click", () => {
    selectedChatKey = NEW_CHAT_KEY;
    renderChatList();
  });
  searchInput.addEventListener("input", renderDestinations);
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
  void loadDestinations();

  return { close };
}
