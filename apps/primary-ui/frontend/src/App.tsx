// Agent-authored, never touched by migration. Add a page under `src/pages/` and a `<Route>`
// for it here — see ../README.md.

import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Suspense } from "react";

import { ChatMutationNotice } from "./components/ChatMutationNotice";
import { SiblingRequestNotice } from "./components/SiblingRequestNotice";
import { FloatingCallBar } from "./components/call/FloatingCallBar";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { PageLoader } from "./components/PageLoader";
import { ShowcaseLayout } from "./components/ShowcaseLayout";
import { Home } from "./pages/Home";
import { NotFound } from "./pages/NotFound";
import { Onboarding } from "./pages/Onboarding";
import { AppChatProvider } from "./lib/app-chat-state";
import { CallProvider } from "./lib/call-context";
import { ChatUnreadProvider } from "./lib/chat-unread";
import { NotificationsProvider } from "./lib/notifications-context";
import { lazyWithRetry } from "./lib/lazy-retry";
import { legacyChatDestination, legacyInterfaceDestination } from "./lib/primary-routes";

const Components = lazyWithRetry(() =>
  import("./pages/Components").then((module) => ({ default: module.Components })),
);
const Interface = lazyWithRetry(() =>
  import("./pages/Interface").then((module) => ({ default: module.Interface })),
);
const CustomChat = lazyWithRetry(() =>
  import("./pages/CustomChat").then((module) => ({ default: module.CustomChat })),
);
const EmbedMessanger = lazyWithRetry(() =>
  import("./pages/EmbedMessanger").then((module) => ({ default: module.EmbedMessanger })),
);
const AgentChat = lazyWithRetry(() =>
  import("./pages/AgentChat").then((module) => ({ default: module.AgentChat })),
);

const Marketplace = lazyWithRetry(() =>
  import("./pages/Marketplace").then((module) => ({ default: module.Marketplace })),
);

const MarketplaceInstall = lazyWithRetry(() =>
  import("./pages/MarketplaceInstall").then((module) => ({ default: module.MarketplaceInstall })),
);

const MarketplacePackage = lazyWithRetry(() =>
  import("./pages/MarketplacePackage").then((module) => ({ default: module.MarketplacePackage })),
);

const Tasks = lazyWithRetry(() =>
  import("./pages/Tasks").then((module) => ({ default: module.Tasks })),
);

const Knowledge = lazyWithRetry(() =>
  import("./pages/Knowledge").then((module) => ({ default: module.Knowledge })),
);

const Files = lazyWithRetry(() =>
  import("./pages/Files").then((module) => ({ default: module.Files })),
);

const Analytics = lazyWithRetry(() =>
  import("./pages/Analytics").then((module) => ({ default: module.Analytics })),
);

const LiveGraph = lazyWithRetry(() =>
  import("./pages/LiveGraph").then((module) => ({ default: module.LiveGraph })),
);

const RunTrace = lazyWithRetry(() =>
  import("./pages/RunTrace").then((module) => ({ default: module.RunTrace })),
);

const Events = lazyWithRetry(() =>
  import("./pages/Events").then((module) => ({ default: module.Events })),
);

const Settings = lazyWithRetry(() =>
  import("./pages/Settings").then((module) => ({ default: module.Settings })),
);

const McpConnect = lazyWithRetry(() =>
  import("./pages/McpConnect").then((module) => ({ default: module.McpConnect })),
);

const AppContext = lazyWithRetry(() =>
  import("./pages/AppContext").then((module) => ({ default: module.AppContext })),
);

function HomeEntry() {
  const { key, search } = useLocation();
  const params = new URLSearchParams(search);
  const reconfigure = params.get("reconfigure");
  if (reconfigure) {
    return <Navigate to={`/setup?reconfigure=${encodeURIComponent(reconfigure)}`} replace />;
  }
  // A fresh mobile visit starts with the inbox; Home remains reachable from the tabs.
  if (key === "default" && window.matchMedia("(max-width: 767px)").matches) {
    return <Navigate to="/chats" replace />;
  }
  return <Home />;
}

const LEGACY_EXTENDED_REDIRECTS: Record<string, string> = {
  "/extended": "/settings/projects",
  "/extended/meta": "/setup",
  "/extended/analytics": "/analytics",
  "/extended/projects": "/settings/projects",
  "/extended/tasks": "/tasks",
  "/extended/agents": "/settings/agents",
  "/extended/agents/new": "/settings/agents?new=1",
  "/extended/tools": "/settings/tools",
  "/extended/secrets": "/settings/secrets",
  "/extended/knowledge": "/knowledge",
  "/extended/database": "/settings/database",
  "/extended/llm": "/analytics",
  "/extended/triggers": "/settings/triggers",
  "/extended/workflows": "/settings/workflows",
  "/extended/dashboards": "/apps",
  "/extended/marketplace": "/marketplace",
  "/extended/live-graph": "/live-graph",
  "/extended/ui": "/library",
  "/extended/settings": "/settings",
  "/extended/settings/hive": "/settings/hive",
  "/extended/settings/ports-manager": "/settings/ports",
  "/extended/settings/mesh": "/settings/mesh",
  "/extended/settings/fleet": "/settings/users",
  "/extended/settings/llm-backends": "/settings/llm-backends",
  "/extended/settings/embedding-backends": "/settings/embedding-backends",
  "/extended/settings/usage-events": "/settings/usage-events",
  "/extended/settings/system": "/settings/control-panel",
};

