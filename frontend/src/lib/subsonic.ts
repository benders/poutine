import { md5 } from "js-md5";
import { attemptRefresh, getSubsonicCreds, clearTokens } from "./api.js";
import { APP_VERSION } from "../version.js";

const SUBSONIC_VERSION = "1.16.1";
// SPA release version rides on `c=` (Subsonic reserves `v=` for protocol
// version), so Activity History can show the real build instead of "1.16.1".
const CLIENT = `poutine/${APP_VERSION}`;

// Subsonic/OpenSubsonic credential-related error codes. Code 50 (not authorized
// for operation) is authorization, not authentication, and must NOT redirect.
// Code 10 (required parameter missing) lands here when the SPA's stored creds
// were cleared/never set — treat as "not logged in".
const AUTH_ERROR_CODES = new Set<number>([10, 40, 41, 42, 43, 44]);

export function isAuthErrorCode(code: unknown): boolean {
  return typeof code === "number" && AUTH_ERROR_CODES.has(code);
}

// Centralizes the "stored creds are no good, send the user back to /login"
// path. Idempotent: calling it from the /login page is a no-op so we don't
// thrash on auth-error toasts during login itself.
function redirectToLogin(): void {
  clearTokens();
  if (window.location.pathname !== "/login") {
    window.location.replace("/login");
  }
}

/**
 * Build the Subsonic u+t+s auth params for one request.
 * Salt is fresh per call so the URL/request can't be replayed at scale.
 * Returns null when the user isn't logged in.
 */
function authParams(): URLSearchParams | null {
  return authParamsWithSalt(freshSalt());
}

