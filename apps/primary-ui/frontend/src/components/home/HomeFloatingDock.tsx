import { LayoutGrid, MessageSquare, Plus } from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@design-system/ui";

export function HomeFloatingDock({ onNewChat }: { onNewChat: () => void }) {
  return (
    <div
      data-slot="home-floating-dock"
      onContextMenu={(event) => event.stopPropagation()}
      className="pointer-events-none sticky bottom-4 z-30 mx-auto mt-auto flex w-fit justify-center pt-6"
    >
      <div className="bg-popover/95 border-border pointer-events-auto flex flex-wrap items-center justify-center gap-1.5 rounded-full border p-1.5 shadow-[0_14px_38px_-12px_rgba(0,0,0,0.45)] backdrop-blur-md">
        <Button
          data-slot="home-new-chat"
          aria-label="New chat"
          variant="brand"
          size="sm"
          className="h-9 gap-1.5 rounded-full px-4"
          onClick={onNewChat}
        >
          <Plus strokeWidth={1.75} className="size-4" aria-hidden="true" />
          New chat
        </Button>
        <Link
          to="/chats"
          data-slot="home-list-chats"
          aria-label="List chats"
          className="text-foreground hover:bg-accent focus-visible:ring-ring inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-sm font-medium transition-colors outline-none focus-visible:ring-2"
        >
          <MessageSquare
            strokeWidth={1.5}
            className="text-muted-foreground size-4"
            aria-hidden="true"
          />
          List chats
        </Link>
        <Link
          to="/apps"
          data-slot="home-apps-progress"
          aria-label="App Center"
          className="text-foreground hover:bg-accent focus-visible:ring-ring inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-sm font-medium transition-colors outline-none focus-visible:ring-2"
        >
          <LayoutGrid
            strokeWidth={1.5}
            className="text-muted-foreground size-4"
            aria-hidden="true"
          />
          App Center
        </Link>
      </div>
    </div>
  );
}
