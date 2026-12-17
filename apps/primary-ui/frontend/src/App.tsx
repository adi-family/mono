// Agent-authored, never touched by migration. Add a page under `src/pages/` and a `<Route>`
// for it here — see ../README.md.

import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { lazy, Suspense } from "react";

import { ChatMutationNotice } from "./components/ChatMutationNotice";
import { ShowcaseLayout } from "./components/ShowcaseLayout";
import { Home } from "./pages/Home";
import { AppChatProvider } from "./lib/app-chat-state";
import { legacyChatDestination, legacyInterfaceDestination } from "./lib/primary-routes";

const Components = lazy(() =>
  import("./pages/Components").then((module) => ({ default: module.Components })),
);
const Interface = lazy(() =>
  import("./pages/Interface").then((module) => ({ default: module.Interface })),
);
const EmbedMessanger = lazy(() =>
  import("./pages/EmbedMessanger").then((module) => ({ default: module.EmbedMessanger })),
);
const AgentChat = lazy(() =>
  import("./pages/AgentChat").then((module) => ({ default: module.AgentChat })),
);

const Marketplace = lazy(() =>
  import("./pages/Marketplace").then((module) => ({ default: module.Marketplace })),
);

const MarketplaceInstall = lazy(() =>
  import("./pages/MarketplaceInstall").then((module) => ({ default: module.MarketplaceInstall })),
);

const MarketplacePackage = lazy(() =>
  import("./pages/MarketplacePackage").then((module) => ({ default: module.MarketplacePackage })),
);

const Tasks = lazy(() => import("./pages/Tasks").then((module) => ({ default: module.Tasks })));

const Knowledge = lazy(() =>
  import("./pages/Knowledge").then((module) => ({ default: module.Knowledge })),
);

const Files = lazy(() => import("./pages/Files").then((module) => ({ default: module.Files })));

const Analytics = lazy(() =>
  import("./pages/Analytics").then((module) => ({ default: module.Analytics })),
);

const Settings = lazy(() =>
  import("./pages/Settings").then((module) => ({ default: module.Settings })),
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
    <AppChatProvider>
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
            <Route path="/tasks" element={<Tasks />} />
            <Route path="/tasks/:taskId" element={<Tasks />} />
            <Route path="/knowledge" element={<Knowledge />} />
            <Route path="/files" element={<Files />} />
            <Route path="/files/*" element={<Files />} />
            <Route path="/analytics" element={<Analytics />} />
            <Route path="/marketplace" element={<Marketplace />} />
            <Route path="/marketplace/install" element={<MarketplaceInstall />} />
            <Route path="/marketplace/:marketplace/:slug" element={<MarketplacePackage />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/settings/:section" element={<Settings />} />
            <Route path="/library" element={<Components />} />
            <Route path="/library/agents/layout-reviewer" element={<AgentChat />} />
            <Route path="/chats" element={<Interface />} />
            <Route path="/chats/:runId" element={<Interface />} />
          </Route>
        </Routes>
      </Suspense>
      <ChatMutationNotice />
    </AppChatProvider>
  );
}
