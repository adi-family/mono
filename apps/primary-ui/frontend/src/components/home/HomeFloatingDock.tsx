import { LayoutGrid, MessageSquare, Plus, Sparkles } from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@design-system/ui";

export function HomeFloatingDock({
  onNewChat,
  onCreateAppChat,
}: {
  onNewChat: () => void;
  onCreateAppChat: () => void;
}) {
  return (
    <div
      data-slot="home-floating-dock"
      onContextMenu={(event) => event.stopPropagation()}
      className="pointer-events-none sticky bottom-4 z-30 mx-auto mt-auto flex w-fit justify-center pt-6"
    >
      <div className="bg-background/90 border-border/80 pointer-events-auto flex flex-wrap items-center justify-center gap-1.5 rounded-full border p-1.5 shadow-lg backdrop-blur-md">
        <Button
          data-slot="home-new-chat"
          aria-label="New chat"
          size="sm"
          className="h-9 gap-1.5 rounded-full px-4"
          onClick={onNewChat}
        >
          <Plus className="size-4" aria-hidden="true" />
          New chat
        </Button>
        <Link
          to="/chats"
          data-slot="home-list-chats"
          aria-label="List chats"
          className="text-foreground hover:bg-muted focus-visible:ring-ring inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-sm font-medium transition-colors outline-none focus-visible:ring-2"
        >
          <MessageSquare className="size-4" aria-hidden="true" />
          List chats
        </Link>
        <Link
          to="/apps"
          data-slot="home-apps-progress"
          aria-label="App Center"
          className="text-foreground hover:bg-muted focus-visible:ring-ring inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-sm font-medium transition-colors outline-none focus-visible:ring-2"
        >
          <LayoutGrid className="size-4" aria-hidden="true" />
          App Center
        </Link>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-slot="home-create-app-chat"
          aria-label="Create app"
          className="h-9 gap-1.5 rounded-full px-3.5"
          onClick={onCreateAppChat}
        >
          <Sparkles className="size-4" aria-hidden="true" />
          Create app
        </Button>
      </div>
    </div>
  );
}
