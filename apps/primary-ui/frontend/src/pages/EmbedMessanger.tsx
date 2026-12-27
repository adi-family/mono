import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import {
  AppWindow,
  ArrowLeft,
  Bot,
  ExternalLink,
  LoaderCircle,
  MessageSquarePlus,
  Search,
  Square,
  X,
} from "lucide-react";
import { Button, ChatComposer, ChatThread, cn } from "@design-system/ui";

import { appChatTranscriptEntries } from "../components/AppChatTranscript";
import { RichComposerInput } from "../components/RichComposerInput";
import { loadTools, toolsKey } from "../lib/agents";
import {
  attachmentUrl,
  getAgents,
  getConversation,
  getConversationIndex,
  replyToConversation,
  startConversation,
  stopConversation,
  uploadImage,
  type Agent,
  type AgentPeek,
  type Conversation,
  type ConversationRef,
} from "../lib/app-chat";
import type { DraftImage } from "../lib/app-chat-composer";
import { errorText } from "../lib/app-chat-errors";
import { cleanTitleText, previewText } from "../lib/app-chat-model";
import { conversationAge } from "../lib/app-chat-sidebar";
import { conversationKey, sameConversation } from "../lib/app-chat-sources";
import { useChatPreferences } from "../lib/chat-preferences";
import {
  loadMcpAppAgentCatalog,
  mcpAppAgentCatalogKey,
  type McpAppModelContext,
} from "../lib/mcp-apps";

function parseAgentFilter(params: URLSearchParams): string[] {
  const raw = [
    ...(params.get("agents")?.split(",") ?? []),
    ...(params.get("agent")?.split(",") ?? []),
  ];
  const unique = Array.from(new Set(raw.map((s) => s.trim()).filter(Boolean)));
  return unique;
}

function conversationTitle(c: Conversation): string {
  return (
    cleanTitleText(c.title) || previewText(c.message) || c.agent.trim() || "Untitled conversation"
  );
}

/** What a message tells the agent of a context that goes with it. */
function contextBlock(ctx: McpAppModelContext): string {
  const parts: string[] = [];
  if (ctx.text.trim()) parts.push(ctx.text.trim());
  if (ctx.structuredContent) {
    parts.push(`\`\`\`json\n${JSON.stringify(ctx.structuredContent, null, 2)}\n\`\`\``);
  }
  return `[Context from MCP App ${ctx.toolName} (${ctx.serverId})]\n${parts.join("\n")}`;
}

const maxEmbedFilesPerMessage = 6;
const tooManyEmbedFilesMessage = "Attach up to six files per message.";

