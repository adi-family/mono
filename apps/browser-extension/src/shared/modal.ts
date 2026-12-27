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
  CaptureMode,
  ChatTarget,
  DestinationOption,
  SendToChatResult,
  TaskContextResponse,
  TaskDefaults,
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
 * Defaults to **Create task** so captured screenshots turn into actionable tasks immediately,
 * while keeping **Send to chat** one click away in the segmented mode switcher.
 *
 * Flow:
 * 1. Preview + Copy image / Save PNG.
 * 2. Segmented control: `Create task` (default) | `Send to chat`.
 * 3a. Create task: Title (auto-focused), Machine (when paired nodes exist), Project, Assignee,
 *     optional Tag, and optional Details. Screenshot, page URL, and selector are attached automatically.
 * 3b. Send to chat: Agent or Custom Chat (ordered like the ADI sidebar), latest active chat or
 *     `+ New chat`, and optional Note.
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

  const isAreaCapture =
    image.meta.kind === "area" ||
    image.meta.selector === "region" ||
    image.meta.selector === "area";

  const previewStage = document.createElement("div");
  previewStage.className = "preview-stage";
  const img = document.createElement("img");
  img.src = image.dataUrl;
  img.alt = isAreaCapture ? "Captured area screenshot" : "Captured element screenshot";
  previewStage.appendChild(img);

  const previewFoot = document.createElement("div");
  previewFoot.className = "preview-foot";
  const selectorEl = document.createElement("span");
  selectorEl.className = isAreaCapture ? "preview-selector is-area" : "preview-selector";
  selectorEl.textContent = isAreaCapture ? "Selected area" : image.meta.selector;
  selectorEl.title = isAreaCapture ? "Selected area" : image.meta.selector;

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

  // Segmented mode switcher: Create task (default) | Send to chat
  const modeSwitch = document.createElement("div");
  modeSwitch.className = "seg-control";
  modeSwitch.setAttribute("role", "tablist");
  modeSwitch.setAttribute("aria-label", "Capture action");

  const taskModeBtn = document.createElement("button");
  taskModeBtn.type = "button";
  taskModeBtn.className = "seg-btn";
  taskModeBtn.setAttribute("role", "tab");
  taskModeBtn.setAttribute("aria-selected", "true");
  taskModeBtn.innerHTML = `${iconSvg("list-tree", 14)}<span>Create task</span>`;

  const chatModeBtn = document.createElement("button");
  chatModeBtn.type = "button";
  chatModeBtn.className = "seg-btn";
  chatModeBtn.setAttribute("role", "tab");
  chatModeBtn.setAttribute("aria-selected", "false");
  chatModeBtn.innerHTML = `${iconSvg("message-square", 14)}<span>Send to chat</span>`;

  modeSwitch.append(taskModeBtn, chatModeBtn);

  // ---- Task creation panel (default) --------------------------------------------------
  const taskPanel = document.createElement("div");
  taskPanel.className = "mode-panel";
  taskPanel.setAttribute("role", "tabpanel");
  taskPanel.setAttribute("aria-label", "Create task");

  const taskTitleGroup = document.createElement("div");
  taskTitleGroup.className = "field-group";

  const taskTitleHeader = document.createElement("div");
  taskTitleHeader.className = "section-label";
  const taskTitleLabel = document.createElement("label");
  taskTitleLabel.textContent = "Title";
  const taskRefreshBtn = document.createElement("button");
  taskRefreshBtn.type = "button";
  taskRefreshBtn.className = "btn quiet";
  taskRefreshBtn.style.padding = "2px 6px";
  taskRefreshBtn.style.fontSize = "12px";
  taskRefreshBtn.innerHTML = `${iconSvg("refresh-cw", 14)}<span>Refresh</span>`;
  taskTitleHeader.append(taskTitleLabel, taskRefreshBtn);

  const taskTitleInput = document.createElement("input");
  taskTitleInput.type = "text";
  taskTitleInput.className = "input";
  taskTitleInput.placeholder = "What needs to be done?";
  taskTitleInput.setAttribute("aria-label", "Task title");
  taskTitleGroup.append(taskTitleHeader, taskTitleInput);

  const taskErrorBanner = document.createElement("div");
  taskErrorBanner.className = "inline-error";
  taskErrorBanner.style.display = "none";

  const taskMetaRow1 = document.createElement("div");
  taskMetaRow1.className = "field-row";

  const machineGroup = document.createElement("div");
  machineGroup.className = "field-group";
  machineGroup.style.display = "none";
  const machineLabel = document.createElement("label");
  machineLabel.className = "section-label";
  machineLabel.textContent = "Machine";
  const machineSelect = document.createElement("select");
  machineSelect.className = "select";
  machineSelect.setAttribute("aria-label", "Machine");
  machineGroup.append(machineLabel, machineSelect);

  const projectGroup = document.createElement("div");
  projectGroup.className = "field-group";
  const projectLabel = document.createElement("label");
  projectLabel.className = "section-label";
  projectLabel.textContent = "Project";
  const projectSelect = document.createElement("select");
  projectSelect.className = "select";
  projectSelect.setAttribute("aria-label", "Project");
  projectGroup.append(projectLabel, projectSelect);

  const assigneeGroup = document.createElement("div");
  assigneeGroup.className = "field-group";
  const assigneeLabel = document.createElement("label");
  assigneeLabel.className = "section-label";
  assigneeLabel.textContent = "Assignee";
  const assigneeSelect = document.createElement("select");
  assigneeSelect.className = "select";
  assigneeSelect.setAttribute("aria-label", "Assignee");
  assigneeGroup.append(assigneeLabel, assigneeSelect);

  const tagGroup = document.createElement("div");
  tagGroup.className = "field-group";
  const tagLabel = document.createElement("label");
  tagLabel.className = "section-label";
  tagLabel.textContent = "Tag (optional)";
  const tagInput = document.createElement("input");
  tagInput.type = "text";
  tagInput.className = "input";
  tagInput.placeholder = "e.g. ui, bug";
  tagInput.setAttribute("aria-label", "Tag");
  tagGroup.append(tagLabel, tagInput);

  const taskMetaRow2 = document.createElement("div");
  taskMetaRow2.className = "field-row";

  // Default 2-column layout when no remote machines exist: [Project | Assignee] + [Tag].
  // When paired fleet nodes exist: [Machine | Project] + [Assignee | Tag].
  taskMetaRow1.append(projectGroup, assigneeGroup);
  taskMetaRow2.className = "field-row single";
  taskMetaRow2.append(tagGroup);

  taskPanel.append(taskTitleGroup, taskErrorBanner, taskMetaRow1, taskMetaRow2);

  // ---- Chat delivery panel (secondary) ------------------------------------------------
  const chatPanel = document.createElement("div");
  chatPanel.className = "mode-panel";
  chatPanel.setAttribute("role", "tabpanel");
  chatPanel.setAttribute("aria-label", "Send to chat");
  chatPanel.style.display = "none";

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
  chatPanel.append(destGroup, chatGroup);

  // Shared Details / Note field (preserved if the user switches between Task and Chat)
  const noteGroup = document.createElement("div");
  noteGroup.className = "field-group";
  const noteLabelRow = document.createElement("div");
  noteLabelRow.className = "section-label";
  const noteLabelText = document.createElement("span");
  noteLabelText.textContent = "Details (optional)";
  const noteHint = document.createElement("span");
  noteHint.className = "section-hint";
  noteHint.textContent = isAreaCapture
    ? "Screenshot & area attached"
    : "Screenshot & element attached";
  noteLabelRow.append(noteLabelText, noteHint);

  const noteInput = document.createElement("textarea");
  noteInput.className = "textarea";
  noteInput.placeholder = "Add context, expected behavior, or instructions…";
  noteGroup.append(noteLabelRow, noteInput);

  const statusWrap = document.createElement("div");
  statusWrap.style.display = "none";

  body.append(previewFrame, modeSwitch, taskPanel, chatPanel, noteGroup, statusWrap);

  // Footer
  const foot = document.createElement("div");
  foot.className = "dialog-foot";

  const cancelFootBtn = document.createElement("button");
  cancelFootBtn.type = "button";
  cancelFootBtn.className = "btn quiet";
  cancelFootBtn.textContent = "Close";

  const submitBtn = document.createElement("button");
  submitBtn.type = "button";
  submitBtn.className = "btn primary";
  submitBtn.disabled = true;
  submitBtn.innerHTML = `${iconSvg("plus", 16)}<span>Create task</span>`;

  foot.append(cancelFootBtn, submitBtn);
  dialog.append(head, body, foot);
  scrim.appendChild(dialog);
  shadow.appendChild(scrim);

  let closed = false;
  let mode: CaptureMode = "task";

  // ---- Task mode state ----------------------------------------------------------------
  const taskContextCache = new Map<string, TaskContextResponse>();
  let taskDefaults: TaskDefaults = {};
  let selectedTaskSource = "";
  let selectedTaskProject = "";
  let selectedTaskAssignee = "";
  let loadingTaskContext = false;
  let taskContextError: string | null = null;
  let knownMachines: TaskContextResponse["machines"] = [];
  let creatingTask = false;

  // ---- Chat mode state ----------------------------------------------------------------
  let chatLoadedOnce = false;
  let destinations: DestinationOption[] = [];
  let selectedDestKey: string | null = null;
  let loadingDests = false;
  let destError: string | null = null;

  const chatsCache = new Map<string, AgentChatOption[]>();
  let loadingChatsForKey: string | null = null;
  let chatError: string | null = null;
  let selectedChatKey: string = NEW_CHAT_KEY;

  let sendingChat = false;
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

  function updatePrimaryButton() {
    if (mode === "task") {
      const hasTitle = taskTitleInput.value.trim().length > 0;
      submitBtn.disabled = creatingTask || !hasTitle;
      if (creatingTask) {
        submitBtn.innerHTML = `<span>Creating…</span>`;
      } else {
        submitBtn.innerHTML = `${iconSvg("plus", 16)}<span>Create task</span>`;
      }
      return;
    }

    const dest = selectedDestination();
    const target = resolveSendTarget();
    const waitingChats = dest?.kind === "agent" && loadingChatsForKey === dest.key;
    submitBtn.disabled = sendingChat || loadingDests || waitingChats || !target;
    if (sendingChat) {
      submitBtn.innerHTML = `<span>Sending…</span>`;
    } else if (sentResult) {
      submitBtn.innerHTML = `${iconSvg("check", 16)}<span>Send again</span>`;
    } else if (target?.kind === "agent") {
      submitBtn.innerHTML = `${iconSvg("arrow-up", 16)}<span>Start new chat</span>`;
    } else {
      submitBtn.innerHTML = `${iconSvg("arrow-up", 16)}<span>Send to ADI chat</span>`;
    }
  }

  function layoutTaskMetadata() {
    const hasMachines = knownMachines.length > 0;
    taskMetaRow1.innerHTML = "";
    taskMetaRow2.innerHTML = "";
    if (hasMachines) {
      machineGroup.style.display = "flex";
      taskMetaRow1.className = "field-row";
      taskMetaRow1.append(machineGroup, projectGroup);
      taskMetaRow2.className = "field-row";
      taskMetaRow2.append(assigneeGroup, tagGroup);
    } else {
      machineGroup.style.display = "none";
      taskMetaRow1.className = "field-row";
      taskMetaRow1.append(projectGroup, assigneeGroup);
      taskMetaRow2.className = "field-row single";
      taskMetaRow2.append(tagGroup);
    }
  }

  function persistTaskDefaults() {
    const nextProjectBySource = { ...(taskDefaults.projectBySource ?? {}) };
    if (selectedTaskProject) {
      nextProjectBySource[selectedTaskSource] = selectedTaskProject;
    } else {
      delete nextProjectBySource[selectedTaskSource];
    }
    taskDefaults = {
      ...(selectedTaskSource ? { source: selectedTaskSource } : {}),
      projectBySource: nextProjectBySource,
    };
    void bridge.setLastTaskDefaults?.(taskDefaults).catch(() => {});
  }

  function renderTaskSelectors() {
    layoutTaskMetadata();

    // Machine options (always include local first, then paired fleet nodes)
    machineSelect.innerHTML = "";
    const localOpt = document.createElement("option");
    localOpt.value = "";
    localOpt.textContent = "This machine";
    machineSelect.appendChild(localOpt);
    for (const m of knownMachines) {
      if (!m.source) continue;
      const opt = document.createElement("option");
      opt.value = m.source;
      opt.textContent = m.label;
      machineSelect.appendChild(opt);
    }
    if (selectedTaskSource && !knownMachines.some((m) => m.source === selectedTaskSource)) {
      const opt = document.createElement("option");
      opt.value = selectedTaskSource;
      opt.textContent = selectedTaskSource;
      machineSelect.appendChild(opt);
    }
    machineSelect.value = selectedTaskSource;

    const ctx = taskContextCache.get(selectedTaskSource);

    // Project options
    projectSelect.innerHTML = "";
    projectSelect.disabled = loadingTaskContext && !ctx;
    const noProjOpt = document.createElement("option");
    noProjOpt.value = "";
    noProjOpt.textContent = loadingTaskContext && !ctx ? "Loading projects…" : "No project";
    projectSelect.appendChild(noProjOpt);

    if (ctx) {
      for (const proj of ctx.projects) {
        const opt = document.createElement("option");
        opt.value = proj.id;
        opt.textContent = proj.pathLabel;
        projectSelect.appendChild(opt);
      }
      if (selectedTaskProject && !ctx.projects.some((p) => p.id === selectedTaskProject)) {
        selectedTaskProject = "";
      }
      projectSelect.value = selectedTaskProject;
    }

    // Assignee options
    assigneeSelect.innerHTML = "";
    assigneeSelect.disabled = loadingTaskContext && !ctx;
    const unassignedOpt = document.createElement("option");
    unassignedOpt.value = "";
    unassignedOpt.textContent = loadingTaskContext && !ctx ? "Loading agents…" : "Unassigned";
    assigneeSelect.appendChild(unassignedOpt);

    if (ctx) {
      for (const agent of ctx.assignees) {
        const opt = document.createElement("option");
        opt.value = agent.name;
        opt.textContent =
          agent.label !== agent.name ? `${agent.label} (${agent.name})` : agent.label;
        assigneeSelect.appendChild(opt);
      }
      if (selectedTaskAssignee && !ctx.assignees.some((a) => a.name === selectedTaskAssignee)) {
        selectedTaskAssignee = "";
      }
      assigneeSelect.value = selectedTaskAssignee;
    }

    // Inline error banner if loading task metadata failed
    if (taskContextError) {
      taskErrorBanner.style.display = "flex";
      taskErrorBanner.innerHTML = "";
      const left = document.createElement("div");
      left.className = "status-left";
      const dot = document.createElement("span");
      dot.className = "dot-err";
      const msg = document.createElement("span");
      msg.textContent = taskContextError;
      left.append(dot, msg);
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "btn";
      retry.style.padding = "4px 10px";
      retry.style.fontSize = "12px";
      retry.textContent = "Retry";
      retry.addEventListener("click", () => void loadTaskContext(selectedTaskSource, true));
      taskErrorBanner.append(left, retry);
    } else {
      taskErrorBanner.style.display = "none";
      taskErrorBanner.innerHTML = "";
    }

    updatePrimaryButton();
  }

  async function loadTaskContext(sourceKey: string, force = false) {
    if (!force && taskContextCache.has(sourceKey)) {
      loadingTaskContext = false;
      taskContextError = null;
      const savedProj = taskDefaults.projectBySource?.[sourceKey] ?? "";
      if (!selectedTaskProject && savedProj) {
        selectedTaskProject = savedProj;
      }
      renderTaskSelectors();
      return;
    }

    loadingTaskContext = true;
    taskContextError = null;
    renderTaskSelectors();

    try {
      const ctx = await bridge.getTaskContext(sourceKey || undefined);
      if (closed) return;
      taskContextCache.set(sourceKey, ctx);
      if (ctx.machines.length > 0 || knownMachines.length === 0) {
        knownMachines = ctx.machines;
      }
      if (selectedTaskSource === sourceKey) {
        loadingTaskContext = false;
        const savedProj = taskDefaults.projectBySource?.[sourceKey] ?? "";
        if (!selectedTaskProject && savedProj && ctx.projects.some((p) => p.id === savedProj)) {
          selectedTaskProject = savedProj;
        }
        renderTaskSelectors();
      }
    } catch (error) {
      if (closed) return;
      if (selectedTaskSource === sourceKey) {
        loadingTaskContext = false;
        taskContextError =
          error instanceof Error ? error.message : "Could not load ADI projects and agents";
        renderTaskSelectors();
      }
    }
  }

  async function initTaskContext() {
    try {
      const saved = await bridge.getLastTaskDefaults?.().catch(() => null);
      if (closed) return;
      if (saved && typeof saved === "object") {
        taskDefaults = saved;
        selectedTaskSource = saved.source?.trim() ?? "";
        selectedTaskProject = saved.projectBySource?.[selectedTaskSource] ?? "";
      }
    } catch {
      // Ignore storage read failure.
    }
    await loadTaskContext(selectedTaskSource);
  }

  function renderChatList() {
    const dest = selectedDestination();
    if (!dest || dest.kind !== "agent") {
      chatGroup.style.display = "none";
      updatePrimaryButton();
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
      updatePrimaryButton();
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
      updatePrimaryButton();
      return;
    }

    const chats = chatsCache.get(dest.key) ?? [];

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

    updatePrimaryButton();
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
      updatePrimaryButton();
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
      updatePrimaryButton();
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
      updatePrimaryButton();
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
    updatePrimaryButton();
  }

  async function loadDestinations(forceRefresh = false) {
    chatLoadedOnce = true;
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

  function setMode(nextMode: CaptureMode) {
    mode = nextMode;
    const isTask = mode === "task";
    taskModeBtn.setAttribute("aria-selected", String(isTask));
    chatModeBtn.setAttribute("aria-selected", String(!isTask));
    taskPanel.style.display = isTask ? "flex" : "none";
    chatPanel.style.display = isTask ? "none" : "flex";
    noteLabelText.textContent = isTask ? "Details (optional)" : "Note (optional)";
    noteInput.placeholder = isTask
      ? "Add context, expected behavior, or instructions…"
      : "Add instructions or context for ADI…";
    if (!isTask && !chatLoadedOnce) {
      void loadDestinations();
    }
    if (isTask && !taskTitleInput.value.trim()) {
      requestAnimationFrame(() => {
        if (!closed && mode === "task") taskTitleInput.focus();
      });
    }
    updatePrimaryButton();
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

  async function handleCreateTask() {
    if (creatingTask) return;
    const trimmedTitle = taskTitleInput.value.trim();
    if (!trimmedTitle) {
      showStatus("err", "Enter a task title first.");
      taskTitleInput.focus();
      return;
    }

    creatingTask = true;
    updatePrimaryButton();
    try {
      const result = await bridge.createTask({
        title: trimmedTitle,
        details: noteInput.value,
        project: selectedTaskProject || undefined,
        assignee: selectedTaskAssignee || undefined,
        tag: tagInput.value.trim() || undefined,
        source: selectedTaskSource || undefined,
        imageDataUrl: image.dataUrl,
        filename: image.filename,
        meta: image.meta,
      });
      if (closed) return;
      persistTaskDefaults();
      taskTitleInput.value = "";
      const summary = result.taskId
        ? `Created task ${result.taskId}.`
        : `Created task “${result.title}”.`;
      showStatus("ok", summary, {
        label: "Open task",
        onClick: () => {
          bridge.openTask(result);
          close();
        },
      });
    } catch (error) {
      if (closed) return;
      showStatus("err", error instanceof Error ? error.message : "Failed to create ADI task");
    } finally {
      if (!closed) {
        creatingTask = false;
        updatePrimaryButton();
      }
    }
  }

  async function handleSendToChat() {
    const target = resolveSendTarget();
    if (!target || sendingChat) return;
    sendingChat = true;
    updatePrimaryButton();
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
        sendingChat = false;
        updatePrimaryButton();
      }
    }
  }

  function handleSubmit() {
    if (mode === "task") {
      void handleCreateTask();
    } else {
      void handleSendToChat();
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
      handleSubmit();
    }
  }

  copyBtn.addEventListener("click", () => void handleCopy());
  downloadBtn.addEventListener("click", handleDownload);
  submitBtn.addEventListener("click", handleSubmit);

  taskModeBtn.addEventListener("click", () => setMode("task"));
  chatModeBtn.addEventListener("click", () => setMode("chat"));

  taskTitleInput.addEventListener("input", updatePrimaryButton);
  taskTitleInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      void handleCreateTask();
    }
  });
  taskRefreshBtn.addEventListener("click", () => {
    taskContextCache.clear();
    void loadTaskContext(selectedTaskSource, true);
  });
  machineSelect.addEventListener("change", () => {
    selectedTaskSource = machineSelect.value;
    selectedTaskProject = taskDefaults.projectBySource?.[selectedTaskSource] ?? "";
    selectedTaskAssignee = "";
    persistTaskDefaults();
    void loadTaskContext(selectedTaskSource);
  });
  projectSelect.addEventListener("change", () => {
    selectedTaskProject = projectSelect.value;
    persistTaskDefaults();
  });
  assigneeSelect.addEventListener("change", () => {
    selectedTaskAssignee = assigneeSelect.value;
  });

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
  renderTaskSelectors();
  void initTaskContext();
  requestAnimationFrame(() => {
    if (!closed && mode === "task") taskTitleInput.focus();
  });

  return { close };
}
