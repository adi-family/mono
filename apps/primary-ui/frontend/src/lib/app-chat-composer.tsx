import {
  createContext,
  startTransition,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";

import {
  attachmentUrl,
  getConversation,
  replyToConversation,
  snapshotPageSize,
  startConversation,
  uploadImage,
  type AgentAttachment,
  type AgentPeek,
  type AgentTurn,
  type ConversationRef,
  type ReplyOptions,
} from "./app-chat";
import { errorText, useScopedErrors } from "./app-chat-errors";
import { useChatList } from "./app-chat-list";
import { confirmsReply, latestTurnSeq, selectionKeyOf } from "./app-chat-model";
import { chatQueryKeys, chatRouteRunId, invalidSourceMessage } from "./app-chat-queries";
import { useChatSelection } from "./app-chat-selection";
import { useChatThread } from "./app-chat-thread";
import { conversationHref } from "./app-chat-transcript";
import { focusChatComposerInput } from "./quick-actions";

type ImageUpload =
  | { status: "uploading" }
  | { status: "ready"; attachmentId: string; mediaType: string; url: string }
  | { status: "failed"; error: string };
export type DraftImage = { id: string; name: string } & ImageUpload;

export interface OptimisticSend {
  key: string;
  agent: string;
  source?: string;
  text: string;
  images: DraftImage[];
  mode: "regular" | "asap";
  isNewThread: boolean;
}

const maxImagesPerMessage = 6;
const tooManyImagesMessage = "Attach up to six files per message.";
const mobileViewport = "(max-width: 767px)";

/**
 * The write can succeed before snapshot generation or delivery fails.
 * Reconcile with a read; never repeat the mutation automatically.
 */
async function deliverReply(
  target: ConversationRef,
  message: string,
  options: Required<Pick<ReplyOptions, "attachments" | "mode">>,
  baselineSeq: number | null,
): Promise<AgentPeek> {
  try {
    return await replyToConversation(target, message, options);
  } catch (sendError) {
    if (baselineSeq === null) throw sendError;
    const confirmed = await getConversation(target).catch(() => undefined);
    if (!confirmed || !confirmsReply(confirmed, baselineSeq, message, options.attachments))
      throw sendError;
    return confirmed;
  }
}

/** The conversation the address bar names right now. A navigation shows there before React has rendered it. */
function addressedHref(): string | null {
  const runId = chatRouteRunId(window.location.pathname);
  if (!runId) return null;
  const params = new URLSearchParams(window.location.search);
  return conversationHref({ agent: "", runId, source: params.get("node") || undefined });
}

function useComposerState() {
  const {
    enabled,
    invalidSource,
    active,
    agent,
    activeSource,
    selectionKey,
    routeNamesConversation,
    isCurrentSelection,
    openConversation,
    recordLaunch,
  } = useChatSelection();
  const { snapshot, adoptResponse, refreshAfterAction, rewindTo } = useChatThread();
  const { conversations, sourceStates } = useChatList();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const pendingDraftRef = useRef<string | null>(null);
  const [imageDrafts, setImageDrafts] = useState<Record<string, DraftImage[]>>({});
  const [pendingSends, setPendingSends] = useState<Record<string, OptimisticSend>>({});
  const imageErrors = useScopedErrors();
  const sendErrors = useScopedErrors();
  // Uploads settle outside React's update cycle and need the newest list synchronously.
  const imageDraftsRef = useRef(imageDrafts);
  const nextImageId = useRef(0);
  const sending = useRef(new Set<string>());

  function updateImages(key: string, update: (images: DraftImage[]) => DraftImage[]) {
    const next = { ...imageDraftsRef.current, [key]: update(imageDraftsRef.current[key] ?? []) };
    imageDraftsRef.current = next;
    setImageDrafts(next);
  }

  function settleImage(id: string, upload: ImageUpload) {
    // It may wait in another chat than the one it was added to, or have been removed.
    const key = Object.keys(imageDraftsRef.current).find((each) =>
      imageDraftsRef.current[each].some((image) => image.id === id),
    );
    if (key === undefined) return;
    updateImages(key, (images) =>
      images.map((image) => (image.id === id ? { id, name: image.name, ...upload } : image)),
    );
  }

  /** Moves what waits in one composer, files included, into another. */
  function moveDraft(from: string, to: string) {
    setDrafts(({ [from]: draft, ...current }) => ({
      ...current,
      [to]: [current[to], draft].filter(Boolean).join("\n\n"),
    }));
    const images = imageDraftsRef.current[from] ?? [];
    updateImages(from, () => []);
    updateImages(to, (current) => [...current, ...images]);
  }

  function addImages(files: File[]) {
    const key = selectionKey;
    const source = activeSource;
    const room = Math.max(0, maxImagesPerMessage - (imageDraftsRef.current[key]?.length ?? 0));
    if (files.length > room) imageErrors.report(key, tooManyImagesMessage);
    else imageErrors.dismiss(key);
    for (const file of files.slice(0, room)) {
      const id = `draft-image-${++nextImageId.current}`;
      updateImages(key, (images) => [...images, { id, name: file.name, status: "uploading" }]);
      void uploadImage(file, source).then(
        (image) =>
          settleImage(id, {
            status: "ready",
            attachmentId: image.id,
            mediaType: image.media_type,
            url: attachmentUrl(image.id, source),
          }),
        (error: unknown) => settleImage(id, { status: "failed", error: errorText(error) }),
      );
    }
  }

  async function sendMessage(message: string, mode: "regular" | "asap" = "asap") {
    const key = selectionKey;
    const images = imageDraftsRef.current[key] ?? [];
    const attachments = images.flatMap((image) =>
      image.status === "ready" ? [image.attachmentId] : [],
    );
    if (invalidSource) throw new Error(invalidSourceMessage);
    if (!agent) throw new Error("Choose an agent before sending a message.");
    if (sending.current.has(key))
      throw new Error("A message is already being sent to this conversation.");
    if (attachments.length !== images.length)
      throw new Error("Wait for files to upload, or remove failed attachments.");
    if (!message.trim() && !images.length) throw new Error("Write a message or attach a file.");

    const submittedDraft = drafts[key] ?? "";
    const targetActive = active;
    const targetAgent = agent;
    const targetSource = activeSource;
    const baselineSeq = latestTurnSeq(snapshot?.saved ? undefined : snapshot);
    const optimisticAttachments: AgentAttachment[] = images.flatMap((image) =>
      image.status === "ready"
        ? [{ id: image.attachmentId, name: image.name, media_type: image.mediaType, size: 0 }]
        : [],
    );

    sendErrors.dismiss(key);
    sending.current.add(key);
    setDrafts((current) => (current[key] === submittedDraft ? { ...current, [key]: "" } : current));
    updateImages(key, (current) =>
      current.filter((image) => !images.some((submitted) => submitted.id === image.id)),
    );
    setPendingSends((current) => ({
      ...current,
      [key]: {
        key,
        agent: targetAgent,
        source: targetSource,
        text: message,
        images,
        mode,
        isNewThread: !targetActive,
      },
    }));

    // Run the network launch/reply in the background so the chat opens and shows the user's
    // message immediately instead of blocking the composer on "Sending message…".
    void (async () => {
      try {
        if (targetActive) {
          adoptResponse(
            await deliverReply(targetActive, message, { attachments, mode }, baselineSeq),
          );
        } else {
          const created = await startConversation(targetAgent, message, {
            source: targetSource,
            attachments,
          });
          recordLaunch({
            agent: created.agent,
            ...(created.source ? { source: created.source } : {}),
          });
          const now = Date.now();
          const optimisticPeek: AgentPeek = {
            name: created.agent,
            run_id: created.runId,
            running: true,
            answerable: true,
            interactive: false,
            caps: {},
            cwd: "",
            output: "",
            turns: [
              {
                role: "user",
                text: message,
                seq: 1,
                at: now,
                pending: false,
                queued: false,
                images: optimisticAttachments,
                steps: [],
              },
              {
                role: "assistant",
                text: "",
                seq: 2,
                at: now,
                pending: true,
                queued: false,
                images: [],
                steps: [],
              },
            ],
            total_turns: 2,
            state: "running",
            awaits: [],
          };
          queryClient.setQueryData(
            chatQueryKeys.snapshot(created, snapshotPageSize),
            optimisticPeek,
          );
          const createdKey = selectionKeyOf(created, created.agent, created.source);
          setDrafts((current) => ({
            ...current,
            [key]: "",
            [createdKey]: current[key] === submittedDraft ? "" : (current[key] ?? ""),
          }));
          if (isCurrentSelection(key)) openConversation(created);
        }
        setPendingSends((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
        void refreshAfterAction();
      } catch (error) {
        setPendingSends((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
        // `message` can hold more than the draft, as the page moves the contexts of MCP apps into
        // it. It can also have nothing to do with the draft, which was cleared for it all the same
        // and has to come back too.
        const unsentDraft = message.includes(submittedDraft.trim()) ? "" : submittedDraft;
        setDrafts((current) => ({
          ...current,
          [key]: [message, unsentDraft, current[key]].filter((text) => text?.trim()).join("\n\n"),
        }));
        if (images.length) {
          const restored = [...images, ...(imageDraftsRef.current[key] ?? [])];
          if (restored.length > maxImagesPerMessage) imageErrors.report(key, tooManyImagesMessage);
          updateImages(key, () => restored.slice(0, maxImagesPerMessage));
        }
        sendErrors.report(key, errorText(error));
      } finally {
        sending.current.delete(key);
      }
    })();
  }

  /**
   * Send a programmatic message (e.g. from an MCP App, an interactive snippet `ui/message` or a
   * live voice call) without clearing the user's active composer draft or stealing staged composer
   * attachments, and awaiting the actual HTTP delivery so failures reject instead of producing
   * false "Sent" receipts.
   */
  async function sendProgrammaticMessage(
    message: string,
    mode: "regular" | "asap" = "asap",
  ): Promise<void> {
    const key = selectionKey;
    if (invalidSource) throw new Error(invalidSourceMessage);
    if (!agent) throw new Error("Choose an agent before sending a message.");
    if (sending.current.has(key))
      throw new Error("A message is already being sent to this conversation.");
    if (!message.trim()) throw new Error("Message cannot be empty.");

    const targetActive = active;
    const targetAgent = agent;
    const targetSource = activeSource;
    const baselineSeq = latestTurnSeq(snapshot?.saved ? undefined : snapshot);

    sendErrors.dismiss(key);
    sending.current.add(key);
    setPendingSends((current) => ({
      ...current,
      [key]: {
        key,
        agent: targetAgent,
        source: targetSource,
        text: message,
        images: [],
        mode,
        isNewThread: !targetActive,
      },
    }));

    try {
      if (targetActive) {
        adoptResponse(
          await deliverReply(targetActive, message, { attachments: [], mode }, baselineSeq),
        );
      } else {
        const created = await startConversation(targetAgent, message, {
          source: targetSource,
          attachments: [],
        });
        recordLaunch({
          agent: created.agent,
          ...(created.source ? { source: created.source } : {}),
        });
        const now = Date.now();
        const optimisticPeek: AgentPeek = {
          name: created.agent,
          run_id: created.runId,
          running: true,
          answerable: true,
          interactive: false,
          caps: {},
          cwd: "",
          output: "",
          turns: [
            {
              role: "user",
              text: message,
              seq: 1,
              at: now,
              pending: false,
              queued: false,
              images: [],
              steps: [],
            },
            {
              role: "assistant",
              text: "",
              seq: 2,
              at: now,
              pending: true,
              queued: false,
              images: [],
              steps: [],
            },
          ],
          total_turns: 2,
          state: "running",
          awaits: [],
        };
        queryClient.setQueryData(chatQueryKeys.snapshot(created, snapshotPageSize), optimisticPeek);
        // The page turns into the new thread, and what waits in its composer goes along. The router
        // changes the page in a transition, so the composer has to be emptied in the same one: an
        // unaddressed chat page that is drawn with an empty composer opens the newest conversation.
        if (isCurrentSelection(key))
          startTransition(() => {
            moveDraft(key, selectionKeyOf(created, created.agent, created.source));
            openConversation(created);
          });
      }
      setPendingSends((current) => {
        if (!(key in current)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
      void refreshAfterAction();
    } catch (error) {
      setPendingSends((current) => {
        if (!(key in current)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
      sendErrors.report(key, errorText(error));
      throw error;
    } finally {
      sending.current.delete(key);
    }
  }

  /**
   * Resets the conversation to just before a sent message and puts that message, with its
   * attachments, back in the composer. Resolves to whether the conversation was reset.
   */
  async function editMessage(turn: AgentTurn): Promise<boolean> {
    const [key, source] = [selectionKey, activeSource];
    if (sending.current.has(key) || !(await rewindTo(turn))) return false;
    setDrafts((current) => ({ ...current, [key]: turn.text }));
    // The attachments are already stored, so they return as finished uploads.
    updateImages(key, () =>
      turn.images.map((image) => ({
        id: `draft-image-${++nextImageId.current}`,
        name: image.name,
        status: "ready" as const,
        attachmentId: image.id,
        mediaType: image.media_type,
        url: attachmentUrl(image.id, source),
      })),
    );
    imageErrors.dismiss(key);
    return true;
  }

  const recent = conversations.find((conversation) => conversation.source === activeSource);
  const recentHref = recent ? conversationHref(recent) : null;
  const recentSaved = sourceStates.find((state) => state.source === activeSource)?.saved === true;
  const isComposing = Boolean(drafts[selectionKey]) || Boolean(imageDrafts[selectionKey]?.length);
  // On desktop an unaddressed chat page opens the newest conversation, unless one is being written.
  // The list may still be the one saved on an earlier visit, whose newest can be out of date: the
  // page opens that at once and, when the machine answers with a different newest, follows it,
  // provided the reader is still where the page put them and has not started writing.
  const openedFromSaved = useRef<string | null>(null);
  const settled = enabled && !isComposing && !sending.current.has(selectionKey);
  const desktop = !window.matchMedia(mobileViewport).matches;
  // While this holds the page shows nothing of its own: a route change waits for whatever the
  // conversation still has to load, and a new-chat screen painted meanwhile would only flash.
  const openingRecent = settled && desktop && recentHref !== null && !routeNamesConversation;
  // A passive effect on purpose: on a first render the router starts listening for navigations in
  // a layout effect of its own, which runs after this component's, and would miss one made earlier.
  useEffect(() => {
    if (!settled) {
      openedFromSaved.current = null;
      return;
    }
    if (!recentHref || !desktop) return;
    if (openingRecent) {
      openedFromSaved.current = recentSaved ? recentHref : null;
      navigate(recentHref, { replace: true });
    } else if (openedFromSaved.current && !recentSaved) {
      const opened = openedFromSaved.current;
      openedFromSaved.current = null;
      // Asked of the address bar, not of this render: a click made a moment ago is already there.
      if (opened !== recentHref && addressedHref() === opened)
        navigate(recentHref, { replace: true });
    }
  }, [settled, desktop, openingRecent, recentHref, recentSaved, selectionKey, navigate]);

  useEffect(() => {
    if (!enabled || active || !agent) return;

    const params = new URLSearchParams(location.search);
    const routeDraft = params.get("draft");
    if (routeDraft) {
      pendingDraftRef.current = null;
      setDrafts((current) => ({ ...current, [selectionKey]: routeDraft }));
      params.delete("draft");
      const nextSearch = params.toString();
      navigate(`${location.pathname}${nextSearch ? `?${nextSearch}` : ""}${location.hash}`, {
        replace: true,
      });
      window.requestAnimationFrame(() => focusChatComposerInput());
      return;
    }

    if (pendingDraftRef.current !== null) {
      const text = pendingDraftRef.current;
      pendingDraftRef.current = null;
      setDrafts((current) => ({ ...current, [selectionKey]: text }));
    }
  }, [
    enabled,
    active,
    agent,
    selectionKey,
    location.pathname,
    location.search,
    location.hash,
    navigate,
  ]);

  return {
    draft: drafts[selectionKey] ?? "",
    setDraft: (value: string) => setDrafts((current) => ({ ...current, [selectionKey]: value })),
    setPendingDraft: (value: string) => {
      pendingDraftRef.current = value;
    },
    appendDraft: (text: string) =>
      setDrafts((current) => ({
        ...current,
        [selectionKey]: [current[selectionKey]?.trimEnd(), text.trim()].filter(Boolean).join(" "),
      })),
    images: imageDrafts[selectionKey] ?? [],
    imageError: imageErrors.message(selectionKey),
    pendingSend: pendingSends[selectionKey] ?? null,
    sendError: sendErrors.message(selectionKey),
    addImages,
    removeImage: (id: string) =>
      updateImages(selectionKey, (images) => images.filter((image) => image.id !== id)),
    sendMessage,
    sendProgrammaticMessage,
    editMessage,
    /** The newest conversation is about to replace an unaddressed chat page. */
    openingRecent,
  };
}

const ChatComposerContext = createContext<ReturnType<typeof useComposerState> | null>(null);

export function ChatComposerProvider({ children }: { children: ReactNode }) {
  return (
    <ChatComposerContext.Provider value={useComposerState()}>
      {children}
    </ChatComposerContext.Provider>
  );
}

/** The message being written. Only this context changes on a keystroke. */
export function useChatComposer() {
  const value = useContext(ChatComposerContext);
  if (!value) throw new Error("useChatComposer must be inside AppChatProvider.");
  return value;
}
