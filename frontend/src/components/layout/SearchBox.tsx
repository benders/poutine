import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Search, X } from "lucide-react";
import { parseSearch, searchPath } from "@/lib/search-url";
import { focusFirstResult } from "@/lib/search-focus";

const DEBOUNCE_MS = 250;

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.closest("input, textarea, select, [contenteditable='true']") !== null)
  );
}

/**
 * The app's one search box (#326). It edits the `/search` URL and nothing
 * else; SearchPage renders whatever that URL says.
 */
export function SearchBox() {
  const navigate = useNavigate();
  const location = useLocation();
  const onSearchPage = location.pathname === "/search";
  const { q: params, type } = parseSearch(new URLSearchParams(location.search));
  const urlQuery = onSearchPage ? params : "";

  const [text, setText] = useState(urlQuery);
  // The query this box last wrote to the URL. A URL change that matches it is
  // our own echo: overwriting `text` then would eat a trailing space, or
  // letters typed while the navigation was in flight.
  const [committed, setCommitted] = useState(urlQuery);
  const [seenKey, setSeenKey] = useState(location.key);
  if (location.key !== seenKey) {
    setSeenKey(location.key);
    if (!onSearchPage || urlQuery !== committed) {
      setText(urlQuery);
      setCommitted(urlQuery);
    }
  }

  const inputRef = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const commitRef = useRef<(value: string) => void>(() => {});
  const scheduleRef = useRef<(value: string) => void>(() => {});
  const cancelPending = useCallback(() => clearTimeout(timer.current), []);

  const commit = (value: string) => {
    cancelPending();
    const q = value.trim();
    if (q === urlQuery) return;
    setCommitted(q);
    // One history entry per search session: refining replaces it, so Back
    // leaves search instead of stepping through half-typed queries.
    if (onSearchPage) navigate(searchPath(q, type), { replace: true });
    else navigate(searchPath(q));
  };
  const schedule = (value: string) => {
    cancelPending();
    const { pathname, search } = window.location;
    timer.current = setTimeout(() => {
      // The address changes a moment before React renders the new page. In
      // that gap the effect below has not cancelled us yet, and `commit`
      // still sees the old location.
      if (window.location.pathname !== pathname) return;
      if (window.location.search !== search) scheduleRef.current(value);
      else commitRef.current(value);
    }, DEBOUNCE_MS);
  };

  // The timer must run the newest closures, not the ones from its keystroke.
  useEffect(() => {
    commitRef.current = commit;
    scheduleRef.current = schedule;
  });

  // Going anywhere else voids a pending keystroke, so it can't drag the user
  // back to /search from the page they just opened. Our own commits are
  // exempt: a letter typed mid-navigation still has to be searched.
  const ownNavigation = onSearchPage && urlQuery === committed;
  useEffect(() => {
    if (!ownNavigation) cancelPending();
  }, [location.key, ownNavigation, cancelPending]);
  useEffect(() => cancelPending, [cancelPending]);

  useEffect(() => {
    if (onSearchPage && !urlQuery) inputRef.current?.focus();
  }, [location.key, onSearchPage, urlQuery]);

  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      // Shift is allowed: "/" is a shifted key on many layouts.
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.defaultPrevented || e.isComposing || isTypingTarget(e.target)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const clear = () => {
    setText("");
    commit("");
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      if (text) clear();
      else e.currentTarget.blur();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      // The rows on screen may still answer the previous query; fetch this
      // one instead of stepping into them.
      if (text.trim() !== urlQuery) commit(text);
      else focusFirstResult();
    }
  };

  return (
    <form
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        commit(text);
      }}
      className="group relative w-full max-w-xl"
    >
      <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted pointer-events-none" />
      <input
        ref={inputRef}
        data-search-box
        type="search"
        aria-label="Search"
        aria-keyshortcuts="/"
        placeholder="Search artists, albums, or tracks"
        autoComplete="off"
        spellCheck={false}
        enterKeyHint="search"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if ((e.nativeEvent as InputEvent).isComposing) cancelPending();
          else schedule(e.target.value);
        }}
        onCompositionEnd={(e) => schedule(e.currentTarget.value)}
        onKeyDown={onKeyDown}
        className="w-full pl-9 pr-10 py-2 bg-surface border border-border rounded-lg text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent [&::-webkit-search-cancel-button]:appearance-none"
      />
      {text ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            clear();
            inputRef.current?.focus();
          }}
          className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-text-muted hover:text-text-primary cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      ) : (
        <kbd
          aria-hidden="true"
          className="absolute right-3 top-1/2 -translate-y-1/2 px-1.5 rounded border border-border text-xs font-mono text-text-muted pointer-events-none group-focus-within:hidden"
        >
          /
        </kbd>
      )}
    </form>
  );
}