function freshSalt(): string {
  const saltBytes = new Uint8Array(8);
  crypto.getRandomValues(saltBytes);
  return Array.from(saltBytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function authParamsWithSalt(salt: string): URLSearchParams | null {
  const creds = getSubsonicCreds();
  if (!creds) return null;
  const token = md5(creds.password + salt);
  return new URLSearchParams({
    u: creds.username,
    t: token,
    s: salt,
    v: SUBSONIC_VERSION,
    c: CLIENT,
  });
}

// Stable per-session salt for cover-art URLs. Reusing a salt is acceptable
// here: if it were fresh per call, every render would produce a new <img src>
// and the browser would re-fetch getCoverArt in a tight loop. A stable URL
// also lets the HTTP cache do its job. (#112)
const ART_SALT = freshSalt();

// ── Types ─────────────────────────────────────────────────────────────────────

export interface SubsonicArtist {
  id: string;
  name: string;
  albumCount: number;
  coverArt?: string;
  shareId?: string;
  /** ISO 8601 timestamp; absent if the requesting user has not starred this. */
  starred?: string;
}

export interface SubsonicAlbum {
  id: string;
  name: string;
  artist: string;
  artistId: string;
  coverArt?: string;
  songCount: number;
  year?: number;
  genre?: string;
  shareId?: string;
  starred?: string;
  /** OpenSubsonic `created` — ISO 8601 timestamp of when the album was
   * first added to the source hub. Drives the "Recently Added" sort (#148). */
  created?: string;
  /** Per-user play count across the federated catalog (#197). */
  playCount?: number;
  /** ISO 8601 timestamp of this user's most recent play (#197). */
  played?: string;
}

export interface SubsonicSong {
  id: string;
  title: string;
  album: string;
  albumId: string;
  artist: string;
  artistId: string;
  /** Album-level (release-group) artist; may differ from track artist on
   * compilations or "feat." tracks. (#138) */
  albumArtist?: string;
  albumArtistId?: string;
  track?: number;
  discNumber?: number;
  /** Duration in milliseconds (converted from Subsonic's seconds) */
  durationMs: number;
  coverArt?: string;
  genre?: string;
  bitRate?: number;
  suffix?: string;
  sourceInstance?: string;
  // Additional metadata for debugging (Issue #42)
  year?: number;
  contentType?: string;
  size?: number;
  path?: string;
  channelCount?: number;
  samplingRate?: number;
  bitDepth?: number;
  sortName?: string;
  musicBrainzId?: string;
  comment?: string;
  bpm?: number;
  starred?: string;
  /** Per-user play count from `play_events` (#197); absent when never played. */
  playCount?: number;
  /** ISO 8601 timestamp of the most recent play (#197). */
  played?: string;
}

export interface SubsonicArtistDetail extends SubsonicArtist {
  album: SubsonicAlbum[];
}

export interface SubsonicAlbumDetail extends SubsonicAlbum {
  songs: SubsonicSong[];
}

export interface SubsonicSearchResults {
  artists: SubsonicArtist[];
  albums: SubsonicAlbum[];
  songs: SubsonicSong[];
}

export class SubsonicError extends Error {
  code: number;
  constructor(message: string, code = 0) {
    super(message);
    this.name = "SubsonicError";
    this.code = code;
  }
}

// ── Raw API types (internal) ──────────────────────────────────────────────────

interface RawArtist {
  id: string;
  name: string;
  albumCount?: number;
  coverArt?: string;
  shareId?: string;
  starred?: string;
}

interface RawAlbum {
  id: string;
  name: string;
  artist?: string;
  artistId?: string;
  coverArt?: string;
  songCount?: number;
  year?: number;
  genre?: string;
  song?: RawSong[];
  shareId?: string;
  starred?: string;
  created?: string;
  playCount?: number;
  played?: string;
}

interface RawSong {
  id: string;
  title: string;
  album?: string;
  albumId?: string;
  artist?: string;
  artistId?: string;
  albumArtist?: string;
  albumArtistId?: string;
  track?: number;
  discNumber?: number;
  duration?: number;
  coverArt?: string;
  genre?: string;
  bitRate?: number;
  suffix?: string;
  sourceInstance?: string;
  // Additional metadata for debugging (Issue #42)
  year?: number;
  contentType?: string;
  size?: number;
  path?: string;
  channelCount?: number;
  samplingRate?: number;
  bitDepth?: number;
  sortName?: string;
  musicBrainzId?: string;
  comment?: string;
  bpm?: number;
  starred?: string;
  playCount?: number;
  played?: string;
}

// ── Parsers ───────────────────────────────────────────────────────────────────

function parseAlbum(raw: RawAlbum): SubsonicAlbum {
  return {
    id: raw.id,
    name: raw.name,
    artist: raw.artist ?? "",
    artistId: raw.artistId ?? "",
    coverArt: raw.coverArt,
    songCount: raw.songCount ?? 0,
    year: raw.year,
    genre: raw.genre,
    shareId: raw.shareId,
    starred: raw.starred,
    created: raw.created,
    playCount: raw.playCount,
    played: raw.played,
  };
}

function parseSong(raw: RawSong): SubsonicSong {
  return {
    id: raw.id,
    title: raw.title,
    album: raw.album ?? "",
    albumId: raw.albumId ?? "",
    artist: raw.artist ?? "",
    artistId: raw.artistId ?? "",
    albumArtist: raw.albumArtist,
    albumArtistId: raw.albumArtistId,
    track: raw.track,
    discNumber: raw.discNumber,
    durationMs: (raw.duration ?? 0) * 1000,
    coverArt: raw.coverArt,
    genre: raw.genre,
    bitRate: raw.bitRate,
    suffix: raw.suffix,
    sourceInstance: raw.sourceInstance,
    // Additional metadata for debugging (Issue #42)
    year: raw.year,
    contentType: raw.contentType,
    size: raw.size,
    path: raw.path,
    channelCount: raw.channelCount,
    samplingRate: raw.samplingRate,
    bitDepth: raw.bitDepth,
    sortName: raw.sortName,
    musicBrainzId: raw.musicBrainzId,
    comment: raw.comment,
    bpm: raw.bpm,
    starred: raw.starred,
    playCount: raw.playCount,
    played: raw.played,
  };
}

// ── Base fetch ────────────────────────────────────────────────────────────────

async function subsonicFetch<T>(
  endpoint: string,
  extra?: Record<string, string>,
  retry = true,
): Promise<T> {
  // The stored secret expires; the refresh cookie buys a new one.
  const renewed = async () => retry && Boolean(await attemptRefresh());

  const params = authParams();
  if (!params) {
    // No stored Subsonic creds — typically the upgrade path from a
    // pre-#106 install where the JWT survived but `subsonicUser`/`subsonicPass`
    // were never written. Redirect to /login same as a 40/41/etc. response.
    redirectToLogin();
    throw new SubsonicError("Not authenticated", 10);
  }
  params.set("f", "json");
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      params.set(k, v);
    }
  }

  const res = await fetch(`/rest/${endpoint}?${params}`);
  if (!res.ok) {
    if (res.status === 401) {
      if (await renewed()) return subsonicFetch<T>(endpoint, extra, false);
      redirectToLogin();
    }
    throw new SubsonicError(res.statusText);
  }

  const data = await res.json();
  const sr = data["subsonic-response"];
  if (sr.status !== "ok") {
    if (isAuthErrorCode(sr.error?.code)) {
      if (await renewed()) return subsonicFetch<T>(endpoint, extra, false);
      redirectToLogin();
    }
    throw new SubsonicError(
      sr.error?.message ?? "Unknown error",
      sr.error?.code ?? 0,
    );
  }
  return sr as T;
}

// ── API functions ─────────────────────────────────────────────────────────────

export interface SubsonicMusicFolder {
  id: number;
  name: string;
}

