import type { KeyboardEvent, ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { search3, artUrl } from "@/lib/subsonic";
import type {
  SubsonicAlbum,
  SubsonicArtist,
  SubsonicSearchResults,
  SubsonicSong,
} from "@/lib/subsonic";
import { usePlayer } from "@/stores/player";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/format";
import { focusSiblingResult } from "@/lib/search-focus";
import { parseSearch, searchPath, SEARCH_TYPES } from "@/lib/search-url";
import type { SearchType } from "@/lib/search-url";
import { useHistoryScrollRestoration } from "@/lib/useScrollRestoration";
import { Play, Pause, Disc, User, Music } from "lucide-react";
import { ErrorMessage } from "@/components/ui/ErrorMessage";

const PREVIEW = { artists: 5, albums: 10, songs: 10 };
const PAGE_SIZE = 50;
// Outlive the 5-minute default, so Back after listening to an album still
// returns every loaded page rather than refetching the first.
const GC_TIME = 30 * 60_000;

const TYPE_LABELS: Record<SearchType, string> = {
  all: "All",
  artists: "Artists",
  albums: "Albums",
  tracks: "Tracks",
};

/** Results for the current `/search` URL. The input is SearchBox, in the top bar (#326). */
export function SearchPage() {
  const [params] = useSearchParams();
  const { q, type } = parseSearch(params);

  if (!q) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-bold text-text-primary">Search</h1>
        <p className="text-text-muted text-center py-16">
          Find artists, albums, and tracks. Press / on any page to start.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold text-text-primary break-words">
        Results for “{q}”
      </h1>
      <nav aria-label="Result type" className="flex flex-wrap gap-2">
        {SEARCH_TYPES.map((t) => (
          <Link
            key={t}
            to={searchPath(q, t)}
            aria-current={t === type ? "page" : undefined}
            className={cn(
              "px-3 py-1.5 rounded-full text-sm transition-colors",
              t === type
                ? "bg-accent-muted text-accent"
                : "bg-surface text-text-secondary hover:bg-surface-hover hover:text-text-primary",
            )}
          >
            {TYPE_LABELS[t]}
          </Link>
        ))}
      </nav>
      {type === "all" ? (
        <Overview q={q} />
      ) : (
        // Keyed: results of another type are no placeholder for this one.
        <SingleType key={type} q={q} type={type} />
      )}
    </div>
  );
}

function Overview({ q }: { q: string }) {
  const { data, error, isPlaceholderData, refetch } = useQuery({
    queryKey: ["search", q, "all"],
    // One more than shown, to know whether there is more to show.
    queryFn: () =>
      search3(q, {
        artists: { count: PREVIEW.artists + 1 },
        albums: { count: PREVIEW.albums + 1 },
        songs: { count: PREVIEW.songs + 1 },
      }),
    placeholderData: keepPreviousData,
    gcTime: GC_TIME,
    retry: false,
  });

  return (
    <Results q={q} data={data} error={error} stale={isPlaceholderData} onRetry={refetch}>
      {data && (
        <>
          <Section q={q} type="artists" icon={User} total={data.artists.length} shown={PREVIEW.artists}>
            <ArtistRows artists={data.artists.slice(0, PREVIEW.artists)} />
          </Section>
          <Section q={q} type="albums" icon={Disc} total={data.albums.length} shown={PREVIEW.albums}>
            <AlbumRows albums={data.albums.slice(0, PREVIEW.albums)} />
          </Section>
          <Section q={q} type="tracks" icon={Music} total={data.songs.length} shown={PREVIEW.songs}>
            <TrackRows songs={data.songs.slice(0, PREVIEW.songs)} />
          </Section>
        </>
      )}
    </Results>
  );
}

