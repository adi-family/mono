import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";

import App from "./App";
import { installChunkErrorRecovery } from "./lib/lazy-retry";
import { initPwa } from "./lib/pwa";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./index.css";
import "./styles/marketplace-store.css";

installChunkErrorRecovery();
initPwa();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Live updates arrive over /api/ws (and background intervals where needed),
      // so window focus shouldn't trigger a full refetch/re-render storm.
      refetchOnWindowFocus: false,
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