export async function getMusicFolders(): Promise<SubsonicMusicFolder[]> {
  const sr = await subsonicFetch<{
    musicFolders: { musicFolder?: SubsonicMusicFolder[] };
  }>("getMusicFolders");
  return sr.musicFolders.musicFolder ?? [];
}

export async function getAlbumList2(params?: {
  type?: string;
  size?: number;
  musicFolderId?: number;
}): Promise<SubsonicAlbum[]> {
  const type = params?.type ?? "alphabeticalByName";
  const pageSize = Math.min(params?.size ?? 500, 500);
  const all: RawAlbum[] = [];
  let offset = 0;
  // Random doesn't paginate meaningfully — server returns a fresh shuffle per
  // call, so paging would just produce duplicates. One page is enough.
  const single = type === "random";
  // Subsonic caps getAlbumList2 at 500 per call; page until a short page returns.
  for (;;) {
    const extra: Record<string, string> = {
      type,
      size: String(pageSize),
      offset: String(offset),
    };
    if (params?.musicFolderId !== undefined) extra.musicFolderId = String(params.musicFolderId);
    const sr = await subsonicFetch<{ albumList2: { album?: RawAlbum[] } }>(
      "getAlbumList2",
      extra,
    );
    const page = sr.albumList2.album ?? [];
    all.push(...page);
    if (single || page.length < pageSize) break;
    offset += pageSize;
  }
  return all.map(parseAlbum);
}

export async function getArtists(): Promise<SubsonicArtist[]> {
  const sr = await subsonicFetch<{
    artists: { index: Array<{ artist?: RawArtist[] }> };
  }>("getArtists");
  const artists: SubsonicArtist[] = [];
  for (const idx of sr.artists.index) {
    for (const a of idx.artist ?? []) {
      artists.push({
        id: a.id,
        name: a.name,
        albumCount: a.albumCount ?? 0,
        coverArt: a.coverArt,
        starred: a.starred,
      });
    }
  }
  return artists;
}

export async function getArtist(id: string): Promise<SubsonicArtistDetail> {
  const sr = await subsonicFetch<{
    artist: RawArtist & { album?: RawAlbum[] };
  }>("getArtist", { id });
  const raw = sr.artist;
  return {
    id: raw.id,
    name: raw.name,
    albumCount: raw.albumCount ?? raw.album?.length ?? 0,
    coverArt: raw.coverArt,
    shareId: raw.shareId,
    starred: raw.starred,
    album: (raw.album ?? []).map(parseAlbum),
  };
}

export async function getAlbum(id: string): Promise<SubsonicAlbumDetail> {
  const sr = await subsonicFetch<{ album: RawAlbum }>("getAlbum", { id });
  const raw = sr.album;
  return {
    ...parseAlbum(raw),
    songs: (raw.song ?? []).map(parseSong),
  };
}

export interface SearchRange {
  count: number;
  offset?: number;
}

/** Page through one or more result types; a type left out of `page` is not searched. */
export async function search3(
  query: string,
  page: { artists?: SearchRange; albums?: SearchRange; songs?: SearchRange },
): Promise<SubsonicSearchResults> {
  const sr = await subsonicFetch<{
    searchResult3: {
      artist?: RawArtist[];
      album?: RawAlbum[];
      song?: RawSong[];
    };
  }>("search3", {
    query,
    artistCount: String(page.artists?.count ?? 0),
    artistOffset: String(page.artists?.offset ?? 0),
    albumCount: String(page.albums?.count ?? 0),
    albumOffset: String(page.albums?.offset ?? 0),
    songCount: String(page.songs?.count ?? 0),
    songOffset: String(page.songs?.offset ?? 0),
  });
  const r = sr.searchResult3;
  return {
    artists: (r.artist ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      albumCount: a.albumCount ?? 0,
      coverArt: a.coverArt,
      starred: a.starred,
    })),
    albums: (r.album ?? []).map(parseAlbum),
    songs: (r.song ?? []).map(parseSong),
  };
}

// ── Stars (issue #104) ────────────────────────────────────────────────────────

export interface SubsonicStarred {
  artists: SubsonicArtist[];
  albums: SubsonicAlbum[];
  songs: SubsonicSong[];
}

export async function star(target: { id: string }): Promise<void> {
  await subsonicFetch<unknown>("star", { id: target.id });
}

export async function unstar(target: { id: string }): Promise<void> {
  await subsonicFetch<unknown>("unstar", { id: target.id });
}

// Report a play to the hub (#197). `submission=true` records a play once the
// listener crosses the scrobble threshold; the hub attributes it to the logged-
// in user and the track's source instance. Best-effort — failures are swallowed
// by the caller so a flaky scrobble never disrupts playback.
export async function scrobble(
  id: string,
  submission = true,
): Promise<void> {
  await subsonicFetch<unknown>("scrobble", {
    id,
    submission: String(submission),
  });
}

