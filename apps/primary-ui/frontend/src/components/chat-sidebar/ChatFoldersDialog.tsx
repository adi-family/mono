import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bot,
  Check,
  FolderPlus,
  MessageSquare,
  Pencil,
  Pin,
  Plus,
  Search,
  Sparkles,
  Trash2,
  User,
  Users,
  X,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import type { ChatFolder, ChatFolderItemType } from "../../lib/app-chat";
import {
  CHAT_FOLDER_ICON_KEYS,
  CHAT_FOLDER_TYPE_OPTIONS,
  LOCAL_FOLDER_SOURCE,
  makeChatFolderId,
  matchesChatFolder,
  matchesChatFolderRules,
  moveChatFolder,
  recommendedChatFolders,
  setItemInChatFolder,
  summarizeChatFolder,
  type ChatFolderMatchCandidate,
} from "../../lib/chat-folders";
import { ChatFolderIcon } from "./ChatFolderIcon";
import { useFocusTrap } from "../../lib/focus";

export interface ChatFolderPickableItem extends ChatFolderMatchCandidate {
  label: string;
  subtitle?: string;
}

export function ChatFoldersDialog({
  folders,
  items,
  remoteNodes,
  projects,
  initialEditFolderId,
  initialCreateWithItem,
  onSaveFolder,
  onDeleteFolder,
  onReorderFolders,
  onSelectFolder,
  onClose,
}: {
  folders: readonly ChatFolder[];
  items: readonly ChatFolderPickableItem[];
  remoteNodes: readonly string[];
  projects: readonly string[];
  initialEditFolderId?: string | null;
  initialCreateWithItem?: ChatFolderPickableItem | null;
  onSaveFolder: (folder: ChatFolder) => void;
  onDeleteFolder: (folderId: string) => void;
  onReorderFolders: (next: ChatFolder[]) => void;
  onSelectFolder: (folderId: string) => void;
  onClose: () => void;
}) {
  const initialDraft = useMemo<ChatFolder | null>(() => {
    if (initialEditFolderId) {
      const existing = folders.find((f) => f.id === initialEditFolderId);
      if (existing) return { ...existing };
    }
    if (initialCreateWithItem) {
      return {
        id: "",
        name: "",
        icon: "folder",
        include_types: [],
        include_sources: [],
        include_projects: [],
        include_items: [initialCreateWithItem.folderKey],
        exclude_items: [],
        order: [],
      };
    }
    return null;
  }, [initialEditFolderId, initialCreateWithItem, folders]);

  const [draft, setDraft] = useState<ChatFolder | null>(initialDraft);
  const [isNewDraft, setIsNewDraft] = useState<boolean>(Boolean(initialCreateWithItem));
  const [itemSearch, setItemSearch] = useState("");
  const dialogPanelRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useFocusTrap(dialogPanelRef, true, {
    initialFocusRef: draft ? nameInputRef : undefined,
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (draft && !initialEditFolderId && !initialCreateWithItem) {
          setDraft(null);
          setItemSearch("");
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [draft, initialEditFolderId, initialCreateWithItem, onClose]);

  const hasDraft = draft !== null;
  useEffect(() => {
    if (hasDraft) {
      window.setTimeout(() => nameInputRef.current?.focus(), 0);
    }
  }, [hasDraft]);

  const recommendations = useMemo(
    () => recommendedChatFolders(folders, { remoteNodes, projects }),
    [folders, remoteNodes, projects],
  );

  const availableSources = useMemo(() => {
    const set = new Set<string>([LOCAL_FOLDER_SOURCE, ...remoteNodes]);
    for (const s of draft?.include_sources ?? []) set.add(s);
    return [...set];
  }, [remoteNodes, draft?.include_sources]);

  const availableProjects = useMemo(() => {
    const set = new Set<string>(projects);
    for (const p of draft?.include_projects ?? []) set.add(p);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [projects, draft?.include_projects]);

  const filteredItems = useMemo(() => {
    const q = itemSearch.trim().toLocaleLowerCase();
    // Keep non-thread pickable items cleaner (agents, rooms, users, pinned) first.
    const pickable = items.filter((item) => item.type !== "threads");
    if (!q) return pickable;
    return pickable.filter((item) =>
      `${item.label} ${item.subtitle ?? ""} ${item.project ?? ""} ${item.source ?? ""}`
        .toLocaleLowerCase()
        .includes(q),
    );
  }, [items, itemSearch]);

  const draftMatchCount = useMemo(() => {
    if (!draft) return 0;
    return items.filter((item) => matchesChatFolder(draft, item)).length;
  }, [draft, items]);

  function startNewFolder() {
    setIsNewDraft(true);
    setItemSearch("");
    setDraft({
      id: "",
      name: "",
      icon: "folder",
      include_types: [],
      include_sources: [],
      include_projects: [],
      include_items: [],
      exclude_items: [],
      order: [],
    });
  }

  function startEditFolder(folder: ChatFolder) {
    setIsNewDraft(false);
    setItemSearch("");
    setDraft({ ...folder });
  }

  function toggleType(type: ChatFolderItemType) {
    setDraft((current) => {
      if (!current) return current;
      const exists = current.include_types.includes(type);
      return {
        ...current,
        include_types: exists
          ? current.include_types.filter((t) => t !== type)
          : [...current.include_types, type],
      };
    });
  }

  function toggleSource(source: string) {
    setDraft((current) => {
      if (!current) return current;
      const exists = current.include_sources.includes(source);
      return {
        ...current,
        include_sources: exists
          ? current.include_sources.filter((s) => s !== source)
          : [...current.include_sources, source],
      };
    });
  }

  function toggleProject(project: string) {
    setDraft((current) => {
      if (!current) return current;
      const exists = current.include_projects.includes(project);
      return {
        ...current,
        include_projects: exists
          ? current.include_projects.filter((p) => p !== project)
          : [...current.include_projects, project],
      };
    });
  }

  function commitDraft() {
    if (!draft) return;
    const trimmedName = draft.name.trim().slice(0, 32);
    if (!trimmedName) return;
    const id =
      !isNewDraft && draft.id
        ? draft.id
        : makeChatFolderId(
            trimmedName,
            folders.map((f) => f.id),
          );
    const saved: ChatFolder = {
      ...draft,
      id,
      name: trimmedName,
    };
    onSaveFolder(saved);
    onSelectFolder(saved.id);
    if (initialEditFolderId || initialCreateWithItem) {
      onClose();
    } else {
      setDraft(null);
      setItemSearch("");
    }
  }

  function addRecommended(preset: Omit<ChatFolder, "id">) {
    const id = makeChatFolderId(
      preset.name,
      folders.map((f) => f.id),
    );
    const created: ChatFolder = { ...preset, id };
    onSaveFolder(created);
    onSelectFolder(created.id);
  }

  return createPortal(
    <div
      data-slot="chat-folders-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={draft ? (isNewDraft ? "Create chat folder" : "Edit chat folder") : "Chat folders"}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogPanelRef}
        className="bg-popover text-popover-foreground border-border flex max-h-[85svh] w-full max-w-md flex-col overflow-hidden rounded-xl border shadow-xl"
      >
        {/* Header */}
        <div className="border-border/70 flex shrink-0 items-center gap-2 border-b px-4 py-3">
          {draft && !initialEditFolderId && !initialCreateWithItem && (
            <button
              type="button"
              aria-label="Back to folders"
              onClick={() => {
                setDraft(null);
                setItemSearch("");
              }}
              className="text-muted-foreground hover:bg-accent hover:text-foreground -ml-1 rounded-md p-1 transition-colors"
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
            </button>
          )}
          <h2 className="mr-auto text-sm font-semibold">
            {draft
              ? isNewDraft
                ? "New folder"
                : `Edit “${draft.name || "Folder"}”`
              : "Chat folders"}
          </h2>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="text-muted-foreground hover:bg-accent hover:text-foreground rounded-md p-1 transition-colors"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>

        {/* Body */}
        {draft ? (
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3">
            <div className="space-y-1.5">
              <label htmlFor="chat-folder-name" className="block text-xs font-medium">
                Folder name
              </label>
              <input
                ref={nameInputRef}
                id="chat-folder-name"
                type="text"
                maxLength={32}
                placeholder="e.g. Work, Ops, Agents"
                value={draft.name}
                onChange={(event) =>
                  setDraft((cur) => (cur ? { ...cur, name: event.target.value } : cur))
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter" && draft.name.trim()) {
                    event.preventDefault();
                    commitDraft();
                  }
                }}
                className="border-input bg-background focus-visible:ring-ring h-9 w-full rounded-md border px-2.5 text-sm outline-none focus-visible:ring-2"
              />
            </div>

            <div className="space-y-1.5">
              <p className="text-xs font-medium">Icon</p>
              <div className="flex flex-wrap gap-1.5">
                {CHAT_FOLDER_ICON_KEYS.map((iconKey) => {
                  const selected = (draft.icon ?? "folder") === iconKey;
                  return (
                    <button
                      key={iconKey}
                      type="button"
                      aria-label={`Icon ${iconKey}`}
                      aria-pressed={selected}
                      onClick={() => setDraft((cur) => (cur ? { ...cur, icon: iconKey } : cur))}
                      className={cn(
                        "flex size-8 items-center justify-center rounded-md border transition-colors",
                        selected
                          ? "border-brand bg-brand/15 text-foreground"
                          : "border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground",
                      )}
                    >
                      <ChatFolderIcon icon={iconKey} className="size-4" />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <p className="text-xs font-medium">Include chat types</p>
              <div className="flex flex-wrap gap-1.5">
                {CHAT_FOLDER_TYPE_OPTIONS.map((option) => {
                  const active = draft.include_types.includes(option.value);
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={active}
                      title={option.description}
                      onClick={() => toggleType(option.value)}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                        active
                          ? "border-brand bg-brand/15 text-foreground"
                          : "border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground",
                      )}
                    >
                      {active && <Check aria-hidden="true" className="size-3" />}
                      {option.label}
                    </button>
                  );
                })}
              </div>
              <p className="text-muted-foreground text-[11px]">
                Leave all types unselected to build a manually curated folder.
              </p>
            </div>

            {availableSources.length > 1 && (
              <div className="space-y-1.5">
                <p className="text-xs font-medium">Filter by machine</p>
                <div className="flex flex-wrap gap-1.5">
                  {availableSources.map((src) => {
                    const active = draft.include_sources.includes(src);
                    return (
                      <button
                        key={src}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleSource(src)}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors",
                          active
                            ? "border-brand bg-brand/15 text-foreground font-medium"
                            : "border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground",
                        )}
                      >
                        {active && <Check aria-hidden="true" className="size-3" />}
                        {src === LOCAL_FOLDER_SOURCE ? "This machine" : src}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {availableProjects.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-medium">Filter by project</p>
                <div className="flex flex-wrap gap-1.5">
                  {availableProjects.map((project) => {
                    const active = draft.include_projects.includes(project);
                    return (
                      <button
                        key={project}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleProject(project)}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors",
                          active
                            ? "border-brand bg-brand/15 text-foreground font-medium"
                            : "border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground",
                        )}
                      >
                        {active && <Check aria-hidden="true" className="size-3" />}
                        {project}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <p className="text-xs font-medium">Included chats</p>
                <span className="text-muted-foreground text-[11px]">
                  {draftMatchCount} {draftMatchCount === 1 ? "match" : "matches"}
                </span>
              </div>
              <div className="relative">
                <Search
                  aria-hidden="true"
                  className="text-muted-foreground pointer-events-none absolute top-2 left-2.5 size-3.5"
                />
                <input
                  type="search"
                  placeholder="Filter chats to add or exclude…"
                  value={itemSearch}
                  onChange={(event) => setItemSearch(event.target.value)}
                  className="border-input bg-background focus-visible:ring-ring h-8 w-full rounded-md border py-1 pr-2 pl-8 text-xs outline-none focus-visible:ring-2"
                />
              </div>
              <div className="border-border/70 max-h-48 divide-y divide-border/50 overflow-y-auto rounded-md border">
                {filteredItems.length === 0 ? (
                  <p className="text-muted-foreground px-3 py-4 text-center text-xs">
                    No matching chats.
                  </p>
                ) : (
                  filteredItems.map((item) => {
                    const included = matchesChatFolder(draft, item);
                    const byRule = matchesChatFolderRules(draft, item);
                    const explicitlyExcluded = draft.exclude_items.includes(item.folderKey);
                    return (
                      <button
                        key={item.folderKey}
                        type="button"
                        onClick={() =>
                          setDraft((cur) => (cur ? setItemInChatFolder(cur, item, !included) : cur))
                        }
                        className="hover:bg-accent/60 flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors"
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "flex size-4 shrink-0 items-center justify-center rounded border",
                            included
                              ? "border-brand bg-brand text-white"
                              : "border-input bg-background",
                          )}
                        >
                          {included && <Check className="size-3" strokeWidth={3} />}
                        </span>
                        <ItemKindIcon type={item.type} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{item.label}</span>
                          {item.subtitle && (
                            <span className="text-muted-foreground block truncate text-[10px]">
                              {item.subtitle}
                            </span>
                          )}
                        </span>
                        {explicitlyExcluded ? (
                          <span className="text-muted-foreground shrink-0 rounded bg-foreground/6 px-1.5 py-0.5 text-[10px]">
                            Excluded
                          </span>
                        ) : byRule && included ? (
                          <span className="text-muted-foreground shrink-0 rounded bg-foreground/6 px-1.5 py-0.5 text-[10px]">
                            By rule
                          </span>
                        ) : null}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3">
            <p className="text-muted-foreground text-xs">
              Organize agents, group chats, people, and pinned threads into Telegram-style tabs.
              Drag any chat onto a folder tab to add it.
            </p>

            {folders.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-muted-foreground text-[11px] font-medium uppercase tracking-wide">
                  Your folders
                </p>
                <div className="border-border/70 divide-border/50 divide-y rounded-lg border">
                  {folders.map((folder, index) => {
                    const count = items.filter((item) => matchesChatFolder(folder, item)).length;
                    return (
                      <div key={folder.id} className="flex items-center gap-2 px-2.5 py-2 text-xs">
                        <span className="bg-foreground/8 text-foreground flex size-7 shrink-0 items-center justify-center rounded-md">
                          <ChatFolderIcon icon={folder.icon} className="size-3.5" />
                        </span>
                        <button
                          type="button"
                          onClick={() => startEditFolder(folder)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <span className="flex items-center gap-1.5 font-medium">
                            <span className="truncate">{folder.name}</span>
                            <span className="text-muted-foreground text-[10px] font-normal">
                              ({count})
                            </span>
                          </span>
                          <span className="text-muted-foreground block truncate text-[11px]">
                            {summarizeChatFolder(folder)}
                          </span>
                        </button>
                        <div className="flex shrink-0 items-center gap-0.5">
                          {folders.length > 1 && (
                            <>
                              <button
                                type="button"
                                aria-label={`Move ${folder.name} up`}
                                disabled={index === 0}
                                onClick={() =>
                                  onReorderFolders(moveChatFolder(folders, folder.id, -1))
                                }
                                className="text-muted-foreground hover:bg-accent hover:text-foreground rounded p-1 disabled:opacity-30"
                              >
                                <ArrowUp aria-hidden="true" className="size-3.5" />
                              </button>
                              <button
                                type="button"
                                aria-label={`Move ${folder.name} down`}
                                disabled={index >= folders.length - 1}
                                onClick={() =>
                                  onReorderFolders(moveChatFolder(folders, folder.id, 1))
                                }
                                className="text-muted-foreground hover:bg-accent hover:text-foreground rounded p-1 disabled:opacity-30"
                              >
                                <ArrowDown aria-hidden="true" className="size-3.5" />
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            aria-label={`Edit ${folder.name}`}
                            onClick={() => startEditFolder(folder)}
                            className="text-muted-foreground hover:bg-accent hover:text-foreground rounded p-1"
                          >
                            <Pencil aria-hidden="true" className="size-3.5" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Delete ${folder.name}`}
                            onClick={() => onDeleteFolder(folder.id)}
                            className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive rounded p-1"
                          >
                            <Trash2 aria-hidden="true" className="size-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {recommendations.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-muted-foreground flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide">
                  <Sparkles aria-hidden="true" className="size-3" />
                  Recommended folders
                </p>
                <div className="border-border/70 divide-border/50 divide-y rounded-lg border">
                  {recommendations.map((rec) => (
                    <div key={rec.key} className="flex items-center gap-2 px-2.5 py-2 text-xs">
                      <span className="bg-foreground/6 text-muted-foreground flex size-7 shrink-0 items-center justify-center rounded-md">
                        <ChatFolderIcon icon={rec.folder.icon} className="size-3.5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium">{rec.folder.name}</p>
                        <p className="text-muted-foreground truncate text-[11px]">
                          {rec.description}
                        </p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="h-7 shrink-0 gap-1 px-2 text-xs"
                        onClick={() => addRecommended(rec.folder)}
                      >
                        <Plus aria-hidden="true" className="size-3" />
                        Add
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Footer */}
        <div className="border-border/70 flex shrink-0 items-center justify-between gap-2 border-t px-4 py-2.5">
          {draft ? (
            <>
              {!isNewDraft && draft.id ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="text-destructive hover:text-destructive h-8 px-2 text-xs"
                  onClick={() => {
                    onDeleteFolder(draft.id);
                    if (initialEditFolderId) onClose();
                    else setDraft(null);
                  }}
                >
                  <Trash2 aria-hidden="true" className="mr-1 size-3.5" />
                  Delete
                </Button>
              ) : (
                <span className="text-muted-foreground text-xs">
                  {draftMatchCount} {draftMatchCount === 1 ? "chat" : "chats"}
                </span>
              )}
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    if (initialEditFolderId || initialCreateWithItem) onClose();
                    else setDraft(null);
                  }}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!draft.name.trim()}
                  disabledReason="Enter a folder name first."
                  onClick={commitDraft}
                >
                  {isNewDraft ? "Create folder" : "Save"}
                </Button>
              </div>
            </>
          ) : (
            <>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="gap-1.5"
                onClick={startNewFolder}
              >
                <FolderPlus aria-hidden="true" className="size-3.5" />
                Create new folder
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={onClose}>
                Done
              </Button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function ItemKindIcon({ type }: { type: ChatFolderItemType }) {
  switch (type) {
    case "agents":
      return <Bot aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />;
    case "rooms":
      return <Users aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />;
    case "users":
      return <User aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />;
    case "pinned":
      return (
        <Pin aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0 rotate-45" />
      );
    default:
      return (
        <MessageSquare aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
      );
  }
}
