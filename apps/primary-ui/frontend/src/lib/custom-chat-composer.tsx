import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type SetStateAction,
} from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

import type { ChatMentionTarget } from "../components/ChatMarkdown";
import { attachmentUrl, uploadImage, type AgentAttachment } from "./app-chat";
import type { DraftImage } from "./app-chat-composer";
import { errorText } from "./app-chat-errors";
import { chatQueryKeys } from "./app-chat-queries";
import {
  editCustomChatMessage,
  isOwnCustomChatMessage,
  sendCustomChatMessage,
  type CustomChatMessage,
  type CustomChatReplyRef,
  type CustomChatRoomView,
} from "./custom-chats";
import { useStableList } from "./local-model-store";
import type { McpAppModelContext } from "./mcp-apps";

const maxFilesPerMessage = 6;
const tooManyFilesMessage = "Attach up to six files per message.";
let nextDraftFileId = 0;
let nextPendingMessageId = 0;

export type PendingCustomChatMessageStatus = "queued" | "sending" | "failed";

export interface PendingCustomChatMessage {
  clientId: string;
  text: string;
  replyTo?: CustomChatReplyRef;
  attachments?: AgentAttachment[];
  at: number;
  status: PendingCustomChatMessageStatus;
  error?: string;
  fromComposer: boolean;
  baselineLastMessageId?: string;
}

/** What has been prepared in one room, and how outgoing sends are progressing there. */
export interface RoomComposer {
  draft: string;
  attachments: DraftImage[];
  attachmentError: string | null;
  replyingTo: CustomChatMessage | null;
  editingMessage: CustomChatMessage | null;
  /** Unsent draft saved while editing a message, restored when editing finishes or cancels. */
  stashedDraft: string | null;
  appContext: McpAppModelContext | null;
  error: string | null;
  /** True only while saving an edit to an existing message (not during background sends). */
  savingEdit: boolean;
  /** Optimistic outgoing messages queued, in flight, or failed in FIFO order. */
  pendingMessages: readonly PendingCustomChatMessage[];
}

const emptyPendingMessages: readonly PendingCustomChatMessage[] = [];

const emptyComposer: RoomComposer = {
  draft: "",
  attachments: [],
  attachmentError: null,
  replyingTo: null,
  editingMessage: null,
  stashedDraft: null,
  appContext: null,
  error: null,
  savingEdit: false,
  pendingMessages: emptyPendingMessages,
};

interface DeferredSend {
  key: string;
  resolve: () => void;
  reject: (error: unknown) => void;
}

function createRoomComposerStore() {
  const rooms = new Map<string, RoomComposer>();
  const listeners = new Map<string, Set<() => void>>();
  const generations = new Map<string, number>();
  const pumping = new Set<string>();
  const deferreds = new Map<string, DeferredSend>();

  const notify = (key: string) => {
    const subs = listeners.get(key);
    if (!subs) return;
    for (const listener of Array.from(subs)) {
      listener();
    }
  };

  const read = (key: string): RoomComposer => rooms.get(key) ?? emptyComposer;

  const update = (key: string, updater: (current: RoomComposer) => RoomComposer) => {
    const current = read(key);
    const next = updater(current);
    if (Object.is(current, next)) return;
    rooms.set(key, next);
    notify(key);
  };

  const change = (key: string, fields: Partial<RoomComposer>) => {
    const current = read(key);
    let changed = false;
    for (const [field, value] of Object.entries(fields) as Array<
      [keyof RoomComposer, RoomComposer[keyof RoomComposer]]
    >) {
      if (!Object.is(current[field], value)) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    rooms.set(key, { ...current, ...fields });
    notify(key);
  };

  const generationOf = (key: string): number => generations.get(key) ?? 0;

  const remove = (key: string) => {
    generations.set(key, generationOf(key) + 1);
    for (const [clientId, deferred] of Array.from(deferreds.entries())) {
      if (deferred.key === key) {
        deferreds.delete(clientId);
        deferred.reject(new Error("Custom chat was deleted."));
      }
    }
    const existed = rooms.delete(key);
    if (existed) notify(key);
  };

  const subscribe = (key: string, listener: () => void) => {
    let subs = listeners.get(key);
    if (!subs) {
      subs = new Set();
      listeners.set(key, subs);
    }
    subs.add(listener);
    return () => {
      const set = listeners.get(key);
      if (!set) return;
      set.delete(listener);
      if (set.size === 0) listeners.delete(key);
    };
  };

  return {
    read,
    update,
    change,
    remove,
    subscribe,
    generationOf,
    pumping,
    deferreds,
  };
}

type RoomComposerStore = ReturnType<typeof createRoomComposerStore>;

const CustomChatComposerContext = createContext<RoomComposerStore | null>(null);

/**
 * Holds the composers and per-room background send queues of all custom chats.
 * Lives above the routes so drafts and in-flight sends survive switching rooms or opening normal
 * chats. Backed by an external per-room store so typing only re-renders subscribers of that room's
 * selected slice — never the provider tree or unrelated message rows.
 */
export function CustomChatComposerProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createRoomComposerStore);
  return (
    <CustomChatComposerContext.Provider value={store}>
      {children}
    </CustomChatComposerContext.Provider>
  );
}