/**
 * Last.fm-style scrobble threshold (#197): a play counts once the listener has
 * heard at least half the track, capped at 4 minutes. Falls back to the 4-min
 * cap when the track length is unknown. Shared by the local <audio> and Sonos
 * playback paths so both surfaces count plays on identical rules.
 */
export function scrobbleThresholdSec(trackLenSec: number): number {
  return trackLenSec > 0 ? Math.min(trackLenSec / 2, 240) : 240;
}

export async function getStarred2(): Promise<SubsonicStarred> {
  const sr = await subsonicFetch<{
    starred2: {
      artist?: RawArtist[];
      album?: RawAlbum[];
      song?: RawSong[];
    };
  }>("getStarred2");
  const r = sr.starred2;
  return {
    artists: (r.artist ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      albumCount: a.albumCount ?? 0,
      coverArt: a.coverArt,
      starred: a.starred,
    })),
    albums: (r.album ?? []).map(parseAlbum),
    songs: (r.song ?? []).map(parseSong),
  };
}

// ── URL helpers ───────────────────────────────────────────────────────────────

// Single place that defines what format/bitrate the SPA asks the hub to serve.
// PlayerBar renders these same values as the "actually streamed" metadata, so
// changing the defaults here also changes what the user sees in the player.
export const STREAM_FORMAT = "opus";
export const STREAM_MAX_BITRATE = 320;

export interface EffectiveStream {
  format: string;
  bitRate: number;
  bitRateIsCap: boolean; // true when we only know the ceiling (transcoded)
}

// Mirrors the hub's stream-params.applyTranscodeRule so the player UI can
// predict whether the server will transcode without waiting for the response.
const LOSSY_SOURCE_FORMATS = new Set(["mp3", "opus", "aac", "ogg", "m4a"]);

export function effectiveStream(
  source: { suffix?: string | null; bitRate?: number | null },
  format: string = STREAM_FORMAT,
  maxBitRate: number = STREAM_MAX_BITRATE,
): EffectiveStream {
  const sourceFormat = source.suffix?.toLowerCase() ?? null;
  const sourceBitRate = source.bitRate ?? null;
  if (!sourceFormat) {
    return { format, bitRate: maxBitRate, bitRateIsCap: true };
  }
  const sameFormat = sourceFormat === format.toLowerCase();
  const lossyPassthrough =
    LOSSY_SOURCE_FORMATS.has(sourceFormat) &&
    (sourceBitRate ?? Infinity) <= maxBitRate;
  if (sameFormat || lossyPassthrough) {
    // Server serves raw bytes.
    return {
      format: sourceFormat,
      bitRate: sourceBitRate ?? maxBitRate,
      bitRateIsCap: sourceBitRate == null,
    };
  }
  // Lossless source transcoded to target format (or source bitrate > cap).
  return { format, bitRate: maxBitRate, bitRateIsCap: true };
}

export interface StreamUrlOptions {
  format?: string;
  maxBitRate?: number;
  /** Seconds into the track to start streaming. Subsonic `timeOffset`. */
  timeOffset?: number;
}

export function streamUrl(
  songId: string,
  options: StreamUrlOptions = {},
): string | null {
  const { format = STREAM_FORMAT, maxBitRate = STREAM_MAX_BITRATE, timeOffset } = options;
  const params = authParams();
  if (!params) return null;
  params.set("id", songId);
  params.set("format", format);
  params.set("maxBitRate", String(maxBitRate));
  if (timeOffset !== undefined && timeOffset > 0) {
    params.set("timeOffset", String(Math.floor(timeOffset)));
  }
  return `/rest/stream?${params}`;
}

/**
 * URL for /rest/download (#35) — original file bytes, no transcoding, served
 * with Content-Disposition: attachment. Accepts a track id (`t…`) for a single
 * file or an album id (`al…`) for a ZIP of the whole album.
 */
export function downloadUrl(id: string): string | null {
  const params = authParams();
  if (!params) return null;
  params.set("id", id);
  return `/rest/download?${params}`;
}

export function artUrl(coverArtId: string, size?: number): string | null {
  // Everything routes through getCoverArt — including absolute fanart.tv /
  // Last.fm URLs. The hub fetches and caches external art behind an SSRF
  // allowlist, so local (fanart-URL) and peer (encoded-id) art follow the
  // same proxied path rather than the browser hitting third parties directly.
  const params = authParamsWithSalt(ART_SALT);
  if (!params) return null;
  params.set("id", coverArtId);
  if (size) params.set("size", String(size));
  return `/rest/getCoverArt?${params}`;
}