function LegacyExtendedRedirect() {
  const { pathname } = useLocation();
  const normalized = pathname.replace(/\/+$/, "") || "/extended";
  const direct = LEGACY_EXTENDED_REDIRECTS[normalized];
  if (direct) return <Navigate to={direct} replace />;
  const agentEdit = normalized.match(/^\/extended\/agents\/([^/]+)\/edit$/);
  if (agentEdit) {
    return <Navigate to={`/settings/agents?agent=${encodeURIComponent(agentEdit[1])}`} replace />;
  }
  const projectDetail = normalized.match(/^\/extended\/projects\/([^/]+)/);
  if (projectDetail) {
    return (
      <Navigate to={`/settings/projects?project=${encodeURIComponent(projectDetail[1])}`} replace />
    );
  }
  const workflowDetail = normalized.match(/^\/extended\/workflows\/(.+)$/);
  if (workflowDetail) {
    return (
      <Navigate
        to={`/settings/workflows?workflow=${encodeURIComponent(workflowDetail[1])}`}
        replace
      />
    );
  }
  const storeFile = normalized.match(/^\/extended\/files\/(.+)$/);
  if (storeFile) {
    return <Navigate to={`/files/${storeFile[1]}`} replace />;
  }
  return <Navigate to="/settings" replace />;
}

function LegacyChatRedirect() {
  const { pathname } = useLocation();
  return <Navigate to={legacyChatDestination(pathname) ?? "/"} replace />;
}

function InterfaceRedirect() {
  const { search } = useLocation();
  const target = legacyInterfaceDestination(search);
  return <Navigate to={target.to} state={target.state} replace />;
}

function TrailingSlashGuard() {
  const { pathname, search, hash } = useLocation();
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return <Navigate to={`${pathname.replace(/\/+$/, "")}${search}${hash}`} replace />;
  }
  return null;
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppChatProvider>
        <ChatUnreadProvider>
          <NotificationsProvider>
            <CallProvider>
              <TrailingSlashGuard />
              <Suspense fallback={<PageLoader variant="fullscreen" />}>
                <Routes>
                  <Route path="/index.html" element={<Navigate to="/" replace />} />
                  <Route path="/extended/*" element={<LegacyExtendedRedirect />} />
                  <Route path="/extended" element={<LegacyExtendedRedirect />} />
                  <Route path="/chat/*" element={<LegacyChatRedirect />} />
                  <Route path="/interface" element={<InterfaceRedirect />} />
                  <Route path="/embed/messanger" element={<EmbedMessanger />} />
                  <Route path="/embed/messanger/full" element={<EmbedMessanger />} />
                  <Route path="/embed/messenger" element={<EmbedMessanger />} />
                  <Route path="/embed/messenger/full" element={<EmbedMessanger />} />
                  <Route path="/embed/chat" element={<EmbedMessanger />} />
                  <Route path="/setup" element={<Onboarding />} />
                  <Route element={<ShowcaseLayout />}>
                    <Route path="/" element={<HomeEntry />} />
                    <Route path="/apps" element={<AppContext />} />
                    <Route path="/apps/:appId" element={<AppContext />} />
                    <Route path="/tasks" element={<Tasks />} />
                    <Route path="/tasks/:taskId" element={<Tasks />} />
                    <Route path="/knowledge" element={<Knowledge />} />
                    <Route path="/files" element={<Files />} />
                    <Route path="/files/*" element={<Files />} />
                    <Route path="/analytics" element={<Analytics />} />
                    <Route path="/live-graph" element={<LiveGraph />} />
                    <Route path="/events" element={<Events />} />
                    <Route path="/marketplace" element={<Marketplace />} />
                    <Route path="/marketplace/install" element={<MarketplaceInstall />} />
                    <Route
                      path="/marketplace/:marketplace/:slug"
                      element={<MarketplacePackage />}
                    />
                    <Route path="/settings" element={<Settings />} />
                    <Route path="/settings/:section" element={<Settings />} />
                    <Route path="/mcp-connect" element={<McpConnect />} />
                    <Route path="/library" element={<Components />} />
                    <Route path="/library/agents/layout-reviewer" element={<AgentChat />} />
                    <Route path="/chats" element={<Interface />} />
                    <Route path="/chats/custom" element={<CustomChat />} />
                    <Route path="/chats/custom/:roomId" element={<CustomChat />} />
                    <Route path="/chats/:runId/trace" element={<RunTrace />} />
                    <Route path="/chats/:runId" element={<Interface />} />
                    <Route path="*" element={<NotFound />} />
                  </Route>
                </Routes>
              </Suspense>
              <FloatingCallBar />
              <ChatMutationNotice />
              <SiblingRequestNotice />
            </CallProvider>
          </NotificationsProvider>
        </ChatUnreadProvider>
      </AppChatProvider>
    </ErrorBoundary>
  );
}
