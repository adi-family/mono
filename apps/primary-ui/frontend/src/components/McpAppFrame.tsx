import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  AppWindow,
  Check,
  LoaderCircle,
  Maximize2,
  Minimize2,
  RefreshCw,
} from "lucide-react";

import { Badge, Button, cn } from "@design-system/ui";

import {
  buildHostContext,
  buildIframeAllow,
  buildToolResult,
  callMcpAppTool,
  listMcpAppResources,
  loadMcpAppResource,
  loadMcpAppTools,
  MCP_APP_MIME,
  MCP_APP_PROTOCOL_VERSION,
  mcpAppResourceKey,
  parseToolInput,
  prepareSandboxHtml,
  readMcpAppRawResource,
  SKYBRIDGE_MIME,
  validateExternalLink,
  type McpAppDisplayMode,
  type McpAppModelContext,
} from "../lib/mcp-apps";
import {
  coerceToolCliArgs,
  loadToolUi,
  prepareSnippetHtml,
  runAdiToolAsCallResult,
  toolUiKey,
} from "../lib/ui-snippets";

const MAX_IN_FLIGHT_CALLS = 24;
const MIN_INLINE_HEIGHT = 48;
const DEFAULT_INLINE_HEIGHT = 84;
const MAX_INLINE_HEIGHT = 800;
/** How long after a close an app's silence comes to mean that the size it last reported holds. */
const CLOSE_REPORT_WAIT_MS = 250;
/** The same while an app is measured. One that fills its frame does answer, if late on a slow phone. */
const MEASURE_WAIT_MS = 1_000;
const UI_MESSAGE_MOUNT_GUARD_MS = 500;
const UI_MESSAGE_COOLDOWN_MS = 1_000;
const UI_MESSAGE_WINDOW_MS = 30_000;
const UI_MESSAGE_MAX_PER_WINDOW = 5;

