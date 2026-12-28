import { Outlet } from "react-router-dom";
import { Sidebar } from "./Sidebar";
import { SearchBox } from "./SearchBox";
import { PlayerBar } from "@/components/player/PlayerBar";
import { ToastHost } from "@/components/ui/ToastHost";
import { UpdateNotifier } from "@/components/UpdateNotifier";
import { useDocumentTitle } from "@/lib/useDocumentTitle";

export function AppLayout() {
  useDocumentTitle();
  // pb-20 is the height of the fixed PlayerBar (h-20). Reserving it here
  // keeps the bar from covering the sidebar's Sign out button (#347).
  return (
    <div className="flex h-screen w-screen overflow-hidden pb-20">
      <Sidebar />
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="shrink-0 px-4 py-3 border-b border-border">
          <SearchBox />
        </header>
        <main className="flex-1 min-h-0 overflow-y-auto px-4 pt-4 pb-4">
          <Outlet />
        </main>
      </div>
      <PlayerBar />
      <ToastHost />
      {/* Mounted post-login only: /login must stay free of background
          traffic, and updates matter most to a tab someone is using. */}
      <UpdateNotifier />
    </div>
  );
}
