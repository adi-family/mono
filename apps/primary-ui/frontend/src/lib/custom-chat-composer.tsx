import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SetStateAction,
} from "react";
import { useQueryClient } from "@tanstack/react-query";

import type { ChatMentionTarget } from "../components/ChatMarkdown";
import { attachmentUrl, uploadImage } from "./app-chat";
import type { DraftImage } from "./app-chat-composer";
import { errorText } from "./app-chat-errors";
import { chatQueryKeys } from "./app-chat-queries";
import {
  editCustomChatMessage,
  sendCustomChatMessage,
  type CustomChatMessage,
} from "./custom-chats";
import { useStableList } from "./local-model-store";
import type { McpAppModelContext } from "./mcp-apps";

const maxFilesPerMessage = 6;
const tooManyFilesMessage = "Attach up to six files per message.";
let nextDraftFileId = 0;

/** What has been prepared in one room, and how the last thing done there went. */
interface RoomComposer {
  draft: string;
  attachments: DraftImage[];
  attachmentError: string | null;
  replyingTo: CustomChatMessage | null;
  editingMessage: CustomChatMessage | null;
  /** Unsent draft saved while editing a message, restored when editing finishes or cancels. */
  stashedDraft: string | null;
  appContext: McpAppModelContext | null;
  error: string | null;
  sending: boolean;
}

const emptyComposer: RoomComposer = {
  draft: "",
  attachments: [],
  attachmentError: null,
  replyingTo: null,
  editingMessage: null,
  stashedDraft: null,
  appContext: null,
  error: null,
  sending: false,
};

function useRoomComposers() {
  const [rooms, setRooms] = useState<Record<string, RoomComposer>>({});
  // Requests settle outside React's update cycle and need the newest state synchronously.
  const latest = useRef(rooms);
  const store = useMemo(() => {
    const read = (key: string) => latest.current[key] ?? emptyComposer;
    const replace = (next: Record<string, RoomComposer>) => {
      latest.current = next;
      setRooms(next);
    };
    return {
      read,
      change: (key: string, fields: Partial<RoomComposer>) =>
        replace({ ...latest.current, [key]: { ...read(key), ...fields } }),
      remove: (key: string) => {
        const { [key]: _removed, ...remaining } = latest.current;
        replace(remaining);
      },
    };
  }, []);
  return { rooms, store };
}

const CustomChatComposerContext = createContext<ReturnType<typeof useRoomComposers> | null>(null);

/**
 * Holds the composers of all custom chats. It has to be above the routes: the page goes away when a
 * normal chat is opened, and what was written on it must outlast that.
 */
export function CustomChatComposerProvider({ children }: { children: ReactNode }) {
  return (
    <CustomChatComposerContext.Provider value={useRoomComposers()}>
      {children}
    </CustomChatComposerContext.Provider>
  );
}

/**
 * The composer of one custom chat. Its functions belong to that room for good: whatever settles
 * after a switch to another room still writes to the one it was started in.
 */