function mergeRoomViewIntoCache(
  queryClient: QueryClient,
  roomId: string,
  source: string | undefined,
  updated: CustomChatRoomView,
) {
  const queryKey = chatQueryKeys.customChat(roomId, source);
  queryClient.setQueryData<CustomChatRoomView>(queryKey, (existing) => {
    if (!existing) return updated;
    if (
      existing.room.messages.length > updated.room.messages.length &&
      existing.room.updated_at >= updated.room.updated_at
    ) {
      const existingIds = new Set(existing.room.messages.map((m) => m.id));
      if (updated.room.messages.every((m) => existingIds.has(m.id))) {
        return existing;
      }
    }
    return updated;
  });
}

function attachmentIdsKey(attachments?: readonly AgentAttachment[]): string {
  if (!attachments || attachments.length === 0) return "";
  return attachments.map((a) => a.id).join(",");
}

/**
 * Filters out any `status === "sending"` optimistic message whose server-persisted counterpart has
 * already arrived in `serverMessages` (e.g. from a live WebSocket push that arrived before the POST
 * response returned). Uses 1-to-1 matching after each item's `baselineLastMessageId` so repeated
 * identical consecutive messages are never dropped.
 */
export function visiblePendingMessages(
  serverMessages: readonly CustomChatMessage[],
  pendingMessages: readonly PendingCustomChatMessage[],
  viewerContext: {
    viewerId?: string | null;
    viewerSiblings?: readonly string[] | null;
    source?: string;
    askingUser?: string | null;
  },
): PendingCustomChatMessage[] {
  if (pendingMessages.length === 0) return emptyPendingMessages as PendingCustomChatMessage[];

  const consumedServerIds = new Set<string>();
  const visible: PendingCustomChatMessage[] = [];

  for (const pending of pendingMessages) {
    if (pending.status !== "sending") {
      visible.push(pending);
      continue;
    }

    let startIndex = 0;
    if (pending.baselineLastMessageId) {
      const baselineIdx = serverMessages.findIndex((m) => m.id === pending.baselineLastMessageId);
      if (baselineIdx >= 0) startIndex = baselineIdx + 1;
    }

    const pendingText = pending.text.trim();
    const pendingReplyId = pending.replyTo?.id ?? "";
    const pendingAttachments = attachmentIdsKey(pending.attachments);

    let matchedId: string | null = null;
    for (let i = startIndex; i < serverMessages.length; i += 1) {
      const candidate = serverMessages[i]!;
      if (consumedServerIds.has(candidate.id)) continue;
      if (!isOwnCustomChatMessage(candidate, viewerContext)) continue;
      if (candidate.text.trim() !== pendingText) continue;
      if ((candidate.reply_to?.id ?? "") !== pendingReplyId) continue;
      if (attachmentIdsKey(candidate.attachments) !== pendingAttachments) continue;
      matchedId = candidate.id;
      break;
    }

    if (matchedId) {
      consumedServerIds.add(matchedId);
    } else {
      visible.push(pending);
    }
  }

  return visible;
}

