import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { ChevronRight, Crop, Search } from "lucide-react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";

import { AppLayout, Button } from "@design-system/ui";

import { chatRouteRunId, customChatRouteId, isChatRoute } from "../lib/app-chat-queries";
import { startElementCapture } from "../lib/element-capture";
import { useTheme } from "../lib/theme";
import { CommandPalette } from "./CommandPalette";
import { ComponentSidebar } from "./ComponentSidebar";
import { ErrorBoundary } from "./ErrorBoundary";
import { ExpertModeToggle } from "./ExpertModeToggle";
import { FilesSidebar } from "./FilesSidebar";
import { NotificationsInbox } from "./NotificationsInbox";
import { PageLoader } from "./PageLoader";
import { ShowcaseNavigation } from "./ShowcaseNavigation";
import { AppChatSidebar } from "./AppChatSidebar";
import { NodeSelector } from "./NodeSelector";

type RouteSection =
  | "home"
  | "apps"
  | "chats"
  | "tasks"
  | "knowledge"
  | "files"
  | "analytics"
  | "live-graph"
  | "setup"
  | "events"
  | "marketplace"
  | "settings"
  | "library-agent"
  | "library"
  | "not-found";

type SecondaryNavKind = "chat" | "files" | "components" | "none";

interface RouteLayoutConfig {
  title: string;
  brand: "ADI" | "Design System";
  joined: boolean;
  secondaryNav: SecondaryNavKind;
  darkSurface?: boolean;
  hideNodeSelectorOnMobile?: boolean;
  contentClassName?: string;
}

const JOINED_CONTENT_CLASS = "flex min-h-0 flex-col overflow-hidden p-0 sm:p-0";

const ROUTE_LAYOUT: Record<RouteSection, RouteLayoutConfig> = {
  home: {
    title: "Home",
    brand: "ADI",
    joined: false,
    secondaryNav: "none",
    contentClassName: "flex adi-dot-grid",
  },
  apps: {
    title: "Apps",
    brand: "ADI",
    joined: false,
    secondaryNav: "none",
    contentClassName: JOINED_CONTENT_CLASS,
  },
  chats: {
    title: "Chats",
    brand: "ADI",
    joined: true,
    secondaryNav: "chat",
    hideNodeSelectorOnMobile: true,
    contentClassName: JOINED_CONTENT_CLASS,
  },
  tasks: {
    title: "Tasks",
    brand: "ADI",
    joined: true,
    secondaryNav: "none",
    contentClassName: JOINED_CONTENT_CLASS,
  },
  knowledge: {
    title: "Knowledge",
    brand: "ADI",
    joined: true,
    secondaryNav: "none",
    contentClassName: JOINED_CONTENT_CLASS,
  },
  files: {
    title: "Files",
    brand: "ADI",
    joined: true,
    secondaryNav: "files",
    hideNodeSelectorOnMobile: true,
    contentClassName: JOINED_CONTENT_CLASS,
  },
  analytics: {
    title: "Analytics",
    brand: "ADI",
    joined: false,
    secondaryNav: "none",
  },
  "live-graph": {
    title: "Live graph",
    brand: "ADI",
    joined: true,
    secondaryNav: "none",
    contentClassName: JOINED_CONTENT_CLASS,
  },
  setup: {
    title: "Setup",
    brand: "ADI",
    joined: false,
    secondaryNav: "none",
  },
  events: {
    title: "Event log",
    brand: "ADI",
    joined: false,
    secondaryNav: "none",
  },
  marketplace: {
    title: "Marketplace",
    brand: "ADI",
    joined: false,
    secondaryNav: "none",
  },
  settings: {
    title: "Settings",
    brand: "ADI",
    joined: false,
    secondaryNav: "none",
  },
  "library-agent": {
    title: "Layout reviewer",
    brand: "Design System",
    joined: false,
    secondaryNav: "components",
  },
  library: {
    title: "Components",
    brand: "Design System",
    joined: false,
    secondaryNav: "components",
  },
  "not-found": {
    title: "Not found",
    brand: "ADI",
    joined: false,
    secondaryNav: "none",
    contentClassName: "flex",
  },
};

const PREFIX_SECTIONS: ReadonlyArray<readonly [prefix: string, section: RouteSection]> = [
  ["/apps", "apps"],
  ["/tasks", "tasks"],
  ["/knowledge", "knowledge"],
  ["/files", "files"],
  ["/analytics", "analytics"],
  ["/live-graph", "live-graph"],
  ["/setup", "setup"],
  ["/events", "events"],
  ["/marketplace", "marketplace"],
  ["/settings", "settings"],
  ["/mcp-connect", "settings"],
];