function SingleType({ q, type }: { q: string; type: Exclude<SearchType, "all"> }) {
  const field = type === "tracks" ? "songs" : type;
  const query = useInfiniteQuery({
    queryKey: ["search", q, type],
    queryFn: ({ pageParam }) =>
      search3(q, { [field]: { count: PAGE_SIZE + 1, offset: pageParam } }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) =>
      last[field].length > PAGE_SIZE ? pages.length * PAGE_SIZE : undefined,
    placeholderData: keepPreviousData,
    gcTime: GC_TIME,
    retry: false,
  });
  const pages = query.data?.pages;
  const data = pages && {
    artists: pages.flatMap((p) => p.artists.slice(0, PAGE_SIZE)),
    albums: pages.flatMap((p) => p.albums.slice(0, PAGE_SIZE)),
    songs: pages.flatMap((p) => p.songs.slice(0, PAGE_SIZE)),
  };

  return (
    <Results
      q={q}
      data={data}
      // A failed "Show more" is reported at the button, where the user is.
      error={query.isFetchNextPageError ? null : query.error}
      stale={query.isPlaceholderData}
      onRetry={query.refetch}
    >
      {data && (
        <div>
          <ArtistRows artists={data.artists} />
          <AlbumRows albums={data.albums} />
          <TrackRows songs={data.songs} />
        </div>
      )}
      {query.hasNextPage && !query.isPlaceholderData && (
        <div className="text-center space-y-3">
          {query.isFetchNextPageError && <ErrorMessage error={query.error} />}
          <button
            type="button"
            onClick={() => query.fetchNextPage()}
            disabled={query.isFetchingNextPage}
            className={BUTTON}
          >
            {query.isFetchingNextPage ? "Loading..." : "Show more"}
          </button>
        </div>
      )}
    </Results>
  );
}

/** Loading, error, and empty states shared by both views, plus scroll position. */
function Results({
  q,
  data,
  error,
  stale,
  onRetry,
  children,
}: {
  q: string;
  data: SubsonicSearchResults | undefined;
  error: unknown;
  /** `data` belongs to the previous query while this one loads. */
  stale: boolean;
  onRetry: () => void;
  children: ReactNode;
}) {
  const loading = !error && (!data || stale);
  useHistoryScrollRestoration(!!data && !stale);

  const count = data ? data.artists.length + data.albums.length + data.songs.length : 0;
  const empty = !loading && !error && count === 0;

  return (
    <>
      <p role="status" className="sr-only">
        {loading ? "Searching…" : empty ? `No results for “${q}”` : error ? "" : "Results loaded"}
      </p>
      {error ? (
        <div className="space-y-3">
          <ErrorMessage error={error} />
          <button type="button" onClick={() => onRetry()} className={BUTTON}>
            Try again
          </button>
        </div>
      ) : null}
      {loading && count === 0 && (
        <p className="text-text-muted text-center py-16">Searching…</p>
      )}
      {empty && (
        <div className="text-text-muted text-center py-16">
          <p>No results for “{q}”.</p>
          <p className="text-sm mt-1">Check the spelling, or try fewer words.</p>
        </div>
      )}
      {count > 0 && (
        <div
          aria-busy={stale}
          className={cn("space-y-8 transition-opacity", stale && "opacity-50")}
        >
          {children}
        </div>
      )}
    </>
  );
}

function Section({
  q,
  type,
  icon: Icon,
  total,
  shown,
  children,
}: {
  q: string;
  type: Exclude<SearchType, "all">;
  icon: typeof User;
  total: number;
  shown: number;
  children: ReactNode;
}) {
  if (total === 0) return null;
  return (
    <section>
      <div className="flex items-baseline justify-between mb-3">
        <h2 className="text-lg font-semibold text-text-primary flex items-center gap-2">
          <Icon className="w-5 h-5 text-text-muted" />
          {TYPE_LABELS[type]}
        </h2>
        {total > shown && (
          <Link
            to={searchPath(q, type)}
            className="text-sm text-text-secondary hover:text-accent transition-colors"
          >
            Show all {type}
          </Link>
        )}
      </div>
      {children}
    </section>
  );
}

function onResultKeyDown(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  e.preventDefault();
  focusSiblingResult(e.currentTarget, e.key === "ArrowDown" ? 1 : -1);
}

const ROW =
  "flex items-center gap-3 px-3 py-2.5 rounded-lg hover:bg-surface-hover transition-colors";
const BUTTON =
  "px-4 py-2 bg-surface border border-border rounded-lg text-sm text-text-secondary hover:text-text-primary hover:bg-surface-hover transition-colors cursor-pointer disabled:opacity-50";
