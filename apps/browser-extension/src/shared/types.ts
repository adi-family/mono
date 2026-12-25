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

export type ChatTargetKind = "thread" | "custom" | "agent";

export interface ChatTarget {
  /** Stable selection key persisted as the user's last-used destination. */
  key: string;
  kind: ChatTargetKind;
  title: string;
  subtitle: string;
  /** Agent name (for `thread` and `agent` targets). */
  agent?: string;
  /** Existing run id (for `thread` targets). */
  runId?: string;
  /** Custom chat room id (for `custom` targets). */
  roomId?: string;
  /** Whether the target currently has a live running turn. */
  running?: boolean;
  /** Millisecond timestamp for sorting recent conversations first. */
  lastActivity?: number;
}

export interface SendToChatRequest {
  target: ChatTarget;
  imageDataUrl: string;
  filename: string;
  note: string;
  includeContext: boolean;
  meta: ElementMeta;
}

export interface SendToChatResult {
  chatUrl: string;
  chatPath: string;
  attachmentId: string;
  runId?: string;
  roomId?: string;
}

export interface TargetsResponse {
  baseUrl: string;
  targets: ChatTarget[];
}

export interface CopyResult {
  method: "clipboard" | "download";
}

/**
 * Platform adapter supplied by the WebExtension content script, the macOS ADI.app WKWebView
 * bridge, or the primary-ui web app. Keeps the picker and action sheet identical across every
 * target while delegating privileged screenshot, clipboard, storage, and API calls.
 */
export interface CaptureHostBridge {
  /**
   * Capture a PNG of the selected viewport region. Implementations either return a pre-cropped
   * PNG data URL (native WKWebView.takeSnapshot) or a full-viewport PNG data URL that the shared
   * overlay crops cleanly to `rect`.
   */
  captureRegion(rect: CaptureRect): Promise<{ dataUrl: string; cropped: boolean }>;

  /** Copy the PNG image to the system clipboard (or fall back to download). */
  copyImage?(image: CapturedImage): Promise<CopyResult>;

  /** Load available ADI chat targets (recent threads, custom chats, and agents). */
  listTargets(): Promise<TargetsResponse>;

  /** Upload the screenshot and deliver it straight to the chosen ADI chat. */
  sendToChat(request: SendToChatRequest): Promise<SendToChatResult>;

  /** Open the destination chat after sending (new tab in browser, or SPA navigate in ADI.app). */
  openChat(result: SendToChatResult): void;

  /** Read/write the last selected chat target key for 1-click repeat captures. */
  getLastTargetKey?(): Promise<string | null>;
  setLastTargetKey?(key: string): Promise<void>;
}
