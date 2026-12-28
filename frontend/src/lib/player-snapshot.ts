/**
 * Player state snapshot across a page reload: the user's own refresh (#264)
 * or the SPA picking up a new build (#196).
 *
 * The queue, position, and playback flags are serialized to sessionStorage
 * as the page goes away and restored at boot. Two gates keep playback from
 * starting by itself when it shouldn't, since browsers bring sessionStorage
 * back along with a restored tab:
 *
 * - The navigation must be a reload. A tab reopened after a browser restart,
 *   or a new visit to the app, starts clean.
 * - The snapshot must be fresh (< SNAPSHOT_MAX_AGE_MS), in case a browser
 *   reports a restored tab as a reload.
 *
 * The `sink` field is a deliberate, scoped exception to the player store's
 * "sink is never persisted" rule (stores/player.ts): a reload mid-cast must
 * reattach to the Sonos device that is still playing, and the freshness
 * window keeps this from becoming cross-session persistence.
 */

import { getAccessToken } from "@/lib/api";
import { usePlayer, type PlayerSink } from "@/stores/player";
import type { SubsonicSong } from "@/lib/subsonic";

const SNAPSHOT_KEY = "playerSnapshot";
export const SNAPSHOT_MAX_AGE_MS = 30_000;

interface PlayerSnapshot {
  savedAt: number;
  queue: SubsonicSong[];
  currentIndex: number;
  isPlaying: boolean;
  currentTime: number;
  shuffle: boolean;
  repeat: "none" | "one" | "all";
  sink: PlayerSink;
}

/**
 * Track id restored onto a Sonos sink, consumable exactly once. PlayerBar
 * reads this to seed its skip-next-play ref: the device is *already*
 * playing this track, so the mount-time track-change effect must not
 * re-issue SetAVTransportURI (which would restart the stream mid-listen —
 * the whole point of #196 is that casting survives the reload untouched).
 */
let restoredSonosTrackId: string | null = null;

export function consumeRestoredSonosTrackId(): string | null {
  const id = restoredSonosTrackId;
  restoredSonosTrackId = null;
  return id;
}

/**
 * Position to come back to. A queue that has played out leaves `currentTime`
 * at the end of the last track, and `<audio>` rewinds by itself on the next
 * play. Loading the stream again would instead request it from its end, so
 * rewind here.
 */
export function resumePosition(s: ReturnType<typeof usePlayer.getState>): number {
  const durationMs = s.queue[s.currentIndex]?.durationMs ?? 0;
  const finished =
    !s.isPlaying && durationMs > 0 && s.currentTime >= durationMs / 1000 - 1;
  return finished ? 0 : s.currentTime;
}

/** Serialize the current player state. Called as the page goes away. */
export function savePlayerSnapshot(): void {
  const s = usePlayer.getState();
  const snapshot: PlayerSnapshot = {
    savedAt: Date.now(),
    queue: s.queue,
    currentIndex: s.currentIndex,
    isPlaying: s.isPlaying,
    currentTime: resumePosition(s),
    shuffle: s.shuffle,
    repeat: s.repeat,
    sink: s.sink,
  };
  try {
    sessionStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot));
  } catch {
    // Quota/serialization failure — reload proceeds without restore.
  }
}

/**
 * Restore a fresh snapshot into the player store. Runs once at boot, before
 * React renders, so PlayerBar mounts with the restored state. Consumes the
 * snapshot either way. Returns true if state was applied.
 *
 * Volume is intentionally absent: it already persists via localStorage.
 */
export function restorePlayerSnapshot(now: number = Date.now()): boolean {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(SNAPSHOT_KEY);
    if (raw !== null) sessionStorage.removeItem(SNAPSHOT_KEY);
  } catch {
    return false;
  }
  if (raw === null) return false;

  let snap: PlayerSnapshot;
  try {
    snap = JSON.parse(raw) as PlayerSnapshot;
  } catch {
    return false;
  }
  if (
    typeof snap !== "object" ||
    snap === null ||
    typeof snap.savedAt !== "number" ||
    !Array.isArray(snap.queue) ||
    typeof snap.currentIndex !== "number"
  ) {
    return false;
  }
  if (now - snap.savedAt > SNAPSHOT_MAX_AGE_MS) return false;
  if (snap.currentIndex < 0 || snap.currentIndex >= snap.queue.length) {
    return false;
  }

  const sink: PlayerSink =
    typeof snap.sink === "object" && snap.sink?.type === "sonos"
      ? snap.sink
      : "local";

  usePlayer.setState({
    queue: snap.queue,
    currentIndex: snap.currentIndex,
    isPlaying: snap.isPlaying === true,
    currentTime: typeof snap.currentTime === "number" ? snap.currentTime : 0,
    shuffle: snap.shuffle === true,
    repeat: snap.repeat === "one" || snap.repeat === "all" ? snap.repeat : "none",
    sink,
  });

  if (sink !== "local") {
    restoredSonosTrackId = snap.queue[snap.currentIndex]?.id ?? null;
  }
  return true;
}

function isReload(): boolean {
  const [nav] = performance.getEntriesByType(
    "navigation",
  ) as PerformanceNavigationTiming[];
  return nav?.type === "reload";
}

/**
 * Boot-time entry point: restore after a reload, and arrange for the next
 * one. Must run before React renders.
 */
export function initPlayerSnapshot(): void {
  if (isReload()) {
    restorePlayerSnapshot();
  } else {
    try {
      sessionStorage.removeItem(SNAPSHOT_KEY);
    } catch {
      // Unreadable storage has nothing to restore either.
    }
  }

  // pagehide, not beforeunload: it also fires on mobile, and listening for
  // it doesn't opt the page out of the back/forward cache.
  window.addEventListener("pagehide", () => {
    // Logging out leaves the queue in memory. Don't carry it into the next
    // user's session.
    if (getAccessToken()) savePlayerSnapshot();
  });
}
