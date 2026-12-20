// Agent-authored, never touched by migration. Add a page under `src/pages/` and a `<Route>`
// for it here — see ../README.md.

import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Suspense } from "react";

import { ChatMutationNotice } from "./components/ChatMutationNotice";
import { FloatingCallBar } from "./components/call/FloatingCallBar";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ShowcaseLayout } from "./components/ShowcaseLayout";
import { Home } from "./pages/Home";
import { AppChatProvider } from "./lib/app-chat-state";
import { CallProvider } from "./lib/call-context";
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
  const { key } = useLocation();
  // A fresh mobile visit starts with the inbox; Home remains reachable from the tabs.
  if (key === "default" && window.matchMedia("(max-width: 767px)").matches) {
    return <Navigate to="/chats" replace />;
  }
  return <Home />;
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
        <CallProvider>
          <TrailingSlashGuard />
          <Suspense
            fallback={
              <p role="status" className="text-muted-foreground p-5 text-sm">
                Loading…
              </p>
            }
          >
            <Routes>
              <Route path="/index.html" element={<Navigate to="/" replace />} />
              <Route path="/chat/*" element={<LegacyChatRedirect />} />
              <Route path="/interface" element={<InterfaceRedirect />} />
              <Route path="/embed/messanger" element={<EmbedMessanger />} />
              <Route path="/embed/messanger/full" element={<EmbedMessanger />} />
              <Route path="/embed/messenger" element={<EmbedMessanger />} />
              <Route path="/embed/messenger/full" element={<EmbedMessanger />} />
              <Route path="/embed/chat" element={<EmbedMessanger />} />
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
                <Route path="/events" element={<Events />} />
                <Route path="/marketplace" element={<Marketplace />} />
                <Route path="/marketplace/install" element={<MarketplaceInstall />} />
                <Route path="/marketplace/:marketplace/:slug" element={<MarketplacePackage />} />
                <Route path="/settings" element={<Settings />} />
                <Route path="/settings/:section" element={<Settings />} />
                <Route path="/mcp-connect" element={<McpConnect />} />
                <Route path="/library" element={<Components />} />
                <Route path="/library/agents/layout-reviewer" element={<AgentChat />} />
                <Route path="/chats" element={<Interface />} />
                <Route path="/chats/custom" element={<CustomChat />} />
                <Route path="/chats/custom/:roomId" element={<CustomChat />} />
                <Route path="/chats/:runId" element={<Interface />} />
              </Route>
            </Routes>
          </Suspense>
          <FloatingCallBar />
          <ChatMutationNotice />
        </CallProvider>
      </AppChatProvider>
    </ErrorBoundary>
  );
}
