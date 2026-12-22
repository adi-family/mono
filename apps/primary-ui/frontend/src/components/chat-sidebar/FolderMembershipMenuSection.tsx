import { useState } from "react";
import { Check, ChevronRight, Folder, FolderPlus } from "lucide-react";

import type { ChatFolder } from "../../lib/app-chat";
import {
  matchesChatFolder,
  setItemInChatFolder,
  type ChatFolderMatchCandidate,
} from "../../lib/chat-folders";
import { ChatFolderIcon } from "./ChatFolderIcon";

export function FolderMembershipMenuSection({
  folders,
  candidate,
  onSaveFolder,
  onCreateFolderWithItem,
  onClose,
}: {
  folders: readonly ChatFolder[];
  candidate: ChatFolderMatchCandidate;
  onSaveFolder: (folder: ChatFolder) => void;
  onCreateFolderWithItem?: () => void;
  onClose: () => void;
}) {
  const [expanded, setExpanded] = useState(false);

  const memberCount = folders.filter((f) => matchesChatFolder(f, candidate)).length;
  const itemClass =
    "hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none";

  return (
    <>
      <div className="bg-border my-1 h-px" role="separator" />
      <button
        role="menuitem"
        type="button"
        aria-expanded={expanded}
        className={itemClass}
        onClick={() => setExpanded((current) => !current)}
      >
        <Folder aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="flex-1">Folders</span>
        {memberCount > 0 && (
          <span className="text-muted-foreground text-[10px]">{memberCount}</span>
        )}
        <ChevronRight
          aria-hidden="true"
          className={`text-muted-foreground size-3.5 shrink-0 transition-transform ${
            expanded ? "rotate-90" : ""
          }`}
        />
      </button>
      {expanded && (
        <div className="space-y-0.5 pl-2">
          {folders.map((folder) => {
            const included = matchesChatFolder(folder, candidate);
            return (
              <button
                key={folder.id}
                role="menuitemcheckbox"
                aria-checked={included}
                type="button"
                className={itemClass}
                onClick={() => {
                  onSaveFolder(setItemInChatFolder(folder, candidate, !included));
                }}
              >
                <Check
                  aria-hidden="true"
                  className={`size-3.5 shrink-0 ${included ? "" : "invisible"}`}
                />
                <ChatFolderIcon icon={folder.icon} className="size-3 shrink-0 opacity-75" />
                <span className="truncate">{folder.name}</span>
              </button>
            );
          })}
          {onCreateFolderWithItem && (
            <button
              role="menuitem"
              type="button"
              className="text-muted-foreground hover:bg-accent hover:text-foreground focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none"
              onClick={() => {
                onClose();
                onCreateFolderWithItem();
              }}
            >
              <FolderPlus aria-hidden="true" className="size-3.5 shrink-0" />
              New folder…
            </button>
          )}
        </div>
      )}
    </>
  );
}