function hashText(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function inlineHeight(reported: number): number {
  return Math.max(MIN_INLINE_HEIGHT, Math.min(MAX_INLINE_HEIGHT, Math.ceil(reported)));
}

/** Whether a reported height is only that of the frame, give or take the rounding on both sides. */
function fillsFrame(reported: number, frameHeight: number): boolean {
  return Math.abs(reported - frameHeight) <= 2;
}

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

export interface SandboxedUiFrameProps {
  /** Stable key identifying this frame's source (used for reload & iframe identity). */
  frameKey: string;
  /** Label shown in the frame header bar. */
  label: string;
  /** Short badge shown next to the label (e.g. MCP server id, tool id, or "snippet"). */
  badge?: string;
  /** Prepared sandbox HTML ready for `iframe.srcDoc`. */
  preparedHtml: string | null;
  /** Optional iframe `allow` attribute derived from resource permissions. */
  allow?: string;
  /** Whether to draw an outer border around the frame (default `true`). */
  prefersBorder?: boolean;
  isLoading?: boolean;
  error?: string | null;
  /** Parsed tool input object sent via `ui/notifications/tool-input`. */
  toolInput?: Record<string, unknown>;
  /** MCP `CallToolResult`-shaped payload sent via `ui/notifications/tool-result`. */
  toolResult?: unknown;
  toolStatus?: string;
  /** Origin identity attached to `onUpdateModelContext` payloads. */
  contextSourceId: string;
  contextToolName: string;
  /** Whether this frame injects our bootstrap/shim and is guaranteed to speak JSON-RPC on load. */
  expectBridge?: boolean;
  initialDisplayMode?: McpAppDisplayMode;
  /** Whether to measure an app that filled its expanded frame. A snippet's script does it itself. */
  measureOnClose?: boolean;
  headerActions?: ReactNode;
  onReload?: () => void;
  onCallTool?: (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>;
  onListTools?: (signal: AbortSignal) => Promise<unknown>;
  onListResources?: (signal: AbortSignal) => Promise<unknown>;
  onReadResource?: (uri: string, signal: AbortSignal) => Promise<unknown>;
  onSendMessage?: (text: string) => void | Promise<void>;
  onUpdateModelContext?: (context: McpAppModelContext | null, frameKey?: string) => void;
  className?: string;
}

/**
 * Shared opaque-origin sandboxed iframe host (`sandbox="allow-scripts allow-forms"`, no
 * `allow-same-origin`) implementing the MCP Apps JSON-RPC 2.0 `postMessage` protocol (`2026-01-26`)
 * for MCP Apps, `adi-tools` `ui.html` templates, and inline agent tool/markdown snippets.
 */
export function SandboxedUiFrame({
  frameKey,
  label,
  badge,
  preparedHtml,
  allow,
  prefersBorder = true,
  isLoading = false,
  error = null,
  toolInput = {},
  toolResult = null,
  toolStatus = "ok",
  contextSourceId,
  contextToolName,
  expectBridge = false,
  initialDisplayMode = "inline",
  measureOnClose = false,
  headerActions,
  onReload,
  onCallTool,
  onListTools,
  onListResources,
  onReadResource,
  onSendMessage,
  onUpdateModelContext,
  className,
}: SandboxedUiFrameProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const initializedRef = useRef(false);
  const hasCommunicatedRef = useRef(false);
  const autoRetryCountRef = useRef(0);
  const inFlightRef = useRef(0);
  const abortControllersRef = useRef<Set<AbortController>>(new Set());
  const docMountedAtRef = useRef<number>(Date.now());
  const frameInteractedRef = useRef(false);
  const lastMessageAtRef = useRef<number>(0);
  const messageTimestampsRef = useRef<number[]>([]);
  const [pendingMessageConfirm, setPendingMessageConfirm] = useState<{
    id: string | number | null | undefined;
    text: string;
  } | null>(null);
  const pendingMessageConfirmRef = useRef(pendingMessageConfirm);
  pendingMessageConfirmRef.current = pendingMessageConfirm;

  const [displayMode, setDisplayMode] = useState<McpAppDisplayMode>(initialDisplayMode);
  const isFullscreen = displayMode === "fullscreen";
  const [height, setHeight] = useState<number>(DEFAULT_INLINE_HEIGHT);
  /** The app's last report while expanded and its frame's height then, until it reports inline. */
  const expandedReportRef = useRef<{ height: number; frameHeight: number } | null>(null);
  /**
   * Whether the closed frame is short for a moment, because its app filled the expanded one. An app
   * that is never shorter than its frame, as with `min-height: 100vh`, tells only in a short frame
   * that its content has got shorter.
   */
  const [isMeasuring, setIsMeasuring] = useState(false);
  /**
   * A height that the closed frame had only for a moment, so that a report of it comes too late.
   * While one `isDue`, the reports of other heights do not show that the app is past it.
   */
  const formerRef = useRef<{ height: number; isDue: boolean } | null>(null);
  const [mountReady, setMountReady] = useState(
    () => typeof window === "undefined" || typeof window.requestAnimationFrame !== "function",
  );
  const [isVisible, setIsVisible] = useState(true);
  const [tabVisible, setTabVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const [statusToast, setStatusToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Mount the srcDoc iframe on the next animation frame so the synchronous message listener is
  // already active and initial page-refresh layout/scroll restoration has settled (prevents
  // WebKit/Chromium blank-srcdoc races on page reload).
  useEffect(() => {
    if (mountReady) return;
    const raf = window.requestAnimationFrame(() => setMountReady(true));
    return () => window.cancelAnimationFrame(raf);
  }, [mountReady]);

  // Reset per-document handshake flags whenever the source document or reload nonce changes.
  useEffect(() => {
    initializedRef.current = false;
    hasCommunicatedRef.current = false;
    docMountedAtRef.current = Date.now();
    frameInteractedRef.current = false;
    expandedReportRef.current = null;
    formerRef.current = null;
    setIsMeasuring(false);
    setPendingMessageConfirm(null);
  }, [frameKey, preparedHtml, reloadNonce]);

  useEffect(() => {
    autoRetryCountRef.current = 0;
  }, [frameKey, preparedHtml]);

  // Track viewport visibility so off-screen iframes (e.g. earlier turns above the scroll bottom
  // on page refresh) don't burn recovery retries while throttled, and re-check once scrolled in.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setIsVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry) setIsVisible(entry.isIntersecting);
      },
      { rootMargin: "160px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [isFullscreen]);

  const flashStatus = useCallback((message: string) => {
    setStatusToast(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setStatusToast(null);
      toastTimerRef.current = null;
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const latestInputRef = useRef(toolInput);
  latestInputRef.current = toolInput;
  const latestResultRef = useRef(toolResult);
  latestResultRef.current = toolResult;
  const latestStatusRef = useRef(toolStatus);
  latestStatusRef.current = toolStatus;
  const onCallToolRef = useRef(onCallTool);
  onCallToolRef.current = onCallTool;
  const onListToolsRef = useRef(onListTools);
  onListToolsRef.current = onListTools;
  const onListResourcesRef = useRef(onListResources);
  onListResourcesRef.current = onListResources;
  const onReadResourceRef = useRef(onReadResource);
  onReadResourceRef.current = onReadResource;
  const onSendMessageRef = useRef(onSendMessage);
  onSendMessageRef.current = onSendMessage;
  const onUpdateContextRef = useRef(onUpdateModelContext);
  onUpdateContextRef.current = onUpdateModelContext;
  const displayModeRef = useRef(displayMode);
  displayModeRef.current = displayMode;
  const frameKeyRef = useRef(frameKey);
  frameKeyRef.current = frameKey;

  const postToFrame = useCallback((payload: unknown) => {
    const win = iframeRef.current?.contentWindow;
    if (win) {
      win.postMessage(payload, "*");
    }
  }, []);

  const deliverToolData = useCallback(() => {
    postToFrame({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: latestInputRef.current },
    });
    if (latestStatusRef.current === "unanswered") {
      postToFrame({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-cancelled",
        params: { reason: "Tool call ended without a result." },
      });
    } else if (latestResultRef.current !== null && latestResultRef.current !== undefined) {
      postToFrame({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: latestResultRef.current,
      });
    }
  }, [postToFrame]);

  const toolInputJson = useMemo(() => JSON.stringify(toolInput), [toolInput]);
  useEffect(() => {
    if (!initializedRef.current) return;
    postToFrame({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: latestInputRef.current },
    });
  }, [toolInputJson, postToFrame]);

  useEffect(() => {
    if (!initializedRef.current) return;
    if (toolStatus === "unanswered") {
      postToFrame({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-cancelled",
        params: { reason: "Tool call ended without a result." },
      });
    } else if (toolResult !== null && toolResult !== undefined) {
      postToFrame({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: toolResult,
      });
    }
  }, [toolResult, toolStatus, postToFrame]);

  useEffect(() => {
    if (!initializedRef.current) return;
    postToFrame({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: buildHostContext(displayMode, MAX_INLINE_HEIGHT),
    });
  }, [displayMode, postToFrame]);

  // In a layout effect, so that the app never sees the closed frame with the height from before.
  useLayoutEffect(() => {
    const last = expandedReportRef.current;
    const isFilled = last !== null && fillsFrame(last.height, last.frameHeight);
    const isShort = measureOnClose && !isFullscreen && isFilled;
    formerRef.current = isShort ? { height: MIN_INLINE_HEIGHT, isDue: false } : null;
    setIsMeasuring(isShort);
  }, [isFullscreen, measureOnClose]);

  // An app built with the MCP Apps SDK reports a size only if it differs from the last one it sent.
  // One that changed while it was expanded is therefore silent after a close, and what it said then
  // is still true. One whose size follows its frame speaks up at once, unless it is out of sight:
  // browsers do not render such a frame, so its silence says nothing yet.
  useEffect(() => {
    if (isFullscreen || !isVisible || !tabVisible || !expandedReportRef.current) return;
    const wait = isMeasuring ? MEASURE_WAIT_MS : CLOSE_REPORT_WAIT_MS;
    const timer = window.setTimeout(() => {
      const last = expandedReportRef.current;
      expandedReportRef.current = null;
      setIsMeasuring(false);
      if (last && !fillsFrame(last.height, last.frameHeight)) setHeight(inlineHeight(last.height));
    }, wait);
    return () => window.clearTimeout(timer);
  }, [isFullscreen, isMeasuring, isVisible, tabVisible]);

  // Dismiss fullscreen modal on Escape.
  useEffect(() => {
    if (!isFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setDisplayMode("inline");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFullscreen]);

  // Sync both DOM theme class/attribute changes and OS prefers-color-scheme changes.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const notifyTheme = () => {
      if (!initializedRef.current) return;
      postToFrame({
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: buildHostContext(displayModeRef.current, MAX_INLINE_HEIGHT),
      });
    };
    const observer =
      typeof MutationObserver !== "undefined" ? new MutationObserver(notifyTheme) : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "style"],
    });
    const mql =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    mql?.addEventListener?.("change", notifyTheme);
    return () => {
      observer?.disconnect();
      mql?.removeEventListener?.("change", notifyTheme);
    };
  }, [postToFrame]);

  useLayoutEffect(() => {
    const abortAll = () => {
      for (const ctrl of abortControllersRef.current) ctrl.abort();
      abortControllersRef.current.clear();
      inFlightRef.current = 0;
    };

    const replyOk = (id: string | number | null | undefined, result: unknown) => {
      if (id === undefined || id === null) return;
      postToFrame({ jsonrpc: "2.0", id, result });
    };

    const replyErr = (id: string | number | null | undefined, code: number, message: string) => {
      if (id === undefined || id === null) return;
      postToFrame({ jsonrpc: "2.0", id, error: { code, message } });
    };

    const onMessage = (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const msg = event.data as JsonRpcMessage | null;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || !msg.method) return;

      hasCommunicatedRef.current = true;
      const { id, method, params = {} } = msg;

      if (method === "ui/initialize") {
        const capabilities: Record<string, unknown> = {
          openLinks: {},
          logging: {},
        };
        if (onCallToolRef.current || onListToolsRef.current) {
          capabilities.serverTools = { listChanged: false };
        }
        if (onReadResourceRef.current || onListResourcesRef.current) {
          capabilities.serverResources = {};
        }
        if (onSendMessageRef.current) {
          capabilities.message = { text: {} };
        }
        if (onUpdateContextRef.current) {
          capabilities.updateModelContext = { text: {}, structuredContent: {} };
        }
        replyOk(id, {
          protocolVersion: MCP_APP_PROTOCOL_VERSION,
          hostInfo: { name: "ADI", version: "1.0.0" },
          hostCapabilities: capabilities,
          hostContext: buildHostContext(displayModeRef.current, MAX_INLINE_HEIGHT),
        });
        return;
      }

      if (method === "ui/notifications/initialized") {
        initializedRef.current = true;
        deliverToolData();
        return;
      }

      if (method === "ping") {
        replyOk(id, {});
        return;
      }

      if (method === "ui/notifications/size-changed") {
        const reported = Number(params.height);
        if (!Number.isFinite(reported) || reported <= 0) return;
        const frameHeight = iframeRef.current?.clientHeight ?? 0;
        if (displayModeRef.current !== "inline") {
          expandedReportRef.current = { height: reported, frameHeight };
          return;
        }
        // An app that fills its frame may measure it once more before the smaller size gets there.
        const expanded = expandedReportRef.current;
        if (expanded && fillsFrame(reported, expanded.frameHeight)) return;
        expandedReportRef.current = null;
        setIsMeasuring(false);
        // An app that is as tall as any frame, and scrolls inside, keeps the height from before.
        const former = formerRef.current;
        if (former && fillsFrame(reported, former.height)) {
          former.isDue = false;
          return;
        }
        // An answer from the short frame can be so late that the app has seen the height from before
        // again, and reports it next. Taken as well, the two would replace each other for ever.
        if (former?.height === MIN_INLINE_HEIGHT && reported < frameHeight)
          formerRef.current = { height: frameHeight, isDue: true };
        else if (!former?.isDue) formerRef.current = null;
        setHeight(inlineHeight(reported));
        return;
      }

      if (method === "ui/request-display-mode") {
        const mode = params.mode === "fullscreen" ? "fullscreen" : "inline";
        setDisplayMode(mode);
        replyOk(id, { mode });
        return;
      }

      if (method === "ui/open-link") {
        const safeUrl = validateExternalLink(params.url);
        if (!safeUrl) {
          replyErr(id, -32602, "Only http:// and https:// URLs may be opened.");
          return;
        }
        window.open(safeUrl, "_blank", "noopener,noreferrer");
        replyOk(id, {});
        return;
      }

      if (method === "ui/message") {
        if (!onSendMessageRef.current) {
          replyErr(id, -32601, "This surface does not support sending chat messages.");
          return;
        }
        const content = Array.isArray(params.content) ? params.content : [];
        const text = content
          .filter(
            (block): block is { type: string; text: string } =>
              Boolean(block) &&
              typeof block === "object" &&
              (block as { type?: unknown }).type === "text" &&
              typeof (block as { text?: unknown }).text === "string",
          )
          .map((block) => block.text)
          .join("\n")
          .trim();
        if (!text) {
          replyErr(id, -32602, "ui/message requires non-empty text content.");
          return;
        }
        const now = Date.now();
        if (now - docMountedAtRef.current < UI_MESSAGE_MOUNT_GUARD_MS) {
          replyErr(id, -32000, "Blocked automatic chat message during initial load.");
          return;
        }
        if (now - lastMessageAtRef.current < UI_MESSAGE_COOLDOWN_MS) {
          replyErr(id, -32000, "Please wait a moment before sending another message.");
          return;
        }
        messageTimestampsRef.current = messageTimestampsRef.current.filter(
          (ts) => now - ts < UI_MESSAGE_WINDOW_MS,
        );
        if (messageTimestampsRef.current.length >= UI_MESSAGE_MAX_PER_WINDOW) {
          replyErr(id, -32000, "Message rate limit reached for this view.");
          return;
        }
        const hasInteraction =
          frameInteractedRef.current ||
          (typeof document !== "undefined" && document.activeElement === iframeRef.current);
        if (!hasInteraction) {
          if (pendingMessageConfirmRef.current) {
            replyErr(id, -32000, "A message confirmation is already pending for this view.");
            return;
          }
          setPendingMessageConfirm({ id, text });
          return;
        }
        lastMessageAtRef.current = now;
        messageTimestampsRef.current.push(now);
        void Promise.resolve(onSendMessageRef.current(text))
          .then(() => {
            flashStatus("Sent to chat");
            replyOk(id, {});
          })
          .catch((err) => {
            replyErr(id, -32000, err instanceof Error ? err.message : String(err));
          });
        return;
      }

      if (method === "ui/update-model-context") {
        if (!onUpdateContextRef.current) {
          replyErr(id, -32601, "This surface does not support updating model context.");
          return;
        }
        const content = Array.isArray(params.content) ? params.content : [];
        const text = content
          .filter(
            (block): block is { type: string; text: string } =>
              Boolean(block) &&
              typeof block === "object" &&
              (block as { type?: unknown }).type === "text" &&
              typeof (block as { text?: unknown }).text === "string",
          )
          .map((block) => block.text)
          .join("\n")
          .trim();
        const structuredContent =
          params.structuredContent &&
          typeof params.structuredContent === "object" &&
          !Array.isArray(params.structuredContent)
            ? (params.structuredContent as Record<string, unknown>)
            : undefined;
        const hasPayload = Boolean(text) || Boolean(structuredContent);
        const key = frameKeyRef.current;
        onUpdateContextRef.current(
          hasPayload
            ? {
                frameKey: key,
                serverId: contextSourceId,
                toolName: contextToolName,
                text,
                ...(structuredContent ? { structuredContent } : {}),
              }
            : null,
          key,
        );
        flashStatus(hasPayload ? "Context attached" : "Context cleared");
        replyOk(id, {});
        return;
      }

      if (method === "tools/list") {
        if (!onListToolsRef.current) {
          replyErr(id, -32601, "This view cannot list backend tools.");
          return;
        }
        if (inFlightRef.current >= MAX_IN_FLIGHT_CALLS) {
          replyErr(id, -32000, "Too many concurrent requests from this view.");
          return;
        }
        const ctrl = new AbortController();
        abortControllersRef.current.add(ctrl);
        inFlightRef.current += 1;
        void onListToolsRef
          .current(ctrl.signal)
          .then((result) => replyOk(id, result))
          .catch((err) => {
            if (!ctrl.signal.aborted) {
              replyErr(id, -32000, err instanceof Error ? err.message : String(err));
            }
          })
          .finally(() => {
            abortControllersRef.current.delete(ctrl);
            inFlightRef.current = Math.max(0, inFlightRef.current - 1);
          });
        return;
      }

      if (method === "tools/call") {
        if (!onCallToolRef.current) {
          replyErr(id, -32601, "This snippet cannot invoke backend tools.");
          return;
        }
        const callName = typeof params.name === "string" ? params.name.trim() : "";
        const callArgs =
          params.arguments &&
          typeof params.arguments === "object" &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        if (!callName) {
          replyErr(id, -32602, "tools/call requires params.name.");
          return;
        }
        if (inFlightRef.current >= MAX_IN_FLIGHT_CALLS) {
          replyErr(id, -32000, "Too many concurrent tool calls from this view.");
          return;
        }
        const ctrl = new AbortController();
        abortControllersRef.current.add(ctrl);
        inFlightRef.current += 1;
        void onCallToolRef
          .current(callName, callArgs, ctrl.signal)
          .then((result) => replyOk(id, result))
          .catch((err) => {
            if (!ctrl.signal.aborted) {
              replyErr(id, -32000, err instanceof Error ? err.message : String(err));
            }
          })
          .finally(() => {
            abortControllersRef.current.delete(ctrl);
            inFlightRef.current = Math.max(0, inFlightRef.current - 1);
          });
        return;
      }

      if (method === "resources/list") {
        if (!onListResourcesRef.current) {
          replyErr(id, -32601, "This view cannot list server resources.");
          return;
        }
        if (inFlightRef.current >= MAX_IN_FLIGHT_CALLS) {
          replyErr(id, -32000, "Too many concurrent requests from this view.");
          return;
        }
        const ctrl = new AbortController();
        abortControllersRef.current.add(ctrl);
        inFlightRef.current += 1;
        void onListResourcesRef
          .current(ctrl.signal)
          .then((result) => replyOk(id, result))
          .catch((err) => {
            if (!ctrl.signal.aborted) {
              replyErr(id, -32000, err instanceof Error ? err.message : String(err));
            }
          })
          .finally(() => {
            abortControllersRef.current.delete(ctrl);
            inFlightRef.current = Math.max(0, inFlightRef.current - 1);
          });
        return;
      }

      if (method === "resources/read") {
        if (!onReadResourceRef.current) {
          replyErr(id, -32601, "This snippet cannot read server resources.");
          return;
        }
        const uri = typeof params.uri === "string" ? params.uri.trim() : "";
        if (!uri) {
          replyErr(id, -32602, "resources/read requires params.uri.");
          return;
        }
        if (inFlightRef.current >= MAX_IN_FLIGHT_CALLS) {
          replyErr(id, -32000, "Too many concurrent requests from this view.");
          return;
        }
        const ctrl = new AbortController();
        abortControllersRef.current.add(ctrl);
        inFlightRef.current += 1;
        void onReadResourceRef
          .current(uri, ctrl.signal)
          .then((result) => replyOk(id, result))
          .catch((err) => {
            if (!ctrl.signal.aborted) {
              replyErr(id, -32000, err instanceof Error ? err.message : String(err));
            }
          })
          .finally(() => {
            abortControllersRef.current.delete(ctrl);
            inFlightRef.current = Math.max(0, inFlightRef.current - 1);
          });
        return;
      }

      if (method === "notifications/message") {
        console.debug("[McpApp]", contextSourceId, params);
        return;
      }

      if (id !== undefined && id !== null) {
        replyErr(id, -32601, `Method not found: ${method}`);
      }
    };

    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      if (initializedRef.current) {
        postToFrame({ jsonrpc: "2.0", id: "teardown", method: "ui/resource-teardown", params: {} });
      }
      initializedRef.current = false;
      hasCommunicatedRef.current = false;
      abortAll();
    };
  }, [contextSourceId, contextToolName, deliverToolData, flashStatus, postToFrame]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => setTabVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Recover automatically if the browser leaves a sandboxed srcDoc iframe blank on page refresh
  // or throttles an off-screen/background iframe until the user returns to it.
  useEffect(() => {
    if (!mountReady || !preparedHtml || isLoading || error || !isVisible || !tabVisible) return;
    if (hasCommunicatedRef.current) {
      postToFrame({ jsonrpc: "2.0", method: "ui/notifications/host-ready", params: {} });
      return;
    }
    const nudgeTimer = window.setTimeout(() => {
      if (!hasCommunicatedRef.current) {
        postToFrame({ jsonrpc: "2.0", method: "ui/notifications/host-ready", params: {} });
      }
    }, 180);

    const retryTimer = expectBridge
      ? window.setTimeout(() => {
          if (!hasCommunicatedRef.current && autoRetryCountRef.current < 2) {
            autoRetryCountRef.current += 1;
            initializedRef.current = false;
            setReloadNonce((n) => n + 1);
          }
        }, 750)
      : null;

    return () => {
      window.clearTimeout(nudgeTimer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [
    mountReady,
    preparedHtml,
    isLoading,
    error,
    isVisible,
    tabVisible,
    expectBridge,
    frameKey,
    reloadNonce,
    postToFrame,
  ]);

  // Recover blank srcdoc iframes when a tab returns from bfcache (Safari/Chrome pageshow).
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || !preparedHtml) return;
      initializedRef.current = false;
      hasCommunicatedRef.current = false;
      setReloadNonce((n) => n + 1);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [preparedHtml]);

  const confirmPendingMessage = useCallback(
    (approved: boolean) => {
      const pending = pendingMessageConfirmRef.current;
      if (!pending) return;
      setPendingMessageConfirm(null);
      const { id, text } = pending;
      if (!approved) {
        if (id !== undefined && id !== null) {
          postToFrame({
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message: "User declined sending chat message." },
          });
        }
        return;
      }
      if (!onSendMessageRef.current) {
        if (id !== undefined && id !== null) {
          postToFrame({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: "This surface does not support sending chat messages.",
            },
          });
        }
        return;
      }
      frameInteractedRef.current = true;
      const now = Date.now();
      lastMessageAtRef.current = now;
      messageTimestampsRef.current = [
        ...messageTimestampsRef.current.filter((ts) => now - ts < UI_MESSAGE_WINDOW_MS),
        now,
      ];
      void Promise.resolve(onSendMessageRef.current(text))
        .then(() => {
          flashStatus("Sent to chat");
          if (id !== undefined && id !== null) {
            postToFrame({ jsonrpc: "2.0", id, result: {} });
          }
        })
        .catch((err) => {
          if (id !== undefined && id !== null) {
            postToFrame({
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
            });
          }
        });
    },
    [flashStatus, postToFrame],
  );

  const inlineStyle = isMeasuring
    ? // The margin keeps the view as tall as before, so that the page does not jump meanwhile.
      { height: `${MIN_INLINE_HEIGHT}px`, marginBottom: `${height - MIN_INLINE_HEIGHT}px` }
    : { height: `${height}px` };

  const frameBody = (
    <div
      ref={containerRef}
      data-slot="mcp-app-frame"
      data-frame-key={frameKey}
      onPointerEnter={() => {
        frameInteractedRef.current = true;
      }}
      onPointerDown={() => {
        frameInteractedRef.current = true;
      }}
      onFocusCapture={() => {
        frameInteractedRef.current = true;
      }}
      role={isFullscreen ? "dialog" : undefined}
      aria-modal={isFullscreen || undefined}
      aria-label={isFullscreen ? label : undefined}
      className={cn(
        "overflow-hidden rounded-xl bg-card/70 dark:bg-card/60",
        prefersBorder && "border border-border/70",
        !isFullscreen && "my-2 w-full",
        className,
        // After `className`: a caller's inline margin would undo the centring.
        isFullscreen &&
          "fixed inset-4 z-50 m-auto flex max-h-[90vh] max-w-5xl flex-col bg-card sm:inset-6",
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-muted/20 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-1.5">
          <AppWindow className="size-3.5 shrink-0 text-muted-foreground/80" aria-hidden="true" />
          <span className="truncate font-medium text-foreground/90">{label}</span>
          {badge && (
            <Badge
              variant="outline"
              className="h-4 border-border/60 px-1.5 font-mono text-[10px] text-muted-foreground"
            >
              {badge}
            </Badge>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
          {statusToast && (
            <span
              role="status"
              className="mr-1 inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
            >
              <Check className="size-3" aria-hidden="true" />
              {statusToast}
            </span>
          )}
          {headerActions}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6"
            aria-label="Reload view"
            title="Reload view"
            onClick={() => {
              initializedRef.current = false;
              hasCommunicatedRef.current = false;
              autoRetryCountRef.current = 0;
              // A view that is never shorter than its frame would keep the height of the one before it.
              setHeight(DEFAULT_INLINE_HEIGHT);
              setReloadNonce((n) => n + 1);
              onReload?.();
            }}
          >
            <RefreshCw className="size-3" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6"
            aria-label={isFullscreen ? "Exit fullscreen" : "Expand view"}
            title={isFullscreen ? "Exit fullscreen" : "Expand view"}
            onClick={() => setDisplayMode((m) => (m === "fullscreen" ? "inline" : "fullscreen"))}
          >
            {isFullscreen ? (
              <Minimize2 className="size-3" aria-hidden="true" />
            ) : (
              <Maximize2 className="size-3" aria-hidden="true" />
            )}
          </Button>
        </div>
      </div>

      {pendingMessageConfirm && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-amber-500/10 px-3 py-2 text-xs"
        >
          <span className="min-w-0 flex-1 truncate text-foreground">
            Send message to chat?{" "}
            <span className="text-muted-foreground">“{pendingMessageConfirm.text}”</span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              onClick={() => confirmPendingMessage(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => confirmPendingMessage(true)}
            >
              Send
            </Button>
          </div>
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center gap-2 px-3 py-4 text-xs text-muted-foreground">
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          Loading view…
        </div>
      ) : error ? (
        <div className="flex items-center gap-2 px-3 py-3 text-xs text-destructive" role="alert">
          <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 wrap-anywhere">{error}</span>
        </div>
      ) : preparedHtml ? (
        mountReady ? (
          <iframe
            key={`${frameKey}:${reloadNonce}`}
            ref={iframeRef}
            title={label}
            sandbox="allow-scripts allow-forms"
            allow={allow || undefined}
            srcDoc={preparedHtml}
            onLoad={() => {
              if (!hasCommunicatedRef.current) {
                postToFrame({ jsonrpc: "2.0", method: "ui/notifications/host-ready", params: {} });
              }
            }}
            className={cn("block w-full border-0 bg-transparent", isFullscreen && "min-h-0 flex-1")}
            style={isFullscreen ? undefined : inlineStyle}
          />
        ) : (
          <div
            aria-hidden="true"
            className={cn("w-full bg-transparent", isFullscreen && "min-h-0 flex-1")}
            style={isFullscreen ? undefined : { height: `${height}px` }}
          />
        )
      ) : null}
    </div>
  );

  // An iframe that is re-created or moved in the DOM loads again, and the app in it loses its state.
  // So the frame stays the second child here in both modes, and fullscreen only restyles it.
  return (
    <>
      {isFullscreen && (
        <div
          aria-hidden="true"
          // `m-0`: a parent's `space-y-*` would leave a strip of the page uncovered.
          className="fixed inset-0 z-50 m-0 bg-background/80 backdrop-blur-sm"
          onClick={() => setDisplayMode("inline")}
        />
      )}
      {frameBody}
    </>
  );
}

export interface McpAppFrameProps {
  serverId: string;
  resourceUri: string;
  toolName: string;
  toolTitle?: string | null;
  toolInput?: string;
  toolOutput?: string;
  toolStatus?: string;
  rawToolResult?: unknown;
  agent?: string;
  source?: string;
  /** Whether this frame injects our bootstrap/shim and is guaranteed to speak JSON-RPC on load. */
  expectBridge?: boolean;
  initialDisplayMode?: McpAppDisplayMode;
  onSendMessage?: (text: string) => void | Promise<void>;
  onUpdateModelContext?: (context: McpAppModelContext | null, frameKey?: string) => void;
  className?: string;
}

export function McpAppFrame({
  serverId,
  resourceUri,
  toolName,
  toolTitle,
  toolInput = "",
  toolOutput = "",
  toolStatus = "ok",
  rawToolResult,
  agent,
  source,
  expectBridge,
  initialDisplayMode = "inline",
  onSendMessage,
  onUpdateModelContext,
  className,
}: McpAppFrameProps) {
  const [reloadNonce, setReloadNonce] = useState(0);

  const resourceQuery = useQuery({
    queryKey: [...mcpAppResourceKey(serverId, resourceUri, agent, source), reloadNonce],
    queryFn: ({ signal }) => loadMcpAppResource(serverId, resourceUri, agent, source, signal),
    staleTime: 30_000,
    retry: 1,
  });

  const parsedInput = useMemo(() => parseToolInput(toolInput), [toolInput]);
  const computedResult = useMemo(() => {
    if (rawToolResult !== undefined) return rawToolResult;
    if (toolStatus === "running" && !toolOutput.trim()) return null;
    return buildToolResult(toolOutput, toolStatus);
  }, [rawToolResult, toolOutput, toolStatus]);

  const preparedHtml = useMemo(() => {
    if (!resourceQuery.data) return null;
    return prepareSandboxHtml(resourceQuery.data.html, resourceQuery.data.csp, {
      mimeType: resourceQuery.data.mime_type,
    });
  }, [resourceQuery.data]);

  const allowAttr = useMemo(
    () => buildIframeAllow(resourceQuery.data?.permissions),
    [resourceQuery.data?.permissions],
  );

  const handleCallTool = useCallback(
    (name: string, args: Record<string, unknown>, signal: AbortSignal) =>
      callMcpAppTool(serverId, name, args, agent, source, signal),
    [serverId, agent, source],
  );

  const handleListTools = useCallback(
    async (signal: AbortSignal) => {
      const resp = await loadMcpAppTools(serverId, agent, source, false, signal);
      return {
        tools: resp.tools
          .filter((t) => !t.visibility || t.visibility.includes("app"))
          .map((t) => ({
            name: t.name,
            ...(t.title ? { title: t.title } : {}),
            ...(t.description ? { description: t.description } : {}),
            inputSchema: t.input_schema ?? { type: "object", properties: {} },
          })),
      };
    },
    [serverId, agent, source],
  );

  const handleListResources = useCallback(
    (signal: AbortSignal) => listMcpAppResources(serverId, agent, source, signal),
    [serverId, agent, source],
  );

  const handleReadResource = useCallback(
    (uri: string, signal: AbortSignal) =>
      readMcpAppRawResource(serverId, uri, agent, source, signal),
    [serverId, agent, source],
  );

  const mimeLower = (resourceQuery.data?.mime_type ?? "").toLowerCase();
  const resolvedExpectBridge =
    expectBridge ?? (mimeLower.startsWith(MCP_APP_MIME) || mimeLower === SKYBRIDGE_MIME);

  return (
    <SandboxedUiFrame
      frameKey={`mcp:${serverId}:${resourceUri}`}
      label={toolTitle || toolName}
      badge={serverId}
      preparedHtml={preparedHtml}
      allow={allowAttr}
      prefersBorder={resourceQuery.data?.prefers_border !== false}
      isLoading={resourceQuery.isLoading}
      error={
        resourceQuery.error
          ? resourceQuery.error instanceof Error
            ? resourceQuery.error.message
            : "Failed to load MCP App resource."
          : null
      }
      toolInput={parsedInput}
      toolResult={computedResult}
      toolStatus={toolStatus}
      contextSourceId={serverId}
      contextToolName={toolName}
      expectBridge={resolvedExpectBridge}
      initialDisplayMode={initialDisplayMode}
      measureOnClose
      onReload={() => setReloadNonce((n) => n + 1)}
      onCallTool={handleCallTool}
      onListTools={handleListTools}
      onListResources={handleListResources}
      onReadResource={handleReadResource}
      onSendMessage={onSendMessage}
      onUpdateModelContext={onUpdateModelContext}
      className={className}
    />
  );
}

export interface ToolSnippetFrameProps {
  toolId: string;
  toolName?: string;
  toolInput?: string;
  toolOutput?: string;
  toolStatus?: string;
  /** Optional structured data override (when referenced from an inline `adi-snippet` JSON envelope). */
  overrideData?: unknown;
  source?: string;
  headerActions?: ReactNode;
  onSendMessage?: (text: string) => void | Promise<void>;
  onUpdateModelContext?: (context: McpAppModelContext | null, frameKey?: string) => void;
  className?: string;
}

/**
 * Renders a registered `adi-tools` tool's `ui.html` template in the shared sandbox, allowing
 * interactive `tools/call` callbacks strictly back into that same tool (`POST /api/tools/run`).
 */
export function ToolSnippetFrame({
  toolId,
  toolName,
  toolInput = "",
  toolOutput = "",
  toolStatus = "ok",
  overrideData,
  source,
  headerActions,
  onSendMessage,
  onUpdateModelContext,
  className,
}: ToolSnippetFrameProps) {
  const [reloadNonce, setReloadNonce] = useState(0);

  const uiQuery = useQuery({
    queryKey: [...toolUiKey(toolId, source), reloadNonce],
    queryFn: ({ signal }) => loadToolUi(toolId, source, signal),
    staleTime: 30_000,
    retry: 1,
  });

  const parsedInput = useMemo(() => parseToolInput(toolInput), [toolInput]);
  const computedResult = useMemo(() => {
    if (overrideData !== undefined) {
      return {
        content: [{ type: "text", text: JSON.stringify(overrideData) }],
        structuredContent:
          overrideData && typeof overrideData === "object" && !Array.isArray(overrideData)
            ? (overrideData as Record<string, unknown>)
            : { value: overrideData },
      };
    }
    if (toolStatus === "running" && !toolOutput.trim()) return null;
    return buildToolResult(toolOutput, toolStatus);
  }, [overrideData, toolOutput, toolStatus]);

  const preparedHtml = useMemo(() => {
    if (!uiQuery.data?.has_ui || !uiQuery.data.content) return null;
    return prepareSnippetHtml(uiQuery.data.content);
  }, [uiQuery.data]);

  const handleCallTool = useCallback(
    (_name: string, args: Record<string, unknown>, signal: AbortSignal) =>
      runAdiToolAsCallResult(toolId, coerceToolCliArgs(args), source, signal),
    [toolId, source],
  );

  const handleListTools = useCallback(
    async () => ({
      tools: [
        {
          name: toolId,
          ...(toolName ? { title: toolName } : {}),
          inputSchema: { type: "object", properties: {} },
        },
      ],
    }),
    [toolId, toolName],
  );

  return (
    <SandboxedUiFrame
      frameKey={`tool:${toolId}`}
      label={toolName || toolId}
      badge={`tool:${toolId}`}
      preparedHtml={preparedHtml}
      isLoading={uiQuery.isLoading}
      error={
        uiQuery.error
          ? uiQuery.error instanceof Error
            ? uiQuery.error.message
            : "Failed to load tool UI snippet."
          : uiQuery.data && !uiQuery.data.has_ui
            ? `Tool \`${toolId}\` has no ui.html template.`
            : null
      }
      toolInput={parsedInput}
      toolResult={computedResult}
      toolStatus={toolStatus}
      contextSourceId={`tool:${toolId}`}
      contextToolName={toolName || toolId}
      expectBridge={true}
      headerActions={headerActions}
      onReload={() => setReloadNonce((n) => n + 1)}
      onCallTool={handleCallTool}
      onListTools={handleListTools}
      onSendMessage={onSendMessage}
      onUpdateModelContext={onUpdateModelContext}
      className={className}
    />
  );
}

export interface InlineSnippetFrameProps {
  title?: string;
  badge?: string;
  html: string;
  data?: unknown;
  toolInput?: string;
  toolName?: string;
  headerActions?: ReactNode;
  onSendMessage?: (text: string) => void | Promise<void>;
  onUpdateModelContext?: (context: McpAppModelContext | null, frameKey?: string) => void;
  className?: string;
}

/**
 * Renders an inline interactive HTML snippet emitted by ANY agent tool (`Bash`, `PyCode`, `TsCode`,
 * CLI script) or assistant markdown (` ```adi-ui ` / ` ```adi-snippet `) under strict no-network
 * CSP in an opaque sandbox iframe.
 */
export function InlineSnippetFrame({
  title,
  badge,
  html,
  data,
  toolInput = "",
  toolName = "snippet",
  headerActions,
  onSendMessage,
  onUpdateModelContext,
  className,
}: InlineSnippetFrameProps) {
  const preparedHtml = useMemo(() => prepareSnippetHtml(html), [html]);
  const contentHash = useMemo(() => hashText(html), [html]);
  const parsedInput = useMemo(() => parseToolInput(toolInput), [toolInput]);
  const computedResult = useMemo(() => {
    if (data === undefined) return null;
    return {
      content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data) }],
      ...(data && typeof data === "object" && !Array.isArray(data)
        ? { structuredContent: data as Record<string, unknown> }
        : { structuredContent: { value: data } }),
    };
  }, [data]);

  return (
    <SandboxedUiFrame
      frameKey={`inline:${title || toolName}:${contentHash}`}
      label={title || "Interactive Snippet"}
      badge={badge}
      preparedHtml={preparedHtml}
      toolInput={parsedInput}
      toolResult={computedResult}
      contextSourceId="snippet"
      contextToolName={title || toolName}
      expectBridge={true}
      headerActions={headerActions}
      onSendMessage={onSendMessage}
      onUpdateModelContext={onUpdateModelContext}
      className={className}
    />
  );
}
