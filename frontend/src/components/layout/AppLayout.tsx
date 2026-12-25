import { Outlet } from "react-router-dom";
import { Sidebar } from "./Sidebar";
import { SearchBox } from "./SearchBox";
import { PlayerBar } from "@/components/player/PlayerBar";
import { ToastHost } from "@/components/ui/ToastHost";
import { UpdateNotifier } from "@/components/UpdateNotifier";
import { useDocumentTitle } from "@/lib/useDocumentTitle";

export function AppLayout() {
  useDocumentTitle();
  return (
    <div className="flex h-screen w-screen overflow-hidden">
      <Sidebar />
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="shrink-0 px-4 py-3 border-b border-border">
          <SearchBox />
        </header>
        <main className="flex-1 min-h-0 overflow-y-auto px-4 pt-4 pb-20">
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
