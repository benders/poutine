import { sendSubsonicOk, encodeId } from "../subsonic-response.js";
import { normalizeName } from "../../library/normalize.js";
import { BEST_SOURCE_INSTANCE_SUBQUERY } from "../../db/queries/subsonic-queries.js";
import type { ArtistRow, ReleaseGroupRow, TrackRow, SubsonicRouteContext } from "./types.js";
import {
  audioSourceFields,
  buildSong,
  annotateStarred,
  annotatePlays,
  buildAlbum,
} from "./builders.js";

/** Bounds the generated SQL; nobody narrows a search with an eleventh word. */
const MAX_WORDS = 10;

interface SearchTarget {
  /** Subsonic id prefix, accepted (and stripped) on a pasted id. */
  prefix: string;
  /** FROM clause of the matching stage: only what matching needs. */
  from: string;
  id: string;
  /** Display name, for queries that normalize to nothing (`!!!`). */
  name: string;
  /** Normalized name: drives ranking and order. */
  normalized: string;
  /** Other normalized columns a word may match in. */
  related: string[];
  mbid: string;
  /** Unified ids whose source carries `@raw` as its remote_id (share IDs). */
  byRemoteId: string;
  /** Detail SELECT over `page`, the matched rows. */
  details: string;
}

const ARTISTS: SearchTarget = {
  prefix: "ar",
  from: "unified_artists ua",
  id: "ua.id",
  name: "ua.name",
  normalized: "ua.name_normalized",
  related: [],
  mbid: "ua.musicbrainz_id",
  byRemoteId: `SELECT uas.unified_artist_id
    FROM instance_artists iar
    JOIN unified_artist_sources uas ON uas.instance_artist_id = iar.id
    WHERE iar.remote_id = @raw`,
  details: `SELECT ua.id, ua.name, ua.image_url,
      (SELECT COUNT(*) FROM unified_release_groups urg
       WHERE urg.artist_id = ua.id) AS albumCount
    FROM page JOIN unified_artists ua ON ua.id = page.id`,
};

const ALBUMS: SearchTarget = {
  prefix: "al",
  from: `unified_release_groups urg
    JOIN unified_artists ua ON ua.id = urg.artist_id`,
  id: "urg.id",
  name: "urg.name",
  normalized: "urg.name_normalized",
  related: ["ua.name_normalized"],
  mbid: "urg.musicbrainz_id",
  byRemoteId: `SELECT ur.release_group_id
    FROM instance_albums ial
    JOIN unified_release_sources urs ON urs.instance_album_id = ial.id
    JOIN unified_releases ur ON ur.id = urs.unified_release_id
    WHERE ial.remote_id = @raw`,
  details: `SELECT urg.id, urg.name, urg.artist_id, ua.name AS artist_name,
      urg.year, urg.genre, urg.image_url, urg.created_at,
      (SELECT COUNT(*) FROM unified_tracks ut
       JOIN unified_releases ur ON ur.id = ut.release_id
       WHERE ur.release_group_id = urg.id) AS songCount
    FROM page
    JOIN unified_release_groups urg ON urg.id = page.id
    JOIN unified_artists ua ON ua.id = urg.artist_id`,
};

const bestSource = (column: string) =>
  `(SELECT ts.${column} FROM track_sources ts WHERE ts.unified_track_id = ut.id
    ORDER BY COALESCE(ts.bitrate, 0) DESC LIMIT 1) AS ${column}`;

const SONG_JOINS = `
    JOIN unified_artists ua ON ua.id = ut.artist_id
    JOIN unified_releases ur ON ur.id = ut.release_id
    JOIN unified_release_groups urg ON urg.id = ur.release_group_id
    JOIN unified_artists ua2 ON ua2.id = urg.artist_id`;

const SONGS: SearchTarget = {
  prefix: "t",
  from: `unified_tracks ut ${SONG_JOINS}`,
  id: "ut.id",
  name: "ut.title",
  normalized: "ut.title_normalized",
  related: ["ua.name_normalized", "urg.name_normalized", "ua2.name_normalized"],
  mbid: "ut.musicbrainz_id",
  byRemoteId: `SELECT ts.unified_track_id
    FROM instance_tracks it
    JOIN track_sources ts ON ts.instance_track_id = it.id
    WHERE it.remote_id = @raw`,
  details: `SELECT
      ut.id, ut.title, ut.track_number, ut.disc_number,
      ut.duration_ms, ut.genre, ut.musicbrainz_id,
      ut.artist_id, ua.name AS artist_name,
      urg.id AS rg_id, urg.name AS rg_name,
      urg.year AS rg_year, urg.image_url AS rg_image_url,
      urg.artist_id AS rg_artist_id, ua2.name AS rg_artist_name,
      ${bestSource("format")}, ${bestSource("bitrate")}, ${bestSource("size")},
      ${audioSourceFields("ut.id")}
      ${BEST_SOURCE_INSTANCE_SUBQUERY.replace("?", "ut.id")} AS instance_name
    FROM page JOIN unified_tracks ut ON ut.id = page.id ${SONG_JOINS}`,
};

interface SearchStatement {
  sql: string;
  params: Record<string, string>;
}