function resolveRouteSection(pathname: string): RouteSection {
  if (pathname === "/") return "home";
  if (isChatRoute(pathname)) return "chats";
  if (pathname === "/library/agents/layout-reviewer") return "library-agent";
  if (pathname === "/library" || pathname.startsWith("/library/")) return "library";
  for (const [prefix, section] of PREFIX_SECTIONS) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return section;
  }
  return "not-found";
}

function resolveMobileScreen(section: RouteSection, pathname: string, search: string): string {
  switch (section) {
    case "chats": {
      const params = new URLSearchParams(search);
      const isDetail =
        Boolean(chatRouteRunId(pathname)) ||
        Boolean(customChatRouteId(pathname)) ||
        params.has("agent") ||
        params.has("run");
      return isDetail ? "conversation" : "chats";
    }
    case "files": {
      const isDetail =
        Boolean(new URLSearchParams(search).get("path")) || pathname.startsWith("/files/");
      return isDetail ? "file" : "files";
    }
    case "tasks":
      return "tasks";
    case "knowledge":
      return "knowledge";
    default:
      return "page";
  }
}

function SecondarySidebar({ kind }: { kind: SecondaryNavKind }) {
  switch (kind) {
    case "chat":
      return <AppChatSidebar />;
    case "files":
      return <FilesSidebar />;
    case "components":
      return <ComponentSidebar />;
    case "none":
      return null;
  }
}

/**
 * On a phone the rail is a bar of tabs that scrolls sideways (index.css), so the open page's tab can be
 * out of view: after a load, a change of page or a turn of the phone, and when a conversation gives the
 * bar back. One observer covers them all, because it also reports the size that it starts with. The tab
 * comes into view with half of the next one, which shows that the bar goes on.
 */
function useOpenTabInView(pathname: string) {
  const sidebar = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const bar = sidebar.current?.querySelector("nav");
    if (!bar) return;
    const observer = new ResizeObserver(() => {
      const tab = bar.querySelector('[aria-current="page"]')?.getBoundingClientRect();
      if (!tab) return;
      const { left, right } = bar.getBoundingClientRect();
      const before = tab.left - tab.width / 2 - left;
      const after = tab.right + tab.width / 2 - right;
      // Not scrollIntoView, which may move the page as well.
      if (before < 0) bar.scrollLeft += before;
      else if (after > 0) bar.scrollLeft += after;
    });
    observer.observe(bar);
    return () => observer.disconnect();
  }, [pathname]);
  return sidebar;
}

/**
 * A narrow window on a desktop has the same bar, and the wheel of most mice only turns up and down. Over
 * a bar that hides tabs it moves the tabs, and not the page behind.
 */
function useWheelOverTabs(sidebar: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const bar = sidebar.current?.querySelector("nav");
    if (!bar) return;
    const onWheel = (event: WheelEvent) => {
      // With Ctrl the wheel zooms, and a pinch on a touchpad arrives as the same event.
      if (event.ctrlKey || bar.scrollWidth <= bar.clientWidth) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      bar.scrollLeft += event.deltaY;
    };
    // Not React's `onWheel`: that one is passive and could not keep the page where it is.
    bar.addEventListener("wheel", onWheel, { passive: false });
    return () => bar.removeEventListener("wheel", onWheel);
  }, [sidebar]);
}

interface ShowcaseLayoutFrameProps {
  pathname: string;
  mobileScreen: string;
  focusMode: boolean;
  onToggleFocus: () => void;
  route: RouteLayoutConfig;
  outletContext: Pick<ReturnType<typeof useTheme>, "theme" | "setTheme">;
}

