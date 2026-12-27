import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App.tsx";
import { replaceStoredPassword } from "./lib/api.ts";
import { restorePlayerSnapshot } from "./lib/player-snapshot.ts";
import "./index.css";

// Restore player state saved across an auto-update reload (#196) before
// React renders, so PlayerBar mounts with the queue/position already set.
restorePlayerSnapshot();

void replaceStoredPassword();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      retry: 1,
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
