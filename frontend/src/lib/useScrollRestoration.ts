import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";

const PREFIX = "scroll:";

function getContainer(): HTMLElement | null {
  return typeof document === "undefined" ? null : document.querySelector("main");
}

export function useScrollRestoration(key: string, ready: boolean) {
  const restoredKey = useRef<string | null>(null);

  useEffect(() => {
    const container = getContainer();
    if (!container) return;

    let frame = 0;
    const onScroll = () => {
      // Until restored, the short loading page clamps <main> to 0; saving
      // that would erase the position we are about to restore.
      if (frame || restoredKey.current !== key) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        sessionStorage.setItem(PREFIX + key, String(container.scrollTop));
      });
    };
    container.addEventListener("scroll", onScroll, { passive: true });

    return () => {
      container.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [key]);

  // Restore once per key. When `key` changes (e.g. switching between Albums
  // sub-views), restore for the new key on next ready.
  useEffect(() => {
    if (!ready || restoredKey.current === key) return;
    restoredKey.current = key;
    const container = getContainer();
    if (!container) return;
    const saved = sessionStorage.getItem(PREFIX + key);
    const top = saved === null ? 0 : Number(saved);
    container.scrollTop = Number.isFinite(top) ? top : 0;
  }, [key, ready]);
}

/**
 * Per history entry rather than per page: Back and Forward restore the
 * position, while following a link opens at the top. Pages need this even with
 * nothing to restore, because <main> outlives them and keeps its offset (#326).
 *
 * The URL is part of the key because every page loaded from scratch (typed
 * address, new tab) shares the router's key "default".
 */
export function useHistoryScrollRestoration(ready: boolean) {
  const { key, pathname, search } = useLocation();
  useScrollRestoration(`${key}:${pathname}${search}`, ready);
}