const ShowcaseLayoutFrame = memo(function ShowcaseLayoutFrame({
  pathname,
  mobileScreen,
  focusMode,
  onToggleFocus,
  route,
  outletContext,
}: ShowcaseLayoutFrameProps) {
  const hasTintedSidebar = route.secondaryNav === "chat" || route.secondaryNav === "files";
  const sidebar = useOpenTabInView(pathname);
  useWheelOverTabs(sidebar);

  return (
    <AppLayout
      data-mobile-screen={mobileScreen}
      focusMode={focusMode}
      sidebarWidthStorageKey="adi.sidebar-width.v1"
      lang="en"
      className={route.joined ? "overflow-hidden" : undefined}
      surface={route.joined ? "joined" : "separate"}
      surfaceProps={route.darkSurface ? { className: "dark:bg-black" } : undefined}
      primaryNavigationProps={{ ref: sidebar }}
      primaryNavigation={
        <>
          <a
            href="#page-content"
            className="bg-background focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-md focus:border focus:p-3 sr-only"
            onClick={(event) => {
              const target = document.getElementById("page-content");
              if (!target) return;
              event.preventDefault();
              target.focus({ preventScroll: false });
            }}
          >
            Skip to content
          </a>
          <ShowcaseNavigation pathname={pathname} />
        </>
      }
      workspaceControls={
        <Button
          data-slot="workspace-expand"
          variant="ghost"
          size="icon"
          className="group text-muted-foreground/60 hover:text-foreground focus-visible:text-foreground pointer-events-auto absolute top-0 left-0 size-5 items-start justify-start rounded-none border-0 bg-transparent p-0 shadow-none hover:bg-transparent"
          aria-label={focusMode ? "Restore navigation" : "Expand workspace"}
          title={focusMode ? "Restore navigation" : "Expand workspace"}
          aria-pressed={focusMode}
          onClick={onToggleFocus}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            className="size-4 origin-top-left fill-current motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-out motion-safe:group-hover:scale-125 motion-safe:group-focus-visible:scale-125"
          >
            <path d={focusMode ? "M18 2v16H2Z" : "M2 18V2h16Z"} />
          </svg>
        </Button>
      }
      secondaryNavigation={<SecondarySidebar kind={route.secondaryNav} />}
      secondaryNavigationProps={
        hasTintedSidebar ? { className: "bg-canvas/75 dark:bg-[#101010]" } : undefined
      }
      hideSecondaryNavigation={route.secondaryNav === "none"}
      topbar={
        <>
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-muted-foreground hidden font-mono text-xs tracking-wider sm:inline">
              {route.brand}
            </span>
            <ChevronRight
              aria-hidden="true"
              strokeWidth={1.5}
              className="text-muted-foreground/70 hidden size-3.5 sm:block"
            />
            <h1 className="truncate text-sm font-semibold tracking-tight">{route.title}</h1>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <ExpertModeToggle />
            <NotificationsInbox />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Capture element screenshot (⇧⌘E)"
              title="Capture element (⇧⌘E)"
              data-slot="topbar-capture-element"
              onClick={() => void startElementCapture()}
              className="text-muted-foreground hover:text-foreground hidden size-7 rounded-md sm:inline-flex"
            >
              <Crop aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Open command palette (⌘K)"
              title="Command palette (⌘K)"
              data-slot="topbar-command-palette"
              onClick={() =>
                window.dispatchEvent(
                  new KeyboardEvent("keydown", { code: "KeyK", metaKey: true, bubbles: true }),
                )
              }
              className="border-border bg-card/70 text-muted-foreground hover:border-foreground/25 hover:bg-card hover:text-foreground hidden h-7 gap-1.5 rounded-md border px-2 text-xs sm:inline-flex"
            >
              <Search aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
              <kbd className="font-mono text-[10px]">⌘K</kbd>
            </Button>
            {/* The chat and files pages hide this topbar on phones and show their own copy in the sidebar. */}
            <NodeSelector
              pathname={pathname}
              hideOnMobile={Boolean(route.hideNodeSelectorOnMobile)}
            />
          </div>
        </>
      }
      contentProps={{
        id: "page-content",
        tabIndex: -1,
        className: route.contentClassName,
      }}
    >
      {/* A page chunk that is still loading leaves the navigation and header in place. */}
      <ErrorBoundary resetKey={pathname}>
        <Suspense fallback={<PageLoader />}>
          <Outlet context={outletContext} />
        </Suspense>
      </ErrorBoundary>
    </AppLayout>
  );
});

export function ShowcaseLayout() {
  const [focusMode, setFocusMode] = useState(false);
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const { theme, setTheme } = useTheme();
  const section = resolveRouteSection(pathname);
  const route = ROUTE_LAYOUT[section];
  const mobileScreen = resolveMobileScreen(section, pathname, search);

  useLayoutEffect(() => {
    if (!hash && section !== "chats") window.scrollTo(0, 0);
  }, [pathname, hash, section]);

  useEffect(() => {
    const onCaptureNavigate = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string }>).detail;
      if (detail?.path) {
        event.preventDefault();
        navigate(detail.path);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey &&
        event.code === "KeyE"
      ) {
        event.preventDefault();
        void startElementCapture();
      }
    };
    window.addEventListener("adi:capture-navigate", onCaptureNavigate);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("adi:capture-navigate", onCaptureNavigate);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [navigate]);

  const onToggleFocus = useCallback(() => setFocusMode((current) => !current), []);
  const outletContext = useMemo(() => ({ theme, setTheme }), [theme, setTheme]);

  return (
    <>
      <ShowcaseLayoutFrame
        pathname={pathname}
        mobileScreen={mobileScreen}
        focusMode={focusMode}
        onToggleFocus={onToggleFocus}
        route={route}
        outletContext={outletContext}
      />
      <CommandPalette />
    </>
  );
}
