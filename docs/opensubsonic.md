# OpenSubsonic Compatibility

Poutine implements the [OpenSubsonic API](https://opensubsonic.netlify.app/) — a superset of the Subsonic REST API — at `/rest/*`. Third-party Subsonic/OpenSubsonic clients (DSub, Symfonium, etc.) connect here.

For a forward-looking inventory of OpenSubsonic optional extensions worth adopting (Hub→Player boundary, DLNA, Sonos), see [opensubsonic-extensions-survey.md](opensubsonic-extensions-survey.md) (issue #214).

## Version claims

| Field           | Value     | Source                                       |
|-----------------|-----------|----------------------------------------------|
| `version`       | `1.16.1`  | `hub/src/routes/subsonic-response.ts`        |
| `openSubsonic`  | `true`    | Present in every response envelope           |
| `type`          | `poutine` | Server type field (OpenSubsonic extension)   |
| `serverVersion` | `APP_VERSION` | From `hub/src/version.ts` (e.g. `0.5.3`)  |

## Response formats

Both JSON (`f=json`) and XML (`f=xml`) supported. Default is XML when `f=` is omitted, per Subsonic spec — clients like Amperfy and Feishin probe without `f=` and fail to parse a JSON envelope (surfaces as an auth error).

## Auth

`/rest/*` accepts standard Subsonic credential params:

1. **`u+p`** — username + password. Supports `enc:<hex>` prefix (hex-encoded password).
2. **`u+t+s`** — username + `md5(password + salt)` + salt.

Both forms are fully supported as of 0.4.0. Earlier versions (which stored Argon2id hashes) accepted only `u+p`. There is no JWT auth on `/rest/*` — the bundled SPA also uses `u+t+s`.

### Auth-related error codes

The SPA's `subsonicFetch` (`frontend/src/lib/subsonic.ts`) clears local creds and redirects to `/login` on any **credential-related** error code. Code 50 is authorization (insufficient privilege), not authentication, and must surface as a normal error without redirecting.

| Code | Meaning                                          | SPA redirect to /login? |
|------|--------------------------------------------------|-------------------------|
| 10   | Required parameter missing                       | Yes (implies creds absent) |
| 20   | Incompatible client (must upgrade)               | No                      |
| 30   | Incompatible server (must upgrade)               | No                      |
| 40   | Wrong username or password                       | **Yes**                 |
| 41   | Token auth not supported (LDAP user)             | **Yes**                 |
| 42   | Provided auth mechanism not supported            | **Yes**                 |
| 43   | Multiple conflicting auth mechanisms             | **Yes**                 |
| 44   | Invalid API key                                  | **Yes**                 |
| 50   | User not authorized for operation                | No (authz, not authn)   |
| 60   | Trial period over                                | No                      |
| 70   | Data not found                                   | No                      |

See [authentication.md](authentication.md) for the full auth reference.

## Endpoint compatibility

All endpoints support both GET and POST, with and without the `.view` suffix (e.g. `/rest/ping` and `/rest/ping.view` are equivalent). Implementation lives in `hub/src/routes/subsonic/` (endpoint-family modules; plugin entry `index.ts`).

### System

| Endpoint                    | Status          | Notes                        |
|-----------------------------|-----------------|------------------------------|
| `ping`                      | Implemented     |                              |
| `getLicense`                | Implemented     | Always returns `valid: true` |
| `getOpenSubsonicExtensions` | Implemented     | **Unauthenticated** (spec: callable before login for capability negotiation). Returns the static `OPENSUBSONIC_EXTENSIONS` list in `subsonic-response.ts`. Currently advertises only `transcodeOffset` (v1) — `timeOffset` on transcoded streams (#109). `formPost` is intentionally NOT advertised: POST is accepted but no `x-www-form-urlencoded` body parser is registered, so params are read from the query string only. (#236) |

### Browsing

| Endpoint            | Status          | Notes                                                              |
|---------------------|-----------------|--------------------------------------------------------------------|
| `getMusicFolders`   | Implemented     | One folder per known instance (local + active peers); `id` is the stable `instances.musicfolder_id` (issue #123) |
| `getIndexes`        | Implemented     | Artist index from unified library; ignores `musicFolderId`. Excludes track-only-credit artists (no release group of their own) so the list matches the artist detail view |
| `getMusicDirectory` | NOT IMPLEMENTED |                                                                    |
| `getGenres`         | Implemented     | Aggregated from `unified_release_groups` + `unified_tracks`        |
| `getArtists`        | Implemented     | Alphabetical index from unified library; ignores `musicFolderId`. Excludes track-only-credit artists (no release group of their own) — same filter as `getIndexes` |
| `getArtist`         | Implemented     | Returns artist + album list                                        |
| `getAlbum`          | Implemented     | Returns album + track list; album ID prefix `al<uuid>`             |
| `getSong`           | Implemented     | Track ID prefix `t<uuid>`                                          |
| `getVideos`         | NOT IMPLEMENTED |                                                                    |
| `getVideoInfo`      | NOT IMPLEMENTED |                                                                    |
| `getArtistInfo`     | NOT IMPLEMENTED |                                                                    |
| `getArtistInfo2`    | Implemented     | Returns artist info with image URLs; supports `musicBrainzId`, `count`, `includeNotYetReleased` |
| `getAlbumInfo`      | NOT IMPLEMENTED |                                                                    |
| `getAlbumInfo2`     | NOT IMPLEMENTED |                                                                    |
| `getSimilarSongs`   | NOT IMPLEMENTED |                                                                    |
| `getSimilarSongs2`  | NOT IMPLEMENTED |                                                                    |
| `getTopSongs`       | NOT IMPLEMENTED |                                                                    |

### Album/song lists

| Endpoint          | Status          | Notes                                                                                          |
|-------------------|-----------------|------------------------------------------------------------------------------------------------|
| `getAlbumList`    | NOT IMPLEMENTED |                                                                                                |
| `getAlbumList2`   | Implemented     | Supports `newest`, `alphabeticalByName`, `alphabeticalByArtist`, `byYear`, `byGenre`, `random`, `starred` (per-user, issue #104), and `frequent`/`recent` (per-user play history, issue #197 — both exclude never-played albums). `highest` falls back to `newest` (no ratings). Honors standard `musicFolderId` (resolved via `instances.musicfolder_id`). **EOL alias:** `instanceId=<local\|peerId>` filters by raw instance UUID — kept for in-tree callers mid-migration; do not adopt in new code, scheduled for removal. Unknown `musicFolderId` returns an empty list. |
| `getRandomSongs`  | NOT IMPLEMENTED |                                                                                                |
| `getSongsByGenre` | NOT IMPLEMENTED |                                                                                                |
| `getNowPlaying`   | Implemented     | **Per-user by design** (#237): the caller sees only their own active players — stock Subsonic returns a server-wide list; the cross-user view is admin-only (`/api/admin/hub/activity/active`). Fed by `scrobble?submission=false` pings, one entry per (user, client), in-memory only, expiring 5 min after the last ping. Entries carry the full Song plus `username`, `minutesAgo`, `playerId`, `playerName`. |
| `getStarred`      | Implemented     | Returns the same envelope as `getStarred2` under the legacy `starred` key (issue #104).        |
| `getStarred2`     | Implemented     | Per-user starred artists/albums/songs from `user_stars`. Orphan rows (target gone after a sync) are filtered at read time (issue #104). |

### Searching

| Endpoint  | Status          | Notes                               |
|-----------|-----------------|-------------------------------------|
| `search`  | NOT IMPLEMENTED | Legacy v1 endpoint                  |
| `search2` | NOT IMPLEMENTED |                                     |
| `search3` | Implemented     | Every word (first 10) must match (substring, normalized) in the name, or for albums the album artist, or for songs the track artist, album, or album artist (#326). Ranked: ID or exact, prefix, word start, phrase, all words in the name, then via related names; ties by name then id, so offset paging is stable. Empty, `""` or `*` lists everything. Also matches internal IDs (with or without `ar`/`al`/`t` prefix), MusicBrainz IDs, and Poutine share IDs (upstream Navidrome `remote_id`; see [hub-internals.md](hub-internals.md#share-ids)) on artists, albums, and songs |

### Playlists

| Endpoint         | Status | Notes                                               |
|------------------|--------|-----------------------------------------------------|
| `getPlaylists`   | Stub   | Always returns an empty list (Phase 3+)             |
| `getPlaylist`    | Stub   | Always returns error 70 (not found) (Phase 3+)      |
| `createPlaylist` | Stub   | Always returns error 0 (not implemented) (Phase 3+) |
| `updatePlaylist` | Stub   | Always returns error 0 (not implemented) (Phase 3+) |
| `deletePlaylist` | Stub   | Always returns error 0 (not implemented) (Phase 3+) |

### Media retrieval

| Endpoint            | Status          | Notes                                                                          |
|---------------------|-----------------|--------------------------------------------------------------------------------|
| `stream`            | Implemented     | Supports `format`, `maxBitRate`, and `timeOffset`; selects best source across federated peers. HTTP `Range` forwarded for raw passthrough (206 + `Content-Range`); dropped when transcoding (#97). Frontend uses `timeOffset` to seek inside transcoded streams (#109) |
| `download`          | Implemented     | Original bytes, never transcoded (`format`/`maxBitRate` ignored per spec), `Content-Disposition: attachment`. Track id (`t…`) → single file named `Artist - Title.ext`; album id (`al…`) → streaming ZIP (stored entries, `NN - Title.ext`) of the best release's tracks (#35). Peer-sourced tracks proxied raw via `/federation/stream` |
| `hls`               | NOT IMPLEMENTED |                                                                                |
| `getCaptions`       | NOT IMPLEMENTED |                                                                                |
| `getCoverArt`       | Implemented     | Disk-cached with LRU eviction; ID format `{instanceId}:{coverArtId}`. `size` capped at 1024; unsized requests also capped at 1024px |
| `getLyrics`         | NOT IMPLEMENTED |                                                                                |
| `getLyricsBySongId` | NOT IMPLEMENTED | OpenSubsonic extension                                                         |
| `getAvatar`         | NOT IMPLEMENTED |                                                                                |

### Media annotation

| Endpoint    | Status          | Notes                                                                                                  |
|-------------|-----------------|--------------------------------------------------------------------------------------------------------|
| `star`      | Implemented     | Per-user; accepts `id`, `albumId`, `artistId` (each may repeat). Kind classified by id prefix. (#104)  |
| `unstar`    | Implemented     | Mirror of `star`. Idempotent — unstarring a non-starred entity is a no-op. (#104)                      |
| `setRating` | NOT IMPLEMENTED |                                                                                                        |
| `scrobble`  | Implemented     | Records a per-user play in `play_events` (#197). `submission=true` (default) counts; `submission=false` is a now-playing notification — no durable play, but it updates the in-memory now-playing registry behind `getNowPlaying` and the admin Activity page (#237; the SPA pings on play/resume/track-change and every 2 min while playing). Accepts one or many `id`; unknown/malformed ids are skipped so a batch still records the rest. Honors optional `time` (epoch ms) to backfill a play's timestamp; absent, stamps now. This is the *only* play-recording path: the SPA scrobbles for both local and Sonos-cast playback off the actual playback position. |

Album / artist / song objects returned by `getAlbum`, `getArtist`,
`getAlbumList2`, `getSong`, and `search3` carry an ISO 8601 `starred`
field when the requesting user has starred that target. Stars are local
to the hub the user logs into and are not federated.

### Album `created` (#148)

Album objects returned by `getAlbum`, `getAlbumList2`, `getArtist`, and
`search3` carry an ISO 8601 `created` field — the `unified_release_groups.created_at`
timestamp of when the album first appeared on this hub (via Navidrome
sync or federation). `getAlbumList2?type=newest` orders by this value
DESC (the SPA's Recently Added view); the "Recently Added" sort on other
album views uses it client-side.

### Play counts: `playCount` / `played` (#197)

Song and album objects returned by `getSong`, `getAlbum`, `getAlbumList2`,
`getArtist`, `search3`, and the starred endpoints carry a per-user
`playCount` (integer) and `played` (ISO 8601 last-play timestamp) when the
requesting user has played that target. Both fields are **omitted** when the
count is zero (mirroring how `starred` is omitted when absent). Album
`playCount` is the sum of plays across the album's tracks; `played` is the
album's most-recent track play.

Counts are **per-user** (Subsonic spec), durable, and span the merged catalog
(local + peer media) — they are sourced from `play_events`, not from the
backing Navidrome's own counts. Plays are recorded by exactly one path — the
client scrobbles when playback crosses the threshold (the SPA does this for
both local and Sonos-cast playback). See
[hub-internals.md](hub-internals.md#play-counts-197) for details.

### Song `albumArtist` / `albumArtistId` (#138)

Every Song emitted by `getAlbum`, `getSong`, `search3`, and the starred
endpoints carries both `artist`/`artistId` (track-level artist) and
`albumArtist`/`albumArtistId` (release-group artist). On compilations
and "feat." tracks these differ; on single-artist albums they match.
SuperSonic, Symfonium, DSub, and play:Sub use `albumArtist` to decide
whether to render the per-track artist line — emitting it lets those
clients behave correctly without per-client workarounds.

### Sharing

| Endpoint      | Status          | Notes |
|---------------|-----------------|-------|
| `getShares`   | NOT IMPLEMENTED |       |
| `createShare` | NOT IMPLEMENTED |       |
| `updateShare` | NOT IMPLEMENTED |       |
| `deleteShare` | NOT IMPLEMENTED |       |

### Podcast

| Endpoint                 | Status          | Notes |
|--------------------------|-----------------|-------|
| `getPodcasts`            | NOT IMPLEMENTED |       |
| `getNewestPodcasts`      | NOT IMPLEMENTED |       |
| `refreshPodcasts`        | NOT IMPLEMENTED |       |
| `createPodcastChannel`   | NOT IMPLEMENTED |       |
| `deletePodcastChannel`   | NOT IMPLEMENTED |       |
| `deletePodcastEpisode`   | NOT IMPLEMENTED |       |
| `downloadPodcastEpisode` | NOT IMPLEMENTED |       |

### Jukebox

| Endpoint         | Status          | Notes |
|------------------|-----------------|-------|
| `jukeboxControl` | NOT IMPLEMENTED |       |

### Internet radio

| Endpoint                     | Status          | Notes |
|------------------------------|-----------------|-------|
| `getInternetRadioStations`   | NOT IMPLEMENTED |       |
| `createInternetRadioStation` | NOT IMPLEMENTED |       |
| `updateInternetRadioStation` | NOT IMPLEMENTED |       |
| `deleteInternetRadioStation` | NOT IMPLEMENTED |       |

### Chat

| Endpoint          | Status          | Notes |
|-------------------|-----------------|-------|
| `getChatMessages` | NOT IMPLEMENTED |       |
| `addChatMessage`  | NOT IMPLEMENTED |       |

### User management

| Endpoint         | Status          | Notes |
|------------------|-----------------|-------|
| `getUser`        | IMPLEMENTED     | Returns auth'd user's roles (admin from `users.is_admin`); non-admin requesting another username → error 50. Required by Feishin login. |
| `getUsers`       | NOT IMPLEMENTED |       |
| `createUser`     | NOT IMPLEMENTED |       |
| `updateUser`     | NOT IMPLEMENTED |       |
| `deleteUser`     | NOT IMPLEMENTED |       |
| `changePassword` | NOT IMPLEMENTED |       |

### Bookmarks

| Endpoint         | Status          | Notes |
|------------------|-----------------|-------|
| `getBookmarks`   | NOT IMPLEMENTED |       |
| `createBookmark` | NOT IMPLEMENTED |       |
| `deleteBookmark` | NOT IMPLEMENTED |       |
| `getPlayQueue`   | NOT IMPLEMENTED |       |
| `savePlayQueue`  | NOT IMPLEMENTED |       |

### Media library scanning

| Endpoint        | Status          | Notes                                                     |
|-----------------|-----------------|-----------------------------------------------------------|
| `getScanStatus` | NOT IMPLEMENTED | Used internally (hub → Navidrome); not exposed to clients |
| `startScan`     | NOT IMPLEMENTED | Used internally (hub → Navidrome); not exposed to clients |

## ID encoding

All Subsonic IDs are prefixed to support federated sources:

| Prefix     | Entity |
|------------|--------|
| `ar<uuid>` | Artist |
| `al<uuid>` | Album  |
| `t<uuid>`  | Track  |

`coverArt` IDs are encoded as `{instanceId}:{coverArtId}` — the hub needs to know which upstream to query. Pass directly to `artUrl()` on the frontend; do not re-encode.