/**
 * Build the search3 statement for one result type (#326). `@count` and
 * `@offset` are left for the caller to bind.
 *
 * Matching runs first, on names only, and yields one page of ids; the costly
 * per-row details are then read for that page alone. better-sqlite3 blocks the
 * event loop, so this cost must not grow with the number of matches.
 */
function buildSearch(target: SearchTarget, query: string): SearchStatement {
  const raw = query.trim();
  // `""` is how several Subsonic clients ask for the whole library (offline
  // sync); `*` always listed everything here too.
  if (raw === "" || raw === '""' || raw === "*") return assemble(target, "0", "1", {});

  const params: Record<string, string> = {
    raw,
    bareId: raw.startsWith(target.prefix) ? raw.slice(target.prefix.length) : raw,
  };

  let words = [...new Set(normalizeName(raw).split(" ").filter(Boolean))];
  // Stored names have a leading "The" stripped, so requiring the word would
  // hide The Beatles from "abbey road the beatles".
  if (words.length > 1) words = words.filter((w) => w !== "the");
  words = words.slice(0, MAX_WORDS);
  words.forEach((word, i) => (params[`w${i}`] = word));

  // A query that normalizes to nothing (`!!!`, "the") has no words to match,
  // and must not match everything: compare it with the name as displayed.
  const own = words.length > 0 ? target.normalized : `lower(${target.name})`;
  params.phrase = words.length > 0 ? normalizeName(raw) : raw.toLowerCase();

  // instr, not LIKE: `%` and `_` in a query are ordinary characters.
  const allWords = (columns: string[]) =>
    words
      .map((_, i) => `(${columns.map((c) => `instr(${c}, @w${i}) > 0`).join(" OR ")})`)
      .join(" AND ") || `instr(${own}, @phrase) > 0`;

  const idHit = `${target.id} IN (SELECT id FROM id_hits)`;
  const rank = `CASE
      WHEN ${idHit} OR ${own} = @phrase THEN 0
      WHEN instr(${own}, @phrase) = 1 THEN 1
      WHEN instr(${own}, ' ' || @phrase) > 0 THEN 2
      WHEN instr(${own}, @phrase) > 0 THEN 3
      WHEN ${allWords([own])} THEN 4
      ELSE 5 END`;
  const match = `${idHit} OR (${allWords([own, ...target.related])})`;
  const table = target.from.trimStart().split(/\s/)[0];
  const [alias] = target.id.split(".");
  const idHits = `id_hits (id) AS MATERIALIZED (
      SELECT ${target.id} FROM ${table} ${alias}
      WHERE ${target.id} IN (@raw, @bareId) OR ${target.mbid} IN (@raw, @bareId)
      UNION ${target.byRemoteId}
    ),`;
  return assemble(target, rank, match, params, idHits);
}

function assemble(
  target: SearchTarget,
  rank: string,
  match: string,
  params: Record<string, string>,
  ctes = "",
): SearchStatement {
  // The id tie-break makes offset paging exact: equal names are common.
  return {
    sql: `WITH ${ctes} page AS MATERIALIZED (
      SELECT ${target.id} AS id, ${target.normalized} AS sort_name, ${rank} AS rank
      FROM ${target.from}
      WHERE ${match}
      ORDER BY rank, sort_name, ${target.id}
      LIMIT @count OFFSET @offset
    )
    ${target.details}
    ORDER BY page.rank, page.sort_name, page.id`,
    params,
  };
}

export function registerSearch(ctx: SubsonicRouteContext): void {
  const { app, route } = ctx;

  // ── search3 ─────────────────────────────────────────────────────────────────

  route("/search3", async (request, reply) => {
    const q = request.query as Record<string, string>;

    const search = (
      target: SearchTarget,
      count: string | undefined,
      offset: string | undefined,
    ): unknown[] => {
      const limit = parseInt(count ?? "20", 10);
      if (limit === 0) return [];
      const { sql, params } = buildSearch(target, q.query ?? "");
      return app.db
        .prepare(sql)
        .all({ ...params, count: limit, offset: parseInt(offset ?? "0", 10) });
    };

    const artists = search(ARTISTS, q.artistCount, q.artistOffset) as ArtistRow[];
    const albums = search(ALBUMS, q.albumCount, q.albumOffset) as ReleaseGroupRow[];
    const songs = search(SONGS, q.songCount, q.songOffset) as TrackRow[];

    const builtArtists = artists.map((a) => ({
      id: encodeId("ar", a.id),
      name: a.name,
      albumCount: a.albumCount,
      coverArt: a.image_url ?? undefined,
    }));
    const builtAlbums = albums.map(buildAlbum);
    const builtSongs = songs.map(buildSong);
    annotateStarred(app.db, request.subsonicUser?.id, "artist", "ar", builtArtists);
    annotateStarred(app.db, request.subsonicUser?.id, "album", "al", builtAlbums);
    annotateStarred(app.db, request.subsonicUser?.id, "track", "t", builtSongs);
    annotatePlays(app.playEvents, request.subsonicUser?.id, "album", "al", builtAlbums);
    annotatePlays(app.playEvents, request.subsonicUser?.id, "track", "t", builtSongs);
    sendSubsonicOk(reply, q, {
      searchResult3: {
        artist: builtArtists,
        album: builtAlbums,
        song: builtSongs,
      },
    });
  });
}
