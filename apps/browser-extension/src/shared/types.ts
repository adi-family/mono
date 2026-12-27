export interface CaptureRect {
  /** Viewport-relative coordinates in CSS pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  devicePixelRatio: number;
}

export type PickerMode = "element" | "area";

export type CaptureSelectionKind = "element" | "area";

export interface ElementMeta {
  url: string;
  pageTitle: string;
  selector: string;
  tagLabel: string;
  kind?: CaptureSelectionKind;
  width: number;
  height: number;
}

export interface CapturedImage {
  dataUrl: string;
  width: number;
  height: number;
  bytes: number;
  filename: string;
  meta: ElementMeta;
}

export type DestinationKind = "agent" | "custom";

/** Step 1 choice: an agent (local or fleet) or a custom chat room, ordered like the ADI sidebar. */
export interface DestinationOption {
  /** Stable key persisted as the user's last-used destination. */
  key: string;
  kind: DestinationKind;
  title: string;
  subtitle: string;
  /** Agent name (for `agent` destinations). */
  agent?: string;
  /** Custom chat room id (for `custom` destinations). */
  roomId?: string;
  /** Paired remote fleet node petname; omitted for this machine. */
  source?: string;
  /** Whether the agent appears in the user's sidebar (`featured_agents` or `starred`). */
  starred: boolean;
  /** Position in `userConfig.featured_agents` when pinned in the sidebar. */
  featuredRank?: number;
  running: boolean;
  lastActivity?: number;
}

/** Step 2 choice for a selected agent: an existing chat thread or starting a new chat. */
export interface AgentChatOption {
  key: string;
  kind: "thread" | "new";
  title: string;
  runId?: string;
  running: boolean;
  starred: boolean;
  lastActivity: number;
}

export type ChatTargetKind = "thread" | "custom" | "agent";

export interface ChatTarget {
  key: string;
  kind: ChatTargetKind;
  title: string;
  subtitle: string;
  agent?: string;
  runId?: string;
  roomId?: string;
  /** Paired remote fleet node petname; omitted for this machine. */
  source?: string;
}

export interface SendToChatRequest {
  target: ChatTarget;
  imageDataUrl: string;
  filename: string;
  note: string;
  meta: ElementMeta;
}

export interface SendToChatResult {
  chatUrl: string;
  chatPath: string;
  attachmentId: string;
  runId?: string;
  roomId?: string;
}

export interface DestinationsResponse {
  baseUrl: string;
  destinations: DestinationOption[];
}

export interface AgentChatsResponse {
  chats: AgentChatOption[];
}

export type CaptureMode = "task" | "chat";

export interface TaskMachineOption {
  /** Paired remote fleet node petname; omitted for this local machine. */
  source?: string;
  label: string;
}

export interface TaskProjectOption {
  id: string;
  label: string;
  /** Hierarchical path label such as `ADI / ADI Design`. */
  pathLabel: string;
}

export interface TaskAssigneeOption {
  name: string;
  label: string;
  starred: boolean;
}

export interface TaskContextResponse {
  baseUrl: string;
  /** Remote paired machines available in addition to this local machine. */
  machines: TaskMachineOption[];
  projects: TaskProjectOption[];
  assignees: TaskAssigneeOption[];
}

export interface CreateTaskRequest {
  title: string;
  details: string;
  project?: string;
  assignee?: string;
  tag?: string;
  /** Paired remote fleet node petname; omitted for this machine. */
  source?: string;
  imageDataUrl: string;
  filename: string;
  meta: ElementMeta;
}

export interface CreateTaskResult {
  taskId?: string;
  taskUrl: string;
  taskPath: string;
  attachmentId: string;
  title: string;
  source?: string;
}

export interface TaskDefaults {
  source?: string;
  /** Last selected project id per machine key (`""` for local, or node petname). */
  projectBySource?: Record<string, string>;
}

export interface CopyResult {
  method: "clipboard" | "download";
}

/**
 * Platform adapter supplied by the WebExtension content script, the macOS ADI.app WKWebView
 * bridge, or the primary-ui web app.
 */
export interface CaptureHostBridge {
  /**
   * Capture a PNG of the selected viewport region. Implementations either return a pre-cropped
   * PNG data URL (native WKWebView.takeSnapshot or in-page DOM capture) or a full-viewport PNG
   * data URL that the shared overlay crops cleanly to `rect`.
   */
  captureRegion(
    rect: CaptureRect,
    element?: Element | null,
  ): Promise<{ dataUrl: string; cropped: boolean }>;

  /** Copy the PNG image to the system clipboard (or fall back to download). */
  copyImage?(image: CapturedImage): Promise<CopyResult>;

  /** Load paired machines, active projects, and assignees for creating a task. */
  getTaskContext(source?: string): Promise<TaskContextResponse>;

  /** Upload the screenshot and create a new ADI task with the image and element context. */
  createTask(request: CreateTaskRequest): Promise<CreateTaskResult>;

  /** Open the newly created task (new tab in browser, or SPA navigate in ADI.app). */
  openTask(result: CreateTaskResult): void;

  /** Read/write remembered task machine & project defaults for fast repeat captures. */
  getLastTaskDefaults?(): Promise<TaskDefaults | null>;
  setLastTaskDefaults?(defaults: TaskDefaults): Promise<void>;

  /** Load sidebar-ordered agents (including featured fleet agents) and custom chat rooms. */
  listDestinations(): Promise<DestinationsResponse>;

  /** Load active/starred/recent chats for a specific agent (local or remote fleet node). */
  listAgentChats(agent: string, source?: string): Promise<AgentChatsResponse>;

  /** Upload the screenshot and deliver it straight to the chosen ADI chat. */
  sendToChat(request: SendToChatRequest): Promise<SendToChatResult>;

  /** Open the destination chat after sending (new tab in browser, or SPA navigate in ADI.app). */
  openChat(result: SendToChatResult): void;

  /** Read/write the last selected destination key for 1-click repeat captures. */
  getLastDestinationKey?(): Promise<string | null>;
  setLastDestinationKey?(key: string): Promise<void>;
}
