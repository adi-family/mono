import { memo } from "react";
import {
  BarChart3,
  BookOpen,
  FolderOpen,
  LayoutGrid,
  ListTree,
  MessageSquare,
  Plug,
  Settings,
  Store,
  type LucideIcon,
} from "lucide-react";
import { Link } from "react-router-dom";

import { cn } from "@design-system/ui";

import { useChatUnread } from "../lib/chat-unread";
import { formatUnreadBadge, unreadMessagesAriaLabel } from "../lib/chat-unread-model";
import { AdiLogo } from "./AdiLogo";
import { EventLogButton } from "./EventLog";

const pages: ReadonlyArray<{ to: string; label: string; icon: LucideIcon; end?: boolean }> = [
  { to: "/chats", label: "Chats", icon: MessageSquare },
  { to: "/apps", label: "Apps", icon: LayoutGrid },
  { to: "/tasks", label: "Tasks", icon: ListTree },
  { to: "/knowledge", label: "Knowledge", icon: BookOpen },
  { to: "/files", label: "Files", icon: FolderOpen },
  { to: "/analytics", label: "Analytics", icon: BarChart3, end: true },
  { to: "/marketplace", label: "Marketplace", icon: Store },
];

// Phone widths show a bottom tab: icon over label, with colour alone marking the active tab.
// Desktop keeps the compact rail button with a crisp 2px brand indicator and tinted active square.
function tabClass(isActive: boolean) {
  return cn(
    "focus-visible:ring-ring relative flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-md pt-1.5 pb-1 text-[11px] leading-none font-medium outline-none transition-colors focus-visible:ring-2 max-md:focus-visible:ring-inset md:size-9 md:flex-none md:gap-0 md:rounded-lg md:p-0",
    isActive
      ? "text-foreground md:bg-foreground/10 md:before:bg-brand md:before:absolute md:before:-left-1.5 md:before:top-2 md:before:bottom-2 md:before:w-[2px] md:before:rounded-full"
      : "text-muted-foreground hover:text-foreground md:hover:bg-foreground/5",
  );
}

function TabIcon({
  icon: Icon,
  active,
  className,
}: {
  icon: LucideIcon;
  active: boolean;
  className?: string;
}) {
  return (
    <Icon
      aria-hidden="true"
      strokeWidth={active ? 1.85 : 1.5}
      className={cn("size-6 md:size-4", active && "fill-current/15 md:fill-none", className)}
    />
  );
}

function isActiveRoute(pathname: string, to: string, end: boolean): boolean {
  if (end) return pathname === to;
  return pathname === to || pathname.startsWith(`${to}/`);
}

export const ShowcaseNavigation = memo(function ShowcaseNavigation({
  pathname,
}: {
  pathname: string;
}) {
  const { totalUnread } = useChatUnread();
  const homeActive = isActiveRoute(pathname, "/", true);
  const eventsActive = isActiveRoute(pathname, "/events", false);
  const mcpActive =
    isActiveRoute(pathname, "/settings/mcp-access", true) ||
    isActiveRoute(pathname, "/mcp-connect", true);
  const settingsActive = isActiveRoute(pathname, "/settings", false) && !mcpActive;
  return (
    <nav
      data-slot="global-navigation"
      aria-label="Main navigation"
      className="flex h-full w-full items-stretch justify-around px-2 pb-[env(safe-area-inset-bottom)] md:w-12 md:flex-col md:items-center md:justify-start md:px-0 md:pb-4"
    >
      <div className="flex flex-1 items-stretch justify-center md:h-11 md:w-full md:flex-none md:items-center">
        <Link
          to="/"
          aria-label="ADI home"
          title="ADI home"
          aria-current={homeActive ? "page" : undefined}
          className={tabClass(homeActive)}
        >
          {/* The ADI mark is the Home icon on every width; uses the signature three-hex brand palette. */}
          <AdiLogo colored className="size-6 md:size-5" />
          <span className="md:sr-only">Home</span>
        </Link>
      </div>
      <div className="contents md:flex md:flex-col md:items-center md:gap-1">
        {pages.map(({ to, label, icon, end = false }) => {
          const isActive = isActiveRoute(pathname, to, end);
          const unread = to === "/chats" ? totalUnread : 0;
          const fullLabel = unread > 0 ? `${label} (${unreadMessagesAriaLabel(unread)})` : label;
          return (
            <Link
              key={to}
              to={to}
              aria-label={fullLabel}
              title={fullLabel}
              aria-current={isActive ? "page" : undefined}
              className={tabClass(isActive)}
            >
              <span className="relative inline-flex items-center justify-center">
                <TabIcon icon={icon} active={isActive} />
                {unread > 0 && (
                  <span
                    data-slot="nav-chats-unread-badge"
                    aria-hidden="true"
                    className="bg-brand text-brand-foreground ring-background absolute -top-1.5 -right-2.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] leading-none font-semibold tabular-nums ring-2 md:-top-2 md:-right-2"
                  >
                    {formatUnreadBadge(unread)}
                  </span>
                )}
              </span>
              <span className="md:sr-only">{label}</span>
            </Link>
          );
        })}
      </div>
      {/* Background failures land in the event log, above MCP and Settings. */}
      <div className="contents md:mt-auto md:flex md:shrink-0 md:flex-col md:items-center md:gap-1">
        <EventLogButton active={eventsActive} tabClass={tabClass} />
        <Link
          to="/settings/mcp-access"
          aria-label="ChatGPT & MCP Access"
          title="ChatGPT & MCP Access"
          aria-current={mcpActive ? "page" : undefined}
          className={tabClass(mcpActive)}
        >
          <TabIcon icon={Plug} active={mcpActive} />
          <span className="md:sr-only">MCP</span>
        </Link>
        {/* The new settings; its own page links on to the old ones for everything not moved yet. */}
        <Link
          to="/settings"
          aria-label="Settings"
          title="Settings"
          aria-current={settingsActive ? "page" : undefined}
          className={tabClass(settingsActive)}
        >
          <TabIcon icon={Settings} active={settingsActive} />
          <span className="md:sr-only">Settings</span>
        </Link>
      </div>
    </nav>
  );
});