export function EmbedMessanger() {
  const [params, setParams] = useSearchParams();
  const qc = useQueryClient();
  const [preferences] = useChatPreferences();

  const agentFilter = useMemo(() => parseAgentFilter(params), [params]);
  const agentFilterSet = useMemo(() => new Set(agentFilter), [agentFilter]);

  const initialRun = params.get("run") ?? "";
  const initialAgent = params.get("activeAgent") ?? agentFilter[0] ?? "";
  const initialDraft = params.get("draft") ?? params.get("prompt") ?? "";

  const [active, setActive] = useState<ConversationRef | null>(() =>
    initialRun && initialAgent ? { agent: initialAgent, runId: initialRun } : null,
  );
  const [selectedNewAgent, setSelectedNewAgent] = useState<string>(agentFilter[0] ?? "");
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState(initialDraft);
  const [attachments, setAttachments] = useState<DraftImage[]>([]);
  const attachmentsRef = useRef<DraftImage[]>([]);
  const nextAttachmentIdRef = useRef(0);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  /** Whether the user or the host page has left the chat since the last message was sent from it. */
  const leftChatRef = useRef(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [appContexts, setAppContexts] = useState<Record<string, McpAppModelContext>>({});
  const [mobileView, setMobileView] = useState<"list" | "thread">(
    initialRun || initialDraft ? "thread" : "list",
  );
  const composerBoxRef = useRef<HTMLDivElement>(null);

  const focusComposerEnd = () => {
    requestAnimationFrame(() => {
      const input = composerBoxRef.current?.querySelector<HTMLElement>(
        '[data-slot="chat-composer-input"], [contenteditable="true"], textarea',
      );
      if (!input) return;
      input.focus();
      if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
        const len = input.value.length;
        input.setSelectionRange(len, len);
      } else if (input.isContentEditable) {
        const selection = window.getSelection();
        if (selection) {
          const range = document.createRange();
          range.selectNodeContents(input);
          range.collapse(false);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
    });
  };

  // Focus composer with cursor at end when opened with a prefilled draft, and clean the URL param.
  useEffect(() => {
    if (!initialDraft) return;
    focusComposerEnd();
    if (params.has("draft") || params.has("prompt")) {
      const next = new URLSearchParams(params);
      next.delete("draft");
      next.delete("prompt");
      setParams(next, { replace: true });
    }
    // Only run once on mount for the initial URL prefill.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Allow host dashboards to prefill the composer via postMessage without auto-sending.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!event.data || typeof event.data !== "object") return;
      if (event.data.type === "adi:embed:prefill" && typeof event.data.draft === "string") {
        if (event.data.newChat !== false) {
          leftChatRef.current = true;
          setActive(null);
          setMobileView("thread");
        }
        setDraft(event.data.draft);
        setSendError(null);
        focusComposerEnd();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const agentsQuery = useQuery({
    queryKey: ["embed-agents"],
    queryFn: ({ signal }) => getAgents(signal),
    refetchInterval: 15_000,
  });

  /** The agents whose chats were opened here. Once left, only the list tells how a run goes on. */
  const openedAgentsRef = useRef(new Set<string>());
  if (active) openedAgentsRef.current.add(active.agent);

  const indexQuery = useQuery({
    queryKey: ["embed-conversations", agentFilter],
    queryFn: ({ signal }) =>
      getConversationIndex(signal, undefined, {
        ...(agentFilter.length > 0
          ? { agents: [...new Set([...agentFilter, ...openedAgentsRef.current])] }
          : {}),
        filter: "all",
        limit: 80,
      }),
    refetchInterval: 3_000,
  });

  const availableAgents = useMemo<Agent[]>(() => {
    const all = agentsQuery.data ?? [];
    if (agentFilterSet.size === 0) return all;
    return all.filter((a) => agentFilterSet.has(a.name));
  }, [agentsQuery.data, agentFilterSet]);

  useEffect(() => {
    if (!selectedNewAgent && availableAgents.length > 0) {
      setSelectedNewAgent(availableAgents[0]!.name);
    }
  }, [availableAgents, selectedNewAgent]);

  const conversations = useMemo<Conversation[]>(() => {
    const rows = indexQuery.data?.conversations ?? [];
    const byAgent =
      agentFilterSet.size === 0 ? rows : rows.filter((c) => agentFilterSet.has(c.agent));
    const q = search.trim().toLowerCase();
    if (!q) return byAgent;
    return byAgent.filter((c) => `${c.title} ${c.message} ${c.agent}`.toLowerCase().includes(q));
  }, [indexQuery.data, agentFilterSet, search]);

  const threadQuery = useQuery({
    queryKey: ["embed-thread", active?.agent, active?.runId],
    enabled: Boolean(active),
    queryFn: ({ signal }) => getConversation(active!, signal),
    refetchInterval: (q) => (q.state.data?.running ? 1_200 : 5_000),
  });

  const mcpCatalogQuery = useQuery({
    queryKey: mcpAppAgentCatalogKey(active?.agent ?? "", active?.source),
    queryFn: ({ signal }) => loadMcpAppAgentCatalog(active!.agent, active!.source, signal),
    enabled: Boolean(active?.agent),
    staleTime: 60_000,
    retry: 0,
  });

  const toolsQuery = useQuery({
    queryKey: toolsKey(active?.source),
    queryFn: loadTools(active?.source),
    enabled: Boolean(active?.agent),
    staleTime: 60_000,
    retry: 0,
  });

  useEffect(() => {
    setAppContexts({});
  }, [active?.agent, active?.runId]);

  const handleUpdateModelContext = useCallback(
    (context: McpAppModelContext | null, key?: string) => {
      const slotKey =
        key ??
        context?.frameKey ??
        (context ? `${context.serverId}:${context.toolName}` : undefined);
      setAppContexts((prev) => {
        if (!context) {
          if (!slotKey) return {};
          if (!(slotKey in prev)) return prev;
          const next = { ...prev };
          delete next[slotKey];
          return next;
        }
        const entryKey = slotKey ?? `${context.serverId}:${context.toolName}`;
        return { ...prev, [entryKey]: context };
      });
    },
    [],
  );

  const activeAppContexts = Object.entries(appContexts);

  const snapshot = threadQuery.data ?? null;
  /** The runs whose end the parent frame is to hear of, and whether each was seen running yet. */
  const awaitedRunsRef = useRef(new Map<string, boolean>());

  /** For a run that just got a message: the next answers about it may be from before that. */
  const awaitRun = (ref: ConversationRef) => {
    const key = conversationKey(ref);
    if (!awaitedRunsRef.current.has(key)) awaitedRunsRef.current.set(key, false);
  };

  /**
   * Takes in whether a run goes on. Notifies the parent frame if this shows its end, so that host
   * dashboards can refresh their data, and returns whether it does.
   */
  const noteRun = useCallback((ref: ConversationRef, running: boolean): boolean => {
    const key = conversationKey(ref);
    if (running) awaitedRunsRef.current.set(key, true);
    if (running || !awaitedRunsRef.current.get(key)) return false;
    awaitedRunsRef.current.delete(key);
    try {
      window.parent?.postMessage(
        { type: "adi:embed:run-finished", agent: ref.agent, runId: ref.runId },
        "*",
      );
    } catch {
      // Ignore cross-origin postMessage restrictions if any.
    }
    return true;
  }, []);

  useEffect(() => {
    if (active && snapshot && noteRun(active, snapshot.running)) {
      void qc.invalidateQueries({ queryKey: ["embed-conversations"] });
    }
  }, [active, snapshot, noteRun, qc]);

  const activeRef = useRef(active);
  activeRef.current = active;
  // Once the user or the host page has opened another chat, only the list tells how a run goes on.
  // The end of the open one is left to its thread, as the list may be older.
  useEffect(() => {
    for (const row of indexQuery.data?.conversations ?? []) {
      if (!row.running && sameConversation(row, activeRef.current)) continue;
      if (!awaitedRunsRef.current.has(conversationKey(row)) || !noteRun(row, row.running)) continue;
      // Its thread was left as running, and would report the same end when it is opened again.
      qc.setQueryData<AgentPeek>(
        ["embed-thread", row.agent, row.runId],
        (thread) => thread && { ...thread, running: false },
      );
    }
  }, [indexQuery.data, noteRun, qc]);

  const updateAttachments = (updater: (current: DraftImage[]) => DraftImage[]) => {
    const next = updater(attachmentsRef.current);
    attachmentsRef.current = next;
    setAttachments(next);
  };

  const addFiles = (files: File[]) => {
    if (!files.length) return;
    const room = Math.max(0, maxEmbedFilesPerMessage - attachmentsRef.current.length);
    setAttachmentError(files.length > room ? tooManyEmbedFilesMessage : null);
    for (const file of files.slice(0, room)) {
      const id = `embed-file-${++nextAttachmentIdRef.current}`;
      updateAttachments((current) => [...current, { id, name: file.name, status: "uploading" }]);
      void uploadImage(file).then(
        (uploaded) =>
          updateAttachments((current) =>
            current.map((item) =>
              item.id === id
                ? {
                    id,
                    name: item.name,
                    status: "ready",
                    attachmentId: uploaded.id,
                    mediaType: uploaded.media_type,
                    url: attachmentUrl(uploaded.id),
                  }
                : item,
            ),
          ),
        (err: unknown) =>
          updateAttachments((current) =>
            current.map((item) =>
              item.id === id
                ? { id, name: item.name, status: "failed", error: errorText(err) }
                : item,
            ),
          ),
      );
    }
  };

  const removeAttachment = (id: string) => {
    updateAttachments((current) => current.filter((item) => item.id !== id));
    setAttachmentError(null);
  };

  const openConversation = (ref: ConversationRef) => {
    leftChatRef.current = true;
    setActive(ref);
    setSendError(null);
    updateAttachments(() => []);
    setAttachmentError(null);
    setMobileView("thread");
    const next = new URLSearchParams(params);
    next.set("run", ref.runId);
    next.set("activeAgent", ref.agent);
    setParams(next, { replace: true });
  };

  const startNewChat = () => {
    leftChatRef.current = true;
    setActive(null);
    setSendError(null);
    updateAttachments(() => []);
    setAttachmentError(null);
    setMobileView("thread");
    const next = new URLSearchParams(params);
    next.delete("run");
    next.delete("activeAgent");
    setParams(next, { replace: true });
  };

  const targetAgent = useMemo(() => {
    const name = active?.agent ?? selectedNewAgent;
    return availableAgents.find((a) => a.name === name) ?? null;
  }, [active?.agent, selectedNewAgent, availableAgents]);

  const sendMessage = async (overrideText?: string) => {
    const isProgrammatic = overrideText !== undefined;
    const rawText = (overrideText ?? draft).trim();
    const takenAttachments = isProgrammatic ? [] : attachmentsRef.current;
    const readyAttachmentIds = takenAttachments.flatMap((item) =>
      item.status === "ready" ? [item.attachmentId] : [],
    );
    if (!isProgrammatic && readyAttachmentIds.length !== takenAttachments.length) {
      throw new Error("Wait for files to upload, or remove failed attachments.");
    }
    if (!rawText && readyAttachmentIds.length === 0) {
      if (isProgrammatic) throw new Error("Message cannot be empty.");
      return;
    }
    // ChatComposer empties its box before `onSend` and restores it only if `onSend` rejects. Ours
    // never does, or the composer would add an error line of its own to this page's. A draft that is
    // in the box when the answer comes is one that the host page prefilled meanwhile, and it stays.
    const restoreDraft = () => {
      if (!isProgrammatic) setDraft((current) => current || draft);
    };
    const restoreAttachments = () => {
      if (!isProgrammatic && takenAttachments.length > 0) {
        updateAttachments((current) =>
          [...takenAttachments, ...current].slice(0, maxEmbedFilesPerMessage),
        );
      }
    };
    if (sendingRef.current) {
      restoreDraft();
      throw new Error("A message is already being sent.");
    }
    const sentContexts = new Map(
      isProgrammatic ? [] : activeAppContexts.map(([key, ctx]) => [key, contextBlock(ctx)]),
    );
    const text = [...sentContexts.values(), ...(rawText ? [rawText] : [])].join("\n\n");
    setSendError(null);
    if (!isProgrammatic && takenAttachments.length > 0) {
      updateAttachments(() => []);
      setAttachmentError(null);
    }
    sendingRef.current = true;
    leftChatRef.current = false;
    setSending(true);
    try {
      if (active) {
        const updated = await replyToConversation(active, text, {
          attachments: readyAttachmentIds,
        });
        // What an app has attached meanwhile is for the next message. So is all that is attached in
        // another chat, if one was opened, even if it is the same as what was sent.
        if (sameConversation(active, activeRef.current)) {
          setAppContexts((current) =>
            Object.fromEntries(
              Object.entries(current).filter(
                ([key, ctx]) => contextBlock(ctx) !== sentContexts.get(key),
              ),
            ),
          );
        }
        awaitRun(active);
        qc.setQueryData(["embed-thread", active.agent, active.runId], updated);
        void qc.invalidateQueries({ queryKey: ["embed-conversations"] });
      } else {
        const agentName = selectedNewAgent || availableAgents[0]?.name || agentFilter[0];
        if (!agentName) throw new Error("No agent selected.");
        const created = await startConversation(agentName, text, {
          attachments: readyAttachmentIds,
        });
        awaitRun(created);
        // Whoever has gone elsewhere meanwhile stays there. A draft that the host page put into a
        // new chat would even become a reply here.
        if (!leftChatRef.current) openConversation(created);
        void qc.invalidateQueries({ queryKey: ["embed-conversations"] });
      }
    } catch (err) {
      restoreDraft();
      restoreAttachments();
      setSendError(err instanceof Error ? err.message : "Failed to send message.");
      throw err;
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const handleStop = async () => {
    if (!active) return;
    try {
      await stopConversation(active);
      void qc.invalidateQueries({ queryKey: ["embed-thread", active.agent, active.runId] });
      void qc.invalidateQueries({ queryKey: ["embed-conversations"] });
    } catch {
      // Best-effort stop.
    }
  };

  const needsSetup = Boolean(targetAgent && !targetAgent.runnable);
  const activeConversationRow = active
    ? (conversations.find((c) => c.runId === active.runId && c.agent === active.agent) ?? null)
    : null;

  return (
    <div className="bg-background text-foreground flex h-dvh w-full overflow-hidden">
      {/* Left pane: Conversations list */}
      <aside
        className={cn(
          "border-border bg-card/40 flex w-full shrink-0 flex-col border-r md:w-64 lg:w-72",
          mobileView === "thread" ? "hidden md:flex" : "flex",
        )}
      >
        <div className="border-border flex h-12 shrink-0 items-center justify-between gap-2 border-b px-3">
          <div className="flex min-w-0 items-center gap-2">
            <Bot className="text-primary size-4 shrink-0" />
            <span className="truncate text-xs font-semibold">
              {agentFilter.length === 1 ? agentFilter[0] : "Conversations"}
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1 px-2 text-xs"
            onClick={startNewChat}
          >
            <MessageSquarePlus className="size-3.5" />
            New
          </Button>
        </div>

        <div className="border-border border-b p-2">
          <div className="relative">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search conversations…"
              className="border-input bg-background text-foreground placeholder:text-muted-foreground focus:ring-ring w-full rounded-md border py-1.5 pr-2.5 pl-8 text-xs focus:ring-1 focus:outline-none"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-1.5">
          {indexQuery.isLoading ? (
            <p className="text-muted-foreground p-4 text-center text-xs">Loading conversations…</p>
          ) : conversations.length === 0 ? (
            <div className="space-y-2 p-4 text-center">
              <p className="text-muted-foreground text-xs">No conversations yet.</p>
              <Button type="button" size="sm" onClick={startNewChat} className="h-7 text-xs">
                Start a chat
              </Button>
            </div>
          ) : (
            <div className="space-y-0.5">
              {conversations.map((c) => {
                const isSelected = active?.runId === c.runId && active?.agent === c.agent;
                return (
                  <button
                    key={`${c.agent}:${c.runId}`}
                    type="button"
                    onClick={() => openConversation({ agent: c.agent, runId: c.runId })}
                    className={cn(
                      "w-full rounded-md px-2.5 py-2 text-left transition-colors cursor-pointer",
                      isSelected
                        ? "bg-accent text-foreground"
                        : "hover:bg-accent/50 text-foreground/90",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium">{conversationTitle(c)}</span>
                      <span className="text-muted-foreground shrink-0 text-[10px]">
                        {c.running ? (
                          <LoaderCircle className="text-primary size-3 animate-spin" />
                        ) : (
                          conversationAge(c.lastActivity)
                        )}
                      </span>
                    </div>
                    {agentFilter.length !== 1 && (
                      <div className="text-muted-foreground mt-0.5 truncate text-[10.5px]">
                        {c.agent}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      {/* Right pane: Opened conversation or New Chat */}
      <main
        className={cn(
          "flex min-w-0 flex-1 flex-col overflow-hidden",
          mobileView === "list" ? "hidden md:flex" : "flex",
        )}
      >
        {/* Thread header */}
        <header className="border-border flex h-12 shrink-0 items-center justify-between gap-2 border-b px-3">
          <div className="flex min-w-0 items-center gap-2">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7 md:hidden"
              onClick={() => {
                leftChatRef.current = true;
                setMobileView("list");
              }}
              aria-label="Back to conversations"
            >
              <ArrowLeft className="size-4" />
            </Button>
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold">
                {active
                  ? activeConversationRow
                    ? conversationTitle(activeConversationRow)
                    : active.agent
                  : "New conversation"}
              </div>
              <div className="text-muted-foreground truncate text-[10.5px]">
                {active?.agent ?? selectedNewAgent ?? "Select an agent"}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {snapshot?.running && (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                className="h-7 gap-1 px-2 text-xs"
                onClick={() => void handleStop()}
              >
                <Square className="size-3 fill-current" /> Stop
              </Button>
            )}
            <a
              href={
                active
                  ? `/chats/${encodeURIComponent(active.runId)}`
                  : `/settings/agents${targetAgent ? `?agent=${encodeURIComponent(targetAgent.name)}` : ""}`
              }
              target="_blank"
              rel="noopener noreferrer"
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 rounded px-2 py-1 text-[11px]"
              title="Open in ADI Control Panel"
            >
              <ExternalLink className="size-3.5" />
            </a>
          </div>
        </header>

        {/* Thread content */}
        {active ? (
          snapshot ? (
            <ChatThread className="min-h-0 flex-1 px-3 py-4 sm:px-4">
              {appChatTranscriptEntries({
                conversation: active,
                snapshot,
                conversations,
                onOpenConversation: openConversation,
                preferences,
                mcpAppServers: mcpCatalogQuery.data?.servers,
                adiTools: toolsQuery.data?.tools,
                onSendMessage: (text) => sendMessage(text),
                onUpdateModelContext: handleUpdateModelContext,
              })}
            </ChatThread>
          ) : (
            <div className="flex flex-1 items-center justify-center p-6">
              <p className="text-muted-foreground flex items-center gap-2 text-xs">
                <LoaderCircle className="size-3.5 animate-spin" /> Loading conversation…
              </p>
            </div>
          )
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <div className="bg-primary/10 text-primary flex size-10 items-center justify-center rounded-xl">
              <Bot className="size-5" />
            </div>
            <div className="space-y-1">
              <h2 className="text-sm font-semibold">
                {targetAgent ? `Chat with ${targetAgent.name}` : "Start a new conversation"}
              </h2>
              <p className="text-muted-foreground max-w-xs text-xs">
                Send a message to start a new conversation.
              </p>
            </div>
            {availableAgents.length > 1 && (
              <select
                value={selectedNewAgent}
                onChange={(e) => setSelectedNewAgent(e.target.value)}
                className="border-input bg-background text-foreground rounded-md border px-2.5 py-1.5 text-xs"
              >
                {availableAgents.map((a) => (
                  <option key={a.name} value={a.name}>
                    {a.name}
                  </option>
                ))}
              </select>
            )}
            {needsSetup && targetAgent && (
              <div className="border-warning/40 bg-warning/10 max-w-sm rounded-lg border p-3 text-xs">
                <p className="font-medium">This agent needs an LLM backend</p>
                <p className="text-muted-foreground mt-1">
                  Attach an LLM backend to <code>{targetAgent.name}</code> in ADI Settings first.
                </p>
                <a
                  href={`/settings/agents?agent=${encodeURIComponent(targetAgent.name)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary mt-2 inline-flex items-center gap-1 font-medium underline underline-offset-2"
                >
                  Open Agent Settings <ExternalLink className="size-3" />
                </a>
              </div>
            )}
          </div>
        )}

        {/* Composer */}
        <div ref={composerBoxRef} className="border-border shrink-0 border-t px-3 py-2.5 sm:px-4">
          {attachmentError && (
            <p role="alert" className="text-destructive mb-2 text-xs">
              {attachmentError}
            </p>
          )}
          {sendError && (
            <p role="alert" className="text-destructive mb-2 text-xs">
              {sendError}
            </p>
          )}
          {activeAppContexts.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              {activeAppContexts.map(([ctxKey, ctx]) => {
                const preview =
                  ctx.text.trim() ||
                  (ctx.structuredContent ? JSON.stringify(ctx.structuredContent) : "");
                return (
                  <div
                    key={ctxKey}
                    className="bg-muted/60 border-border inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px]"
                  >
                    <AppWindow
                      className="text-muted-foreground size-3 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="shrink-0 font-medium">{ctx.toolName}</span>
                    {preview && <span className="text-muted-foreground truncate">{preview}</span>}
                    <button
                      type="button"
                      aria-label={`Clear ${ctx.toolName} context`}
                      onClick={() => handleUpdateModelContext(null, ctxKey)}
                      className="text-muted-foreground hover:text-foreground ml-1 rounded-full p-0.5"
                    >
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          <ChatComposer
            value={draft}
            onValueChange={setDraft}
            onSend={() => void sendMessage().catch(() => {})}
            attachments={attachments}
            attachmentsBusy={attachments.some((item) => item.status === "uploading")}
            onFilesSelect={addFiles}
            onAttachmentRemove={removeAttachment}
            {...(sending
              ? { disabled: true, disabledReason: "Sending message…" }
              : needsSetup
                ? {
                    disabled: true,
                    disabledReason: "Attach an LLM backend in ADI Settings to chat.",
                  }
                : !active && availableAgents.length === 0 && agentFilter.length === 0
                  ? { disabled: true, disabledReason: "No agent available." }
                  : { disabled: false })}
            placeholder={
              needsSetup
                ? "Attach an LLM backend in ADI Settings to chat…"
                : active
                  ? "Reply…"
                  : `Message ${targetAgent?.name ?? "assistant"}…`
            }
            renderInput={(inputProps) => <RichComposerInput {...inputProps} />}
          />
        </div>
      </main>
    </div>
  );
}