export function useCustomChatComposer(roomId: string, source?: string) {
  const composers = useContext(CustomChatComposerContext);
  if (!composers) throw new Error("useCustomChatComposer must be inside AppChatProvider.");
  const { rooms, store } = composers;
  const queryClient = useQueryClient();
  const key = `${source ?? ""}:${roomId}`;

  const actions = useMemo(() => {
    const change = (fields: Partial<RoomComposer>) => store.change(key, fields);
    /** Ends a send, unless the room was deleted meanwhile. */
    const settle = (fields: Partial<RoomComposer>) => {
      if (store.read(key).sending) change({ ...fields, sending: false });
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
     * Sends a message to the room. One from the composer takes staged files, the reply target, and
     * the context of an MCP app along, and brings all of it back if it is not delivered: the text
     * above whatever has been written since, the attachments before any newly added ones, and the
     * other two unless there are new ones. The failure is passed on as well, because the composer
     * and MCP apps answer to it themselves.
     */
    async function send(message: string, { fromComposer }: { fromComposer: boolean }) {
      const { sending, replyingTo, editingMessage, stashedDraft, appContext, attachments } =
        store.read(key);
      if (sending) throw new Error("A message is already being sent.");
      const text = message.trim();

      if (fromComposer && editingMessage) {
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
        const takenEdit = { editingMessage, stashedDraft };
        change({
          error: null,
          sending: true,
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
          queryClient.setQueryData(chatQueryKeys.customChat(roomId, source), updated);
          void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
          settle({});
        } catch (error) {
          const since = store.read(key);
          settle({
            error: errorText(error),
            draft: since.editingMessage ? since.draft : text,
            editingMessage: since.editingMessage ?? takenEdit.editingMessage,
            stashedDraft: since.editingMessage ? since.stashedDraft : takenEdit.stashedDraft,
          });
          throw error;
        }
        return;
      }

      const takenAttachments = fromComposer ? attachments : [];
      const readyAttachmentIds = takenAttachments.flatMap((item) =>
        item.status === "ready" ? [item.attachmentId] : [],
      );
      if (fromComposer && readyAttachmentIds.length !== takenAttachments.length) {
        throw new Error("Wait for files to upload, or remove failed attachments.");
      }
      if (!text && readyAttachmentIds.length === 0) {
        if (!fromComposer) throw new Error("Message text is empty.");
        return;
      }

      const taken = fromComposer ? { replyingTo, appContext, attachments: takenAttachments } : null;
      change({
        error: null,
        sending: true,
        ...(taken
          ? {
              draft: "",
              attachments: [],
              attachmentError: null,
              replyingTo: null,
              appContext: null,
            }
          : {}),
      });
      try {
        const updated = await sendCustomChatMessage(
          {
            id: roomId,
            text: taken?.appContext
              ? `[Context from MCP App ${taken.appContext.toolName} (${taken.appContext.serverId})]\n${taken.appContext.text}${text ? `\n\n${text}` : ""}`
              : text,
            ...(taken?.replyingTo ? { reply_to_id: taken.replyingTo.id } : {}),
            ...(readyAttachmentIds.length > 0 ? { attachments: readyAttachmentIds } : {}),
          },
          source,
        );
        queryClient.setQueryData(chatQueryKeys.customChat(roomId, source), updated);
        void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
        const failures = updated.dispatch_errors ?? [];
        settle(
          failures.length
            ? { error: `Message saved, but some agents failed: ${failures.join("; ")}` }
            : {},
        );
      } catch (error) {
        const since = store.read(key);
        const restoredAttachments = taken
          ? [...taken.attachments, ...since.attachments]
          : since.attachments;
        settle({
          error: errorText(error),
          ...(taken
            ? {
                draft: [text, since.draft].filter((part) => part.trim()).join("\n\n"),
                attachments: restoredAttachments.slice(0, maxFilesPerMessage),
                attachmentError:
                  restoredAttachments.length > maxFilesPerMessage
                    ? tooManyFilesMessage
                    : since.attachmentError,
                replyingTo: since.replyingTo ?? taken.replyingTo,
                appContext: since.appContext ?? taken.appContext,
              }
            : {}),
        });
        throw error;
      }
    }

    /**
     * Sends a standalone sticker immediately, carrying `replyingTo` if set while preserving any
     * unsent text draft in the composer.
     */
    async function sendSticker(token: string) {
      const { sending, replyingTo } = store.read(key);
      if (sending) throw new Error("A message is already being sent.");
      const text = token.trim();
      if (!text) return;
      const takenReply = replyingTo;
      change({
        error: null,
        sending: true,
        ...(takenReply ? { replyingTo: null } : {}),
      });
      try {
        const updated = await sendCustomChatMessage(
          {
            id: roomId,
            text,
            ...(takenReply ? { reply_to_id: takenReply.id } : {}),
          },
          source,
        );
        queryClient.setQueryData(chatQueryKeys.customChat(roomId, source), updated);
        void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
        const failures = updated.dispatch_errors ?? [];
        settle(
          failures.length
            ? { error: `Message saved, but some agents failed: ${failures.join("; ")}` }
            : {},
        );
      } catch (error) {
        const since = store.read(key);
        settle({
          error: errorText(error),
          ...(takenReply ? { replyingTo: since.replyingTo ?? takenReply } : {}),
        });
        throw error;
      }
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
      send,
      sendSticker,
      /** Drops everything prepared in the room, for when it has been deleted. */
      discard: () => store.remove(key),
    };
  }, [store, queryClient, key, roomId, source]);

  return { ...(rooms[key] ?? emptyComposer), ...actions };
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
  setDraft: ReturnType<typeof useCustomChatComposer>["setDraft"];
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