function replyRefFromMessage(msg: CustomChatMessage | null): CustomChatReplyRef | undefined {
  if (!msg) return undefined;
  return {
    id: msg.id,
    sender_kind: msg.sender_kind,
    sender_id: msg.sender_id,
    sender_label: msg.sender_label,
    ...(msg.sender_source ? { sender_source: msg.sender_source } : {}),
    text: msg.text,
  };
}

function useRoomComposerStore(): RoomComposerStore {
  const store = useContext(CustomChatComposerContext);
  if (!store) throw new Error("useCustomChatComposer must be inside AppChatProvider.");
  return store;
}

/**
 * Subscribe to a narrow slice of a room's composer state. Components only re-render when the
 * selected value changes (`Object.is`), so the room page can watch `editingMessage?.id` and
 * `pendingMessages` without re-rendering on every keystroke.
 */
export function useCustomChatComposerSelector<T>(
  roomId: string,
  source: string | undefined,
  selector: (state: RoomComposer) => T,
): T {
  const store = useRoomComposerStore();
  const key = `${source ?? ""}:${roomId}`;
  const selectorRef = useRef(selector);
  selectorRef.current = selector;

  const subscribe = useCallback(
    (onStoreChange: () => void) => store.subscribe(key, onStoreChange),
    [store, key],
  );
  const getSnapshot = useCallback(() => selectorRef.current(store.read(key)), [store, key]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Stable composer actions for one custom chat room. Does not subscribe to room state, so calling
 * this hook never causes re-renders when the user types.
 */
export function useCustomChatComposerActions(roomId: string, source?: string) {
  const store = useRoomComposerStore();
  const queryClient = useQueryClient();
  const key = `${source ?? ""}:${roomId}`;

  return useMemo(() => {
    const change = (fields: Partial<RoomComposer>) => store.change(key, fields);

    const updatePendingItem = (
      clientId: string,
      updater: (item: PendingCustomChatMessage) => PendingCustomChatMessage,
    ) => {
      store.update(key, (current) => {
        let changed = false;
        const nextPending = current.pendingMessages.map((item) => {
          if (item.clientId !== clientId) return item;
          const updated = updater(item);
          if (updated !== item) changed = true;
          return updated;
        });
        return changed ? { ...current, pendingMessages: nextPending } : current;
      });
    };

    const removePendingItem = (clientId: string) => {
      store.update(key, (current) => {
        if (!current.pendingMessages.some((item) => item.clientId === clientId)) return current;
        const nextPending = current.pendingMessages.filter((item) => item.clientId !== clientId);
        return {
          ...current,
          pendingMessages: nextPending.length > 0 ? nextPending : emptyPendingMessages,
        };
      });
    };

    const resolveDeferred = (clientId: string) => {
      const deferred = store.deferreds.get(clientId);
      if (!deferred) return;
      store.deferreds.delete(clientId);
      deferred.resolve();
    };

    const rejectDeferred = (clientId: string, error: unknown) => {
      const deferred = store.deferreds.get(clientId);
      if (!deferred) return;
      store.deferreds.delete(clientId);
      deferred.reject(error);
    };

    async function pumpQueue() {
      if (store.pumping.has(key)) return;
      store.pumping.add(key);
      const startGen = store.generationOf(key);
      try {
        while (store.generationOf(key) === startGen) {
          const next = store.read(key).pendingMessages.find((item) => item.status === "queued");
          if (!next) break;

          updatePendingItem(next.clientId, (item) => ({
            ...item,
            status: "sending",
            error: undefined,
          }));

          const payload = {
            id: roomId,
            text: next.text,
            ...(next.replyTo ? { reply_to_id: next.replyTo.id } : {}),
            ...(next.attachments && next.attachments.length > 0
              ? { attachments: next.attachments.map((a) => a.id) }
              : {}),
          };

          try {
            const updated = await sendCustomChatMessage(payload, source);
            if (store.generationOf(key) !== startGen) {
              resolveDeferred(next.clientId);
              break;
            }
            mergeRoomViewIntoCache(queryClient, roomId, source, updated);
            void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
            removePendingItem(next.clientId);
            const failures = updated.dispatch_errors ?? [];
            if (failures.length > 0) {
              change({
                error: `Message saved, but some agents failed: ${failures.join("; ")}`,
              });
            }
            resolveDeferred(next.clientId);
          } catch (error) {
            if (store.generationOf(key) !== startGen) {
              rejectDeferred(next.clientId, error);
              break;
            }
            const message = errorText(error);
            if (next.fromComposer) {
              updatePendingItem(next.clientId, (item) => ({
                ...item,
                status: "failed",
                error: message,
              }));
            } else {
              removePendingItem(next.clientId);
              change({ error: message });
              rejectDeferred(next.clientId, error);
            }
          }
        }
      } finally {
        store.pumping.delete(key);
        if (
          store.generationOf(key) === startGen &&
          store.read(key).pendingMessages.some((item) => item.status === "queued")
        ) {
          void pumpQueue();
        }
      }
    }

    const buildPendingItem = ({
      text,
      replyTo,
      attachments,
      fromComposer,
    }: {
      text: string;
      replyTo?: CustomChatReplyRef;
      attachments?: AgentAttachment[];
      fromComposer: boolean;
    }): PendingCustomChatMessage => {
      const cachedView = queryClient.getQueryData<CustomChatRoomView>(
        chatQueryKeys.customChat(roomId, source),
      );
      const serverMessages = cachedView?.room.messages ?? [];
      const lastServerMsg = serverMessages[serverMessages.length - 1];
      const existingPending = store.read(key).pendingMessages;
      const lastPendingMsg = existingPending[existingPending.length - 1];
      const minAt = Math.max(lastServerMsg?.at ?? 0, lastPendingMsg?.at ?? 0);
      return {
        clientId: `pending-${++nextPendingMessageId}`,
        text,
        ...(replyTo ? { replyTo } : {}),
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        at: Math.max(Date.now(), minAt),
        status: "queued",
        fromComposer,
        ...(lastServerMsg?.id ? { baselineLastMessageId: lastServerMsg.id } : {}),
      };
    };

    const settleAttachment = (
      id: string,
      upload:
        | { status: "ready"; attachmentId: string; mediaType: string; url: string }
        | { status: "failed"; error: string },
    ) => {
      const current = store.read(key).attachments;
      if (!current.some((item) => item.id === id)) return;
      change({
        attachments: current.map((item) =>
          item.id === id ? { id: item.id, name: item.name, ...upload } : item,
        ),
      });
    };

    function addFiles(files: File[]) {
      if (!files.length) return;
      const current = store.read(key).attachments;
      const room = Math.max(0, maxFilesPerMessage - current.length);
      const attachmentError = files.length > room ? tooManyFilesMessage : null;
      const toAdd = files.slice(0, room);
      const pending: DraftImage[] = toAdd.map((file) => ({
        id: `custom-draft-file-${++nextDraftFileId}`,
        name: file.name,
        status: "uploading",
      }));
      change({
        attachments: [...current, ...pending],
        attachmentError,
      });
      toAdd.forEach((file, index) => {
        const draftId = pending[index]!.id;
        void uploadImage(file, source).then(
          (uploaded) =>
            settleAttachment(draftId, {
              status: "ready",
              attachmentId: uploaded.id,
              mediaType: uploaded.media_type,
              url: attachmentUrl(uploaded.id, source),
            }),
          (error: unknown) =>
            settleAttachment(draftId, { status: "failed", error: errorText(error) }),
        );
      });
    }

    function removeAttachment(id: string) {
      const current = store.read(key).attachments;
      change({
        attachments: current.filter((item) => item.id !== id),
        attachmentError: null,
      });
    }

    /**
     * Synchronously enqueues a normal composer message onto this room's FIFO background send queue,
     * immediately clearing the composer so the user can keep typing and send consecutive messages
     * without waiting for the network round trip.
     */
    function enqueueFromComposer(message: string): void {
      const { replyingTo, appContext, attachments } = store.read(key);
      const text = message.trim();
      const readyAttachments: AgentAttachment[] = [];
      for (const item of attachments) {
        if (item.status !== "ready") {
          throw new Error("Wait for files to upload, or remove failed attachments.");
        }
        readyAttachments.push({
          id: item.attachmentId,
          name: item.name,
          media_type: item.mediaType,
          size: 0,
        });
      }
      if (!text && readyAttachments.length === 0) return;

      const finalText = appContext
        ? `[Context from MCP App ${appContext.toolName} (${appContext.serverId})]\n${appContext.text}${text ? `\n\n${text}` : ""}`
        : text;
      const pendingItem = buildPendingItem({
        text: finalText,
        replyTo: replyRefFromMessage(replyingTo),
        attachments: readyAttachments,
        fromComposer: true,
      });

      store.update(key, (current) => ({
        ...current,
        error: null,
        draft: "",
        attachments: [],
        attachmentError: null,
        replyingTo: null,
        appContext: null,
        pendingMessages: [...current.pendingMessages, pendingItem],
      }));
      void pumpQueue();
    }

    async function saveEdit(message: string): Promise<void> {
      const { savingEdit, editingMessage, stashedDraft } = store.read(key);
      if (!editingMessage) return;
      if (savingEdit) throw new Error("An edit is already being saved.");
      const text = message.trim();
      const hasAttachments = Boolean(editingMessage.attachments?.length);
      if (!text && !hasAttachments) return;
      if (text === editingMessage.text.trim()) {
        change({
          draft: stashedDraft ?? "",
          editingMessage: null,
          stashedDraft: null,
          error: null,
        });
        return;
      }
      const startGen = store.generationOf(key);
      const takenEdit = { editingMessage, stashedDraft };
      change({
        error: null,
        savingEdit: true,
        draft: takenEdit.stashedDraft ?? "",
        editingMessage: null,
        stashedDraft: null,
      });
      try {
        const updated = await editCustomChatMessage(
          {
            id: roomId,
            message_id: takenEdit.editingMessage.id,
            text,
          },
          source,
        );
        if (store.generationOf(key) !== startGen) return;
        queryClient.setQueryData(chatQueryKeys.customChat(roomId, source), updated);
        void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
        change({ savingEdit: false });
      } catch (error) {
        if (store.generationOf(key) === startGen) {
          const since = store.read(key);
          change({
            savingEdit: false,
            error: errorText(error),
            draft: since.editingMessage ? since.draft : text,
            editingMessage: since.editingMessage ?? takenEdit.editingMessage,
            stashedDraft: since.editingMessage ? since.stashedDraft : takenEdit.stashedDraft,
          });
        }
        throw error;
      }
    }

    /**
     * Sends a message to the room:
     * - Composer edits await `editCustomChatMessage` and restore edit state on failure.
     * - Normal composer sends enqueue immediately onto the per-room FIFO queue and resolve right
     *   away so the composer stays unlocked for consecutive messages.
     * - Programmatic sends (`fromComposer: false`, e.g. MCP apps / voice commit) enqueue onto the
     *   same FIFO queue without touching the composer draft, and await actual delivery so callers
     *   receive accurate success or failure receipts.
     */
    async function send(message: string, { fromComposer }: { fromComposer: boolean }) {
      if (fromComposer) {
        if (store.read(key).editingMessage) {
          return saveEdit(message);
        }
        enqueueFromComposer(message);
        return;
      }

      const text = message.trim();
      if (!text) throw new Error("Message text is empty.");

      const pendingItem = buildPendingItem({
        text,
        fromComposer: false,
      });
      const delivered = new Promise<void>((resolve, reject) => {
        store.deferreds.set(pendingItem.clientId, { key, resolve, reject });
      });

      store.update(key, (current) => ({
        ...current,
        error: null,
        pendingMessages: [...current.pendingMessages, pendingItem],
      }));
      void pumpQueue();
      return delivered;
    }

    /**
     * Sends a standalone sticker or immediate GIF by enqueuing it onto the per-room FIFO queue,
     * carrying `replyingTo` if set while keeping any unsent text draft intact.
     */
    async function sendSticker(token: string) {
      const text = token.trim();
      if (!text) return;
      const { replyingTo } = store.read(key);
      const pendingItem = buildPendingItem({
        text,
        replyTo: replyRefFromMessage(replyingTo),
        fromComposer: true,
      });
      store.update(key, (current) => ({
        ...current,
        error: null,
        ...(replyingTo ? { replyingTo: null } : {}),
        pendingMessages: [...current.pendingMessages, pendingItem],
      }));
      void pumpQueue();
    }

    function retryPendingMessage(clientId: string) {
      const current = store.read(key);
      const target = current.pendingMessages.find(
        (item) => item.clientId === clientId && item.status === "failed",
      );
      if (!target) return;
      const cachedView = queryClient.getQueryData<CustomChatRoomView>(
        chatQueryKeys.customChat(roomId, source),
      );
      const lastServerId = cachedView?.room.messages[cachedView.room.messages.length - 1]?.id;
      updatePendingItem(clientId, (item) => ({
        ...item,
        status: "queued",
        error: undefined,
        ...(lastServerId ? { baselineLastMessageId: lastServerId } : {}),
      }));
      void pumpQueue();
    }

    function dismissPendingMessage(clientId: string) {
      const target = store.read(key).pendingMessages.find((item) => item.clientId === clientId);
      if (!target || target.status === "sending") return;
      removePendingItem(clientId);
    }

    return {
      setDraft: (next: SetStateAction<string>) =>
        change({ draft: typeof next === "function" ? next(store.read(key).draft) : next }),
      setReplyingTo: (replyingTo: CustomChatMessage | null) => {
        const cur = store.read(key);
        if (replyingTo && cur.editingMessage) {
          change({
            replyingTo,
            draft: cur.stashedDraft ?? "",
            editingMessage: null,
            stashedDraft: null,
            error: null,
          });
        } else {
          change({ replyingTo });
        }
      },
      startEditing: (editingMessage: CustomChatMessage) => {
        const cur = store.read(key);
        change({
          editingMessage,
          stashedDraft: cur.editingMessage ? cur.stashedDraft : cur.draft,
          draft: editingMessage.text,
          replyingTo: null,
          error: null,
        });
      },
      cancelEditing: () => {
        const cur = store.read(key);
        if (!cur.editingMessage) return;
        change({
          draft: cur.stashedDraft ?? "",
          editingMessage: null,
          stashedDraft: null,
          error: null,
        });
      },
      setAppContext: (appContext: McpAppModelContext | null) => change({ appContext }),
      setError: (error: string | null) => change({ error }),
      addFiles,
      removeAttachment,
      enqueueFromComposer,
      send,
      sendSticker,
      retryPendingMessage,
      dismissPendingMessage,
      /** Drops everything prepared in the room, for when it has been deleted. */
      discard: () => store.remove(key),
    };
  }, [store, queryClient, key, roomId, source]);
}

/**
 * Full composer state and actions for one custom chat room. Re-renders only when this room's
 * composer state changes.
 */
export function useCustomChatComposer(roomId: string, source?: string) {
  const state = useCustomChatComposerSelector(roomId, source, (room) => room);
  const actions = useCustomChatComposerActions(roomId, source);
  const sending =
    state.savingEdit ||
    state.pendingMessages.some((item) => item.status === "queued" || item.status === "sending");

  return { ...state, sending, ...actions };
}

/**
 * What the messages of a room need to show mentions, and to take one over into the draft when it is
 * clicked. ChatMarkdown parses its text again when it is given another object or function, even an
 * equal one, and the page is drawn at each keystroke and each poll. So the list stays the same
 * object for as long as it says the same, and the function for as long as the room is open.
 */
export function useMessageMentions({
  targets,
  setDraft,
  onInsert,
}: {
  /** Who can be mentioned. */
  targets: ChatMentionTarget[];
  setDraft: ReturnType<typeof useCustomChatComposerActions>["setDraft"];
  /** Called after a click, with the new draft. */
  onInsert: (draft: string) => void;
}) {
  const mentions = useStableList(targets, (target) => `${target.kind}:${target.handle}`);
  const onInsertRef = useRef(onInsert);
  onInsertRef.current = onInsert;

  const insertMentionHandle = useCallback(
    (handle: string) => {
      let next = "";
      setDraft((current) => {
        const trimmed = current.trimEnd();
        next = trimmed ? `${trimmed} @${handle} ` : `@${handle} `;
        return next;
      });
      onInsertRef.current(next);
    },
    [setDraft],
  );

  return { mentions, insertMentionHandle };
}
