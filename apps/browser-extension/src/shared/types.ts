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

export interface ElementMeta {
  url: string;
  pageTitle: string;
  selector: string;
  tagLabel: string;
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
