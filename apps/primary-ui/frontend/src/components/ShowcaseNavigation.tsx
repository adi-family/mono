import { memo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  BarChart3,
  BookOpen,
  FolderOpen,
  ListTree,
  MessageSquare,
  Plug,
  Settings,
  Store,
  type LucideIcon,
} from "lucide-react";
import { Link } from "react-router-dom";

import { cn } from "@design-system/ui";

import { loadMcpBridgeStatus, mcpBridgeStatusKey } from "../lib/mcp-bridge";
import { AdiLogo } from "./AdiLogo";
import { EventLogButton } from "./EventLog";

const pages: ReadonlyArray<{ to: string; label: string; icon: LucideIcon; end?: boolean }> = [
  { to: "/chats", label: "Chats", icon: MessageSquare },
  { to: "/tasks", label: "Tasks", icon: ListTree },
  { to: "/knowledge", label: "Knowledge", icon: BookOpen },
  { to: "/files", label: "Files", icon: FolderOpen },
  { to: "/analytics", label: "Analytics", icon: BarChart3, end: true },
  { to: "/marketplace", label: "Marketplace", icon: Store },
];

// Phone widths show a bottom tab: icon over label, with colour alone marking the active tab.
// Desktop keeps the compact rail button with its tinted active square.
function tabClass(isActive: boolean) {
  return cn(
    "focus-visible:ring-ring flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-md pt-1.5 pb-1 text-[11px] leading-none font-medium outline-none transition-colors focus-visible:ring-2 max-md:focus-visible:ring-inset md:size-9 md:flex-none md:gap-0 md:rounded-lg md:p-0",
    isActive
      ? "text-foreground md:bg-foreground/10"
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
      className={cn(
        "size-6 md:size-4",
        active && "fill-current/15 stroke-[2.25] md:fill-none md:stroke-2",
        className,
      )}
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
  const homeActive = isActiveRoute(pathname, "/", true);
  const mcpActive =
    isActiveRoute(pathname, "/settings/mcp-access", true) ||
    isActiveRoute(pathname, "/mcp-connect", true);
  const settingsActive = isActiveRoute(pathname, "/settings", false) && !mcpActive;
  const mcpStatus = useQuery({
    queryKey: mcpBridgeStatusKey(undefined),
    queryFn: () => loadMcpBridgeStatus(undefined),
    staleTime: 30_000,
    refetchInterval: 30_000,
    retry: false,
  });
  const mcpConnected = Boolean(mcpStatus.data?.connected);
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
          {/* The ADI mark is the Home icon on every width; it follows the tab colour. */}
          <AdiLogo className="size-6 md:size-5" />
          <span className="md:sr-only">Home</span>
        </Link>
      </div>
      <div className="contents md:flex md:flex-col md:items-center md:gap-1">
        {pages.map(({ to, label, icon, end = false }) => {
          const isActive = isActiveRoute(pathname, to, end);
          return (
            <Link
              key={to}
              to={to}
              aria-label={label}
              title={label}
              aria-current={isActive ? "page" : undefined}
              className={tabClass(isActive)}
            >
              <TabIcon icon={icon} active={isActive} />
              <span className="md:sr-only">{label}</span>
            </Link>
          );
        })}
      </div>
      {/* Background failures land in the event log, above MCP and Settings. */}
      <div className="contents md:mt-auto md:flex md:shrink-0 md:flex-col md:items-center md:gap-1">
        <EventLogButton tabClass={tabClass} />
        <Link
          to="/settings/mcp-access"
          aria-label={mcpConnected ? "ChatGPT & MCP Access (connected)" : "ChatGPT & MCP Access"}
          title={mcpConnected ? "ChatGPT & MCP Access (connected)" : "ChatGPT & MCP Access"}
          aria-current={mcpActive ? "page" : undefined}
          className={cn(tabClass(mcpActive), "relative")}
        >
          <TabIcon icon={Plug} active={mcpActive} />
          {mcpConnected ? (
            <span
              aria-hidden="true"
              className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-emerald-500"
            />
          ) : null}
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