const FOCUS = "focus-visible:outline-2 focus-visible:outline-accent";

function ArtistRows({ artists }: { artists: SubsonicArtist[] }) {
  return artists.map((artist) => (
    <Link
      key={artist.id}
      to={`/artists/${artist.id}`}
      data-search-result
      onKeyDown={onResultKeyDown}
      className={cn(ROW, FOCUS)}
    >
      <Thumb name={artist.name} coverArt={artist.coverArt} round>
        <span className="text-xs font-semibold text-white/70">{initials(artist.name)}</span>
      </Thumb>
      <div className="min-w-0">
        <p className="text-sm text-text-primary truncate">{artist.name}</p>
        <p className="text-xs text-text-muted">
          {artist.albumCount} {artist.albumCount === 1 ? "album" : "albums"}
        </p>
      </div>
    </Link>
  ));
}

function AlbumRows({ albums }: { albums: SubsonicAlbum[] }) {
  return albums.map((album) => (
    <Link
      key={album.id}
      to={`/albums/${album.id}`}
      data-search-result
      onKeyDown={onResultKeyDown}
      className={cn(ROW, FOCUS)}
    >
      <Thumb name={album.name} coverArt={album.coverArt}>
        <Disc className="w-5 h-5 text-white/30" />
      </Thumb>
      <div className="min-w-0">
        <p className="text-sm text-text-primary truncate">{album.name}</p>
        <p className="text-xs text-text-muted truncate">
          {album.artist}
          {album.year ? ` · ${album.year}` : ""}
        </p>
      </div>
    </Link>
  ));
}

function TrackRows({ songs }: { songs: SubsonicSong[] }) {
  const { playTrack, queue, currentIndex, isPlaying } = usePlayer();
  const currentTrackId = currentIndex >= 0 ? queue[currentIndex]?.id : undefined;

  return songs.map((song) => {
    const isCurrent = song.id === currentTrackId;
    const playing = isCurrent && isPlaying;
    return (
      <div key={song.id} className={ROW}>
        <button
          type="button"
          onClick={() => playTrack(song)}
          aria-label={`${playing ? "Pause" : "Play"} ${song.title}`}
          className={cn(
            "group/play w-10 h-10 rounded-md bg-surface flex items-center justify-center shrink-0 transition-colors cursor-pointer",
            isCurrent ? "text-accent" : "text-text-muted hover:text-accent",
          )}
        >
          <Play className={cn("w-4 h-4 fill-current", playing && "group-hover/play:hidden")} />
          {playing && <Pause className="w-4 h-4 fill-current hidden group-hover/play:block" />}
        </button>
        <div className="min-w-0 flex-1">
          <p className="text-sm truncate">
            <Link
              to={`/albums/${song.albumId}`}
              data-search-result
              onKeyDown={onResultKeyDown}
              className={cn("text-text-primary hover:text-accent", FOCUS)}
            >
              {song.title}
            </Link>
          </p>
          <p className="text-xs text-text-muted truncate">
            <Link to={`/artists/${song.artistId}`} className="hover:text-text-primary">
              {song.artist}
            </Link>
            {" · "}
            <Link to={`/albums/${song.albumId}`} className="hover:text-text-primary">
              {song.album}
            </Link>
          </p>
        </div>
        <span className="text-xs text-text-muted shrink-0">
          {formatDuration(song.durationMs)}
        </span>
      </div>
    );
  });
}

function Thumb({
  name,
  coverArt,
  round,
  children,
}: {
  name: string;
  coverArt: string | undefined;
  round?: boolean;
  /** Shown when there is no cover art. */
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "w-10 h-10 flex items-center justify-center shrink-0 overflow-hidden",
        round ? "rounded-full" : "rounded-md",
      )}
      style={{ backgroundColor: hashColor(name) }}
    >
      {coverArt ? (
        <img
          src={artUrl(coverArt, 80) ?? undefined}
          alt={name}
          className="w-full h-full object-cover"
          loading="lazy"
        />
      ) : (
        children
      )}
    </div>
  );
}

function hashColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  const h = Math.abs(hash) % 360;
  return `hsl(${h}, 40%, 30%)`;
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");
}
