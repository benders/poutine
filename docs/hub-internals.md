# Hub internals

Engineering reference for working on the hub (`hub/`) and frontend (`frontend/`). Audience: coding agents and senior engineers. For the federation protocol contract, see [federation-api.md](federation-api.md). For the high-level architecture, see [system-architecture.md](system-architecture.md). For recurring failure modes, see [pitfalls.md](pitfalls.md).

## Repo structure

pnpm workspace. Two packages:

- `hub/`      — Fastify + better-sqlite3 backend
- `frontend/` — React 19 + Vite SPA

Root `package.json` scripts fan out to both: `dev`, `build`, `test`, `lint`, `typecheck`. See `README.md` for the command list.

## Conventions

- **Hub uses ESM** (`"type": "module"`). Local imports must use `.js` extensions in source (e.g. `./config.js`).
- **Frontend has `erasableSyntaxOnly` enabled.** No parameter properties in constructors, no enums, no other non-erasable TS syntax in `frontend/`. Hub has no such restriction.
- **Runtime settings go in SQLite, not env vars**, when admins should be able to change them without a restart. Hub-owned settings live in `hub.db.settings`; Player-owned settings (Sonos/DLNA toggles, `lan_url`, cast key, DLNA UDN) live in `player.db.player_settings` — see the dual-DB rules in [system-architecture.md](system-architecture.md#data-model). Read-with-fallback pattern: `hub/src/services/art-cache.ts`.

## Environment variables

| Variable                      | Required | Default                             | Description |
|-------------------------------|----------|-------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `DATABASE_PATH`               | no       | `./data/poutine.db`                 | Hub SQLite file (`hub.db`) path |
| `PLAYER_DATABASE_PATH`        | no       | sibling of `DATABASE_PATH`          | Player SQLite file (`player.db`) path — see #215, #212 |
| `PORT` / `HOST`               | no       | `3000` / `0.0.0.0`                  | Hub bind |
| `NAVIDROME_URL`               | no       | `http://navidrome:4533`             | Internal Navidrome URL |
| `NAVIDROME_USERNAME`          | prod     | —                                   | Navidrome admin user |
| `NAVIDROME_PASSWORD`          | prod     | —                                   | Navidrome admin password |
| `POUTINE_INSTANCE_ID`         | prod     | —                                   | Unique instance ID (e.g. `poutine-alice`) |
| `POUTINE_OWNER_USERNAME`      | no       | —                                   | Seeds owner on first boot; also used to recover post-#106 migration |
| `POUTINE_OWNER_PASSWORD`      | no       | —                                   | Seeds owner on first boot; also used to recover post-#106 migration |
| `POUTINE_PRIVATE_KEY_PATH`    | no       | `./data/poutine_ed25519.pem`        | Ed25519 federation key. Auto-generated if absent. **Never commit this file — it contains the private key for federation signing.** |
| `POUTINE_PASSWORD_KEY_PATH`   | no       | `./data/poutine_password_key`       | AES-256 password encryption key (32 bytes, base64, mode 0600). Auto-generated if absent. **Back this up — losing it makes every stored password unrecoverable.** |
| `PUBLIC_DIR`                  | no       | —                                   | Compiled frontend `dist/`. Baked into Docker image. Unset in dev |
| `LASTFM_API_KEY`              | no       | —                                   | Last.fm API key. Fallback artist-image source for artists **without** an MBID. See [lastfm-integration.md](lastfm-integration.md) |
| `FANARTTV_API_KEY`            | no       | bundled Poutine project key         | fanart.tv project API key. Primary source for MBID-keyed artist images and an album-cover fallback. Set to `""` to disable. See [fanarttv-integration.md](fanarttv-integration.md) |
| `FANARTTV_CLIENT_KEY`         | no       | —                                   | Optional fanart.tv personal `client_key` — drops the new-image delay from 7 days to 2 |
| `FANARTTV_API_URL`            | no       | `https://webservice.fanart.tv/v3.2` | Override fanart.tv base URL (tests, mirrors) |
| `ART_CACHE_MAX_BYTES`         | no       | `1 GB` (1073741824)                 | Hard cap for the on-disk image cache. Applied on every boot, overrides the persisted `art_cache_max_bytes` setting. Test clusters use `10485760` (10 MB) |
| `SONOS_DISCOVERY_INTERVAL_MS` | no       | `30000`                             | How often to re-issue SSDP M-SEARCH |
| `NAVIDROME_STREAM_PROBE`      | no       | `true`                              | Set to `false` to drop the byte-range stream leg from `/api/health/ready` (#277) — readiness then covers hub DB + Navidrome ping only |
| `NAVIDROME_HEALTH_INTERVAL_MS`| no       | `60000`                             | Cadence of the background health watchdog (#277). Started only from the real entrypoint, never in tests |
| `POUTINE_SHRINK_GUARD_PERCENT`| no       | `20`                                | Library-shrink guard (#297): hold a sync that drops more than this % of an instance's tracks. `0` disables. See "Library-shrink guard" |
| `TRUST_PROXY`                 | no       | — (trust nothing)                   | Fastify `trustProxy` (#315): which peers may set `X-Forwarded-*`, so what `request.ip` is. `true`, or a comma-separated list of proxy addresses / CIDRs / `loopback` / `linklocal` / `uniquelocal`. A hop count is refused at boot. See "Auth" |
| `POUTINE_ALLOW_PRIVATE_PEER_URLS` | no   | — (refused in production)           | `1` allows peers at private / loopback / link-local addresses, and waives `https` for gossiped peers (#156, #334). Needed on every hub of a LAN / VPN / split-horizon mesh. Checked at admission and on every connection. Always allowed when `NODE_ENV` ≠ `production`. Operator guide: README "Connecting hubs" |
| `CORS_ALLOWED_ORIGINS`        | no       | —                                   | Exact origins allowed credentialed cross-origin access to the cookie-authenticated API (#315). Unset = same-origin only. A wildcard, `null`, path or non-http(s) value fails the boot. `/rest/*` is unaffected (always `*`, never credentialed) |
| `NAVIDROME_SCAN_SCHEDULE`     | no       | `@every 1h`                         | Compose only — becomes Navidrome's `ND_SCANNER_SCHEDULE` (#296). Robfig cron (`@every 6h`, `0 3 * * *`); `0` disables. Lengthen for a large library on a slow NAS |
| `NEW_RELIC_LICENSE_KEY`       | no       | —                                   | Enables the New Relic APM agent (#3) **and** the app-level telemetry bridge (#277). Secret — `.env` only, never committed. Consumed by the agent, `hub/docker-entrypoint.sh` and `services/telemetry.ts` |
| `NEW_RELIC_APP_NAME`          | no       | `poutine-hub-<instance id>`         | APM entity name; default set in `hub/docker-entrypoint.sh` |

Sonos and DLNA are not env-gated — toggles, volume cap, `lan_url`, friendly name all live in `player.db.player_settings` and are runtime-mutable from the Admin page. Details: [sonos.md#runtime-toggle-184](sonos.md#runtime-toggle-184). `hub/src/config.ts` is the authoritative env-var list.

## API surface

| Surface    | Prefix                                                | Auth                                                                   | Purpose |
|------------|-------------------------------------------------------|------------------------------------------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Subsonic   | `/rest/*`                                             | Subsonic `u+p` or `u+t+s` (see [authentication.md](authentication.md)) | Primary client API: browse, stream, art — see [opensubsonic.md](opensubsonic.md) for compatibility |
| Proxy      | `/proxy/*`                                            | Ed25519-signed peers only (see below)                                  | Peer-only read-only proxy to Navidrome — `GET` on an endpoint allowlist |
| Federation | `/federation/*`                                       | Ed25519-signed (see [federation-api.md](federation-api.md))            | Peer-to-peer only |
| Admin      | `/admin/*`, `/api/admin/hub/*`, `/api/admin/player/*` | JWT (see [authentication.md](authentication.md))                       | Three partitioned mounts (#226). `/admin/*` is auth-only (refresh cookie path). Hub/Player admin handlers live only at their matching namespace — cross-namespace requests 404. See [system-architecture.md](system-architecture.md#admin-namespaces). |
| Health     | `/api/health`                                         | None                                                                   | `{ status, appVersion, apiVersion, gitSha, navidrome, navidromeStream, recentNavidromeFailures, library }` — always HTTP 200, see note below |
| Liveness   | `/api/health/live`                                     | None                                                                   | `{ status, appVersion, uptimeSeconds }` — process liveness only, always HTTP 200 (#277) |
| Readiness  | `/api/health/ready`                                    | None                                                                   | `{ status, checks, observed, probedAt, cached }` — **HTTP 503 when degraded** (#277) |
| Version    | `/api/version`                                        | None                                                                   | `{ appVersion, buildId }` — SPA auto-update poll target (#196), see note below |

### Health, liveness, readiness (#178, #277)

Three routes, three jobs — all unauthenticated, all in `hub/src/routes/health.ts`. Don't collapse them.

| Route               | HTTP status       | Cost per call                                   | Wire it to                               |
|---------------------|-------------------|-------------------------------------------------|------------------------------------------|
| `/api/health`       | always 200        | one Navidrome `/rest/ping` (~1 s budget)        | peers (handshake), humans, SPA-free polls |
| `/api/health/live`  | always 200        | nothing                                         | k8s `livenessProbe`                      |
| `/api/health/ready` | 200 / **503**     | TTL-cached deep probe (see below)               | Synthetics, k8s `readinessProbe`, LB     |

`/api/health` probes the local Navidrome via Subsonic `/rest/ping` (~1 s budget, `AbortSignal.timeout`) and reports `navidrome: "ok" | "unreachable"`, plus (since #277) `navidromeStream` — the stream verdict from the last deep probe, `"unknown"` until one runs — and `recentNavidromeFailures`. `library` is `"held"` while the shrink guard keeps the local catalog (#297), else `"ok"`. `status` rolls all of that up. It always returns HTTP 200 so the federation handshake (which only reads `apiVersion` / `appVersion` from a peer's `/api/health`) keeps working when a peer's Navidrome is briefly down; consumers key on `body.status`, never the HTTP status (issue #178). It never probes the stream path itself — cost is unchanged from #178.

`/api/health/live` answers from the event loop and touches no dependency. A sick Navidrome must NOT fail it: under k8s that would restart the hub over a dependency fault and kill every in-flight stream.

`/api/health/ready` is the probe URL for Synthetic monitoring and orchestrators — the one whose **HTTP status** means something. It returns 503 + `Retry-After: 30` when the hub cannot serve audio. Checks:

| Check             | How                                                                                                                                                               | `skipped` when                                                         |
|-------------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------------|------------------------------------------------------------------------|
| `hubDb`           | `SELECT 1` on `hub.db`                                                                                                                                            | never                                                                  |
| `navidromePing`   | Subsonic `/rest/ping`, 2 s budget                                                                                                                                 | never                                                                  |
| `navidromeStream` | `format=raw`, `Range: bytes=0-65535` pull off `/rest/stream` for a real local preferred track; ≥ 1 byte, not a Subsonic error envelope (#285); up to 3 candidates | ping already failed · no local tracks · `NAVIDROME_STREAM_PROBE=false` |

Plus a passive signal: `observed.consecutiveStreamFailures ≥ 5` (real-traffic upstream faults, see Observability below) degrades readiness even when the synthetic probe passes. Probe results are TTL-cached 30 s and concurrent callers share one run, so a tight poll cadence costs Navidrome nothing extra — `cached: true` says the checks were reused; `observed` and the `status` it feeds are always live. A stale-id envelope on every candidate (e.g. after a Navidrome migration re-encodes ids, until the hub re-syncs) is a real outage and degrades readiness.

Why the stream leg exists: the #277 outage had a perfectly healthy `/rest/ping` and a completely broken `/rest/stream`. A ping-only check is blind to it, and so is APM. An empty library is **not** a fault — `skipped` keeps a fresh instance ready.

`gitSha` (#287) is the commit the hub was built from — full SHA, `-dirty` suffix if tracked files were modified, `null` if unknown. Resolved once at startup (`hub/src/services/git-sha.ts`): `POUTINE_GIT_SHA` env, else `git describe` on the checkout (dev / native hub). Docker can't run git (`.git` dockerignored, no git in the slim image), so the image bakes it in via the `GIT_SHA` build arg — `pnpm hub:up` and `release.yml` pass it; a bare `docker compose build` doesn't, and reports `null`. Informational only: peers don't read it.

`/api/version` (#196) is the cheap sibling: no Navidrome ping, safe to poll per open SPA tab (60 s + window focus). `buildId` is a short SHA-256 of the on-disk `${PUBLIC_DIR}/index.html` (`hub/src/services/spa-build-id.ts`, mtime+size-cached) — Vite content-hashes every chunk name into index.html, so *any* rebuild changes it, no `APP_VERSION` bump or hub restart needed. Sentinels: `"dev"` (no `PUBLIC_DIR` — Vite dev server owns updates), `"unknown"` (index.html unreadable). The SPA (`frontend/src/components/UpdateNotifier.tsx`) treats any other change from its boot-time baseline as an update: it auto-reloads when safe (paused, or casting to Sonos — the device keeps playing), defers behind an "Update available" banner while playing locally, snapshots the queue/position to sessionStorage across the reload (`frontend/src/lib/player-snapshot.ts`, 30 s freshness window), and never auto-reloads twice for the same buildId (reload-loop guard).

## Auth

See [authentication.md](authentication.md) for the full auth reference: JWT flow, Subsonic dual-auth, token refresh, owner seeding, frontend token management.

JWT signing secret auto-generates on first boot and lives in the `settings` table (key `jwt_secret`). No env override. DB reset regenerates it and invalidates every existing token.

**Client address and `TRUST_PROXY` (#315).** The failed-password throttle and the invite limiter key on `request.ip` — never on a forwarding header read directly, which a direct caller could vary per request. Unset, `request.ip` is the socket peer: correct for a directly exposed hub, but behind a reverse proxy it is the proxy, so every client shares one bucket (logged once: "Request carries a forwarding header but TRUST_PROXY is unset"). Set it to the proxy's address or CIDR; `proxy-addr` then walks `X-Forwarded-For` from the right and takes the first untrusted hop, which a client cannot forge.

- Proxy on the same host or Docker network: `TRUST_PROXY=loopback,uniquelocal`.
- `true` trusts the leftmost `X-Forwarded-For` entry from anyone — only when the hub port is reachable solely through a proxy that overwrites the header.
- No hop counts: Fastify fails closed on a number (it cannot validate the immediate peer), so `parseTrustProxy` throws at boot rather than silently trust nothing.
- Docker Desktop NATs every inbound connection to one gateway address. Direct LAN clients there share a bucket whatever this is set to.
- The cookie `Secure` flag needs `X-Forwarded-Proto: https` from the proxy; that header is read regardless of `TRUST_PROXY`.

### Log redaction (#317)

Subsonic auth and hub tokens ride in the query string, so every request URL is credential-bearing. `hub/src/util/redact-url.ts` is the single redaction point:

- **Redacted params** (`SENSITIVE_QUERY_PARAMS`, case-insensitive, matched after percent-decoding, every repeat): `p` (plaintext and `enc:`), `t`, `s`, `castToken`, `token`, `apiKey`. Value → `[REDACTED]`; everything else in the URL stays byte-for-byte. Userinfo passwords in absolute URLs too.
- **Wiring:** `buildApp()` spreads `redactingLoggerOptions` into the Fastify logger: `req` serializer (default shape, redacted `url`), `err` serializer (redacts `message` / `stack`), and a pino `logMethod` hook running `redactText()` over every string argument — this catches Fastify's own `Route GET:<url> not found` and "reply already sent" messages, which interpolate the raw URL and bypass the `req` serializer. Covers `app.inject()` too, so `HubSubsonicCaller`'s owner `u+p` (DLNA path, #229) never reaches a log line.
- **Explicit `log.*({ url })` calls** must pass `redactUrl(request.url)` (e.g. `auth/lan-only.ts`). The hook only sees strings, not object fields.
- **New Relic:** logs-in-context forwards the already-redacted pino lines. `docker-entrypoint.sh` defaults `NEW_RELIC_ATTRIBUTES_EXCLUDE=request.parameters.*` so query params never become transaction/span attributes (the hub's own Navidrome calls carry the admin `u+t+s`). An operator override must keep that entry.
- **Tests:** `hub/test/redact-url.test.ts` (helper), `hub/test/request-log-redaction.test.ts` (real `buildApp()` with a captured `logStream` — `buildApp(config, { logStream })` is the seam).
- Out of scope: reverse-proxy access logs upstream of the hub. Operators should rotate any password that appeared in logs retained from before #317.

## /proxy/*

Peer-only, read-only proxy to the local Navidrome. Introduced in Phase 1 (issue #50); narrowed to peers + an endpoint allowlist in #308.

**Auth** — preHandler in `hub/src/proxy/auth.ts`: Ed25519-signed peer requests only. All four `x-poutine-*` headers → peer registry lookup → timestamp skew → signature → version floor → lifecycle gate. No JWT, no Subsonic credentials. `401` / `403` per [authentication.md](authentication.md#proxy-auth-proxy).

**Surface** — `onRequest` hook in `hub/src/routes/proxy.ts`, ahead of auth and body parsing. Only `GET /proxy/rest/<endpoint>[.view]` for `PROXY_ALLOWED_ENDPOINTS`:

| Endpoint        | Peer call site                                             |
|-----------------|------------------------------------------------------------|
| `getArtists`    | library sync — `library/sync-instance.ts` (`sync-peer.ts`) |
| `getArtist`     | library sync                                               |
| `getAlbum`      | library sync                                               |
| `getScanStatus` | auto-sync peer poll — `services/auto-sync.ts`              |
| `getCoverArt`   | peer cover art — `routes/subsonic/stream.ts`               |

- Same five at every supported federation version (v5 floor → current). Peer audio is `/federation/stream/:id`; local sync talks to Navidrome directly. Neither uses the proxy.
- Other method → `405` (`Allow: GET`). Other path → `404`. Declared body → `400`. None reaches Navidrome.
- Path match is exact and undecoded — no normalisation, so encoded or dotted variants miss. Upstream path is rebuilt as `/rest/<endpoint>` from the matched entry; caller path text is never copied into the Navidrome URL.
- Adding an entry: must be a read, must have a peer call site, and `hub/test/proxy.test.ts` pins the list so the change is a visible diff. Every entry runs as Navidrome admin.

**Forwarding** — `hub/src/routes/proxy.ts`:

- Strips incoming Subsonic auth params (`u`, `p`, `t`, `s`, `jwt`) then injects Navidrome credentials via fresh `u+t+s` token per request (salt = `crypto.randomBytes(8)`, token = `MD5(password + salt)`).
- Forwarded request headers: `range`, `accept`, `if-none-match`, `if-modified-since`, `cache-control`. No body headers — no body is ever forwarded. `accept-encoding` is intentionally excluded — the proxy does not transcode; forwarding it causes Navidrome to return compressed bytes while the proxy strips `content-encoding`, leaving callers with undecodable data.
- All Navidrome response headers forwarded except `set-cookie` (Navidrome session cookies must not propagate to callers under the hub's domain).
- Response streamed via `reply.hijack()` + `pipeline(upstreamResponse, reply.raw)` — no buffering.
- HTTP agent: `keepAlive: true`, `maxSockets: Infinity` — supports ≥12 concurrent streams.
- Client disconnects (`ERR_STREAM_PREMATURE_CLOSE`) are swallowed as non-fatal.

**Ed25519 signing note:** The signing payload uses `request.url` as seen inside the Fastify plugin — this includes the `/proxy` prefix (e.g. `/proxy/rest/getAlbum?id=...`). Callers must sign the full path, not just the suffix.

## Album art

- Served via `GET /rest/getCoverArt?id={encodedId}`. Disk cache with LRU eviction.
- Cache metadata: `art_cache` table. Files: `{dataDir}/cache/art/`.
- Max size configurable via `GET/PUT /api/admin/hub/cache`; clear via `DELETE /api/admin/hub/cache`. Stored in `settings` table, default 1 GB. `ART_CACHE_MAX_BYTES` env var, when set, overrides the stored value on every boot.
- **Encoded IDs:** `{instanceId}:{coverArtId}`. Subsonic art IDs are instance-local, so the hub must know which upstream to query. Helpers in `hub/src/library/cover-art.ts`.
- The Subsonic `coverArt` field IS the encoded ID — `buildAlbum`/`buildSong` set it to `row.image_url`, which already stores the encoded form. Pass directly to `artUrl()` on the frontend; no further encoding.
- **Effective size** (`hub/src/routes/subsonic/art-size.ts`): `size` query param is clamped to `[16, 1024]`; absent/non-numeric/`<= 0` defaults to `1024`. Cache key is always `${id}:${effSize}` — no more bare-`id` entries.
- **External art downsampling** (fanart.tv/Last.fm branch only — local/peer art is already resized upstream by Navidrome): fetched bytes are passed through `hub/src/services/art-resize.ts` (sharp) to fit within `effSize`x`effSize` before caching. `image/gif` and `image/svg+xml` pass through unresized; a sharp failure on unparseable bytes also falls back to the original buffer.

## Federation

Contract: [federation-api.md](federation-api.md). Read before modifying `/federation/*`. Increment `FEDERATION_API_VERSION` in `hub/src/version.ts` on any breaking change and update the doc.

- **Peers:** DB-backed since v0.5.0 / federation API v5 (issue #147). The `instances` table is authoritative; `loadPeerRegistry(db, instanceId)` (`hub/src/federation/peers.ts`) builds the in-memory snapshot from rows where `id != 'local'` and `public_key IS NOT NULL`. SIGHUP refreshes the snapshot. Admission is via signed invitations (`POST /api/admin/hub/peers/invite` → `POST /federation/handshake` → `POST /api/admin/hub/peers/accept`); discovery is via gossip on sync (`GET /federation/peers`) plus an immediate `POST /federation/peers/announce` fan-out from the inviter right after handshake (v6, issue #163) so the rest of the cluster doesn't wait one sync interval. See [federation-api.md](federation-api.md) for the contract. **`config/peers.yaml` is no longer read** — legacy peer rows without invitation provenance are pruned by the v5 upgrade migration.
- **Provenance columns on `instances`:** `public_key`, `invitation_payload`, `invitation_signature`, `inviter_id`, `inviter_url`, `inviter_public_key`. Set when admitting via handshake or gossip; required for a peer to be re-gossiped to others. The synthetic `'local'` row has them NULL.
- **`invitations` table** (issuer-local, never gossiped): persists each issued nonce so handshakes can enforce single-use. Columns: `id`, `payload` (JSON), `signature`, `invitee_url`, `nonce` UNIQUE, `issued_at`, `expires_at`, `consumed_at`, `consumed_by_id`.
- **`federatedFetch(peer, path, opts)`:** `path` must include the appropriate prefix (`/federation` or `/proxy`) — the fetcher concatenates `peer.url + path`. For proxy calls, use a synthetic peer with `url = peer.proxyUrl`.
- **Outbound peer HTTP never follows redirects (#317).** Every request to a peer-supplied URL goes through `peerFetch` (`hub/src/federation/peer-fetch.ts`), which pins `redirect: "error"`: `federatedFetch`, the handshake `/api/health` check, admin and AutoSync health checks, and accept's POST to `inviter_url`. A 3xx is a transport failure (peer offline / 502), not a hop. Lint enforces it: the global `fetch` is a `no-restricted-globals` error in `peerFacingFiles` (`hub/eslint.config.js`). URLs that arrive from outside — handshake invitee `url`, accept `inviter_url` — pass `checkPeerUrlSafe` before any network call or `instances` write. Gossiped URLs are checked on ingest (#332). The check runs once, so `peerFetch` repeats the address rule on every connection (#334): a custom `lookup` on its undici `Agent` rejects non-public answers, IP literals are tested up front, and guarded and private-allowed requests use separate connection pools. It uses the `undici` package's `fetch`, not the global one — a dispatcher only works with the undici it came from.
- **`track_sources`** keys each source by `instance_id` (matches `instances.id` — `'local'` for the bundled Navidrome, peer id for federated peers). Streaming routes branch on whether `instance_id === 'local'`; peer routes use `instance_id` to look up the peer in the registry. `remote_id` is fetched from `instance_tracks` via JOIN when needed for streaming.
- **Source selection: merge picks, stream fails over (#241).** `mergeLibraries()` (`hub/src/library/merge.ts`, Step 5) marks exactly one `track_sources` row per unified track `preferred = 1`, ranking format quality → bitrate → local tie-break → lowest id. The ranking lives in `library/source-ranking.ts` as both an SQL fragment (`SOURCE_RANK_ORDER_BY`) and a comparator; a parity test pins them together. `/rest/stream` (`routes/subsonic/stream.ts`) reads all rows via `rankedSourcesForStream` and tries them in order until one answers, re-running `buildStreamParams` + `applyTranscodeRule` per source. `/rest/download` and scrobble attribution still use only the preferred row.
- **`SourceHealth`** (`services/source-health.ts`, `app.sourceHealth`): in-memory circuit breaker keyed by instance id (`'local'` included). A reachability fault (transport error, 10 s headers timeout, 5xx, empty body) demotes that instance for 60 s; a success clears it. Demoted sources are tried last, never skipped, so single-source tracks behave as before. 404s and Subsonic envelopes don't count — they're track-level. `SubsonicClient` throws `SubsonicHttpError` (with `status`) on a non-2xx so a Navidrome 4xx stays request-level (#277).
- **Range across a failover:** Range is forwarded to whichever source answers. Different sources are different files, so a seek that lands on a fallback source gets that file's byte offsets (`content-range` total changes). Browsers re-request on the new total; don't "fix" it by dropping Range on fallback — that breaks seeking outright.
- **Catalog sync flow (Phase 2+):**
  - `syncLocal` (`sync-local.ts`) reads the local Navidrome by hitting its Subsonic API directly with t+s creds (via `createLocalProxyFetch` pointed at `config.navidromeUrl` — bypasses `/proxy/*` to avoid an internal password-decrypt round-trip).
  - `syncPeer` (`sync-peer.ts`) reads a peer's Navidrome via the peer's `/proxy/rest/*` using Ed25519-signed requests (`createFederationFetcher`). The signing path includes `/proxy` prefix as seen by the peer's Fastify router.
  - Both funnel through `readNavidromeViaProxy` (`sync-instance.ts`) which calls `getArtists` → `getArtist` (per-artist) → `getAlbum` (per-album), upserts into `instance_*` tables, and prunes stale rows on success (tracks/albums/artists no longer returned get deleted from `instance_*`).
- **Track dedup across hubs** requires: (1) matching normalized title + `track_number` + duration (±3 s); AND (2) falling under the same `unified_release`, which requires their parent albums share normalized artist name, normalized album name, AND `track_count`. Mismatched `track_count` creates a separate release even within the same release group.
- **`seedSyntheticInstances()`** is idempotent — called at startup; only seeds the synthetic `'local'` row. Peer rows are inserted by the handshake/gossip paths (federation v5).
- **`syncAll()`** (`sync.ts`) is the main entry: local Navidrome + all peers → merge. Returns `{ local: SyncResult, peers: SyncResult[] }` where `SyncResult.trackCount` (not `tracks`). The admin `POST /api/admin/hub/sync` response shape matches.
- **`unified_release_groups.created_at`** is sourced from `MAX(instance_albums.created_at)` across the contributing sources (Navidrome's "added" time, sub-second ISO 8601), with `COALESCE(?, datetime('now'))` as a fallback when no source has it. Do **not** let it default to `datetime('now')` at merge time — bulk imports collapse to a single second and break the SPA's "Recently Added" sort (issue #186).
- **`syncPeer`** on success sets `status = 'online'` + `last_seen` + `last_synced_at` + `track_count`. On error: `status = 'offline'` only — never update `last_seen` (false "just now" in UI). On success, also prunes stale `instance_*` rows for the peer (tracks/albums/artists no longer returned by the peer's Navidrome) using temp-table NOT IN deletes — prevents stale accumulation across syncs.
- **Legacy peer prune (v5 upgrade migration, one-shot):** the v0.5.0 boot migration in `hub/src/db/client.ts::ensureColumns` deletes `instances` rows where `id != 'local'` AND `public_key IS NULL`. These are pre-v5 peer rows seeded from `peers.yaml`; they cannot be authenticated under v5 and must be re-admitted via the invitation flow. CASCADE clears `instance_*` and join-table rows.
- **Unreachable peer wipe:** if `getArtists` fails at sync start (peer offline / network error), `readNavidromeViaProxy` deletes every `instance_*` row for that instance and zeroes `track_count`. Rationale: empty library beats stale library — next successful sync re-populates. `syncAll` always calls `mergeLibraries()` after the peer loop so `unified_*` reflects the wipe.
- **Catalogs may diverge between hubs** — each hub builds its own catalog by reading Navidrome instances directly. No fan-out re-export risk.
- **`GET /api/admin/hub/peers`** does live health checks: parallel `fetch` to each peer's `/api/health` with a 5 s `AbortController` timeout. `status` from live reachability. A successful check also bumps `last_seen`. Returns `lastSeen` (any successful contact: this check, AutoSync's health poll, a sync) and `lastSynced` (`last_synced_at`, library sync only) as ISO-8601 UTC (#154). The SPA peer row shows both.
- **`AutoSyncService`** (`hub/src/services/auto-sync.ts`) runs two independent timers:
  - **Local poll (30 s):** when Navidrome's `lastScan` > `instances.last_synced_at` for `'local'`, runs `syncLocal` + `mergeLibraries`. Skips when already running (boolean lock) or when Navidrome is scanning.
  - **Peer poll (~5 min ± 60 s splay, issue #14):** for each peer, GET `/api/health` (updates `last_seen` on success, `status='offline'` on failure), then GET `/proxy/rest/getScanStatus` (federation-signed) and skip the sync if the peer's `lastScan` is no newer than our `last_synced_at` for that peer. Otherwise runs `syncPeer` + `gossipFromPeer`; merges once at the end if anything changed. Per-peer errors are isolated.
  - Wired via `onReady`/`onClose` in `server.ts`. `pollPeers()` is exposed publicly so tests can drive one round without timer plumbing.
- **`instances.musicfolder_id`** (issue #123) is a stable monotonically-assigned int that surfaces each instance as a Subsonic MusicFolder. Subsonic clients require integer folder ids but `instances.id` is a UUID (or `'local'`); this column is the int↔UUID bridge. Assigned in `seedSyntheticInstances` via `MAX(musicfolder_id)+1`; backfilled on upgrade in `db/client.ts` ordered by `created_at`. Resolve via `SELECT id FROM instances WHERE musicfolder_id = ?` — never reuse a value, never recompute on the fly.
- **`user_stars`** (issue #104) holds per-user starred tracks/albums/artists. Single table keyed on `(user_id, kind, target_id)` where `kind ∈ {'track','album','artist'}` and `target_id` is the unified `*.id` UUID. Intentionally not FK-bound to the unified library: target rows can be transiently absent during sync, so orphans are filtered by JOIN at read time rather than blocking the star. `ON DELETE CASCADE` on the user. Stars are local to the hub the user logs into — federation does not carry per-user state.

### Versioning

Two separate version identifiers:

| Identifier                          | Type          | Purpose |
|-------------------------------------|---------------|---------------------------------------------------------|
| `Poutine-Api-Version` (resp header) | Integer       | Federation protocol version. No `X-` prefix (RFC 6648). |
| `User-Agent: Poutine/<semver>`      | Semver string | Application version on ALL outgoing hub HTTP calls |

Both defined in `hub/src/version.ts`. Protocol version also appears in `/library/export` bodies as `apiVersion`. `GET /api/admin/hub/peers` surfaces `appVersion` + `apiVersion` per peer (from each peer's `/api/health`).

`USER_AGENT` is sent on every outgoing HTTP call from the hub: federation (`sign-request.ts`), Navidrome Subsonic (`adapters/subsonic.ts`), and peer health checks (`routes/admin.ts`).

## Activity tracking

Streams and syncs are recorded in `stream_operations` and `sync_operations`. Surfaced under `/api/admin/hub/activity/*` and rendered by the SPA's top-level Activity page (issue #121).

- **`StreamTrackingService`** (`hub/src/services/stream-tracking.ts`) records every Subsonic stream from `/rest/stream` and every peer-served stream from `/federation/stream/:id`. Subsonic-originated rows are `kind='subsonic'`; peer-served rows are `kind='proxy'` with `peer_id` + `username` set from the signed-request `x-poutine-user` header. Both capture `format`, `bitrate`, `transcoded`, `max_bitrate`, `source_kind` (`local` | `peer`), `album_id` (release group — SPA album link, #263), and `bytes_transferred`. The federation route honours the caller's `format` / `maxBitRate` query params so the source hub's row reflects the transcoded output, not the original file. Both stream routes pipe with `stream/promises` `pipeline()` so a client abort cancels the upstream fetch and `finish()`es the row with the real byte count (see `docs/pitfalls.md`); as a crash backstop, the service closes out any rows left unfinished by a previous process at construction (`error='interrupted'`).
- **`SyncOperationService`** (`hub/src/services/sync-operations.ts`) records every local + peer sync. `AutoSyncService` only inserts a row when there is actual work to do (Navidrome `lastScan > last_synced_at`); no-op poll ticks no longer create rows. `failStaleRunning(600)` runs at boot to mark any orphaned `running` rows as failed. `setDetails(id, details)` persists arbitrary JSON onto a row (currently the orphan-audit report below).
- **Merge hardening (#242).** `executeMergePipeline(db)` (`hub/src/library/merge-pipeline.ts`) is the only call site that should ever run `mergeLibraries()` — every sync path (`sync.ts`, `auto-sync.ts`, `routes/admin.ts` peer-data reset) goes through it, via `runMergePipelineAsync`. It runs, in one `run.immediate()` transaction (write lock acquired up front, not deferred): `snapshotIdentity(db)` (pre-merge), `mergeLibraries(db)` (rebuilds `unified_*`), `applyRemap(db, snapshot)`, `auditOrphans(db)`. Unified ids are deterministic metadata hashes (`id-generator.ts`), so a metadata edit or a dedup-key change can produce a different id for the same logical entity on the next merge; `id-remap.ts` diffs the identity snapshot across stable per-instance keys (`track_sources.instance_track_id`, `unified_release_sources.instance_album_id` → release group, `unified_artist_sources.instance_artist_id`) and set-based `UPDATE`s `user_stars` / `playlist_tracks` / `play_events` from old id to new id. Splits (one old id → multiple new ids) stay on the old id when one branch still has it, else follow the majority-instance-row winner, and log the rest (`splitsLogged`); artists that exist only as a track credit have no instance row and are followed by normalized name (#353); collisions (two old ids → one new id) keep one `user_stars` row per user and drop the loser (`collisionsDropped`) rather than error on the `(user_id, kind, target_id)` PK. `auditOrphans(db)` (`hub/src/library/orphan-audit.ts`) then scans the same three tables for anything still left dangling — counts + up-to-10 sample ids per category, logged as a warning when non-zero. The pipeline returns `{ orphans, remap }`; both are persisted via `SyncOperationService.setDetails`. `playlist_tracks.unified_track_id` has no FK (migrated off one in `db/client.ts`'s `migratePlaylistTracks` — it used to CASCADE-DELETE every row on a merge), matching the `user_stars`/`play_events` no-FK convention.
- **Merge pipeline runs off-thread (#242 Phase 3).** better-sqlite3 is synchronous, so `executeMergePipeline` running on the main connection would stall the whole event loop for the entire merge at 200k–600k track scale. `runMergePipelineAsync(db, { logger, inProcess? })` is the production entry: for a file-backed DB it spawns a `node:worker_threads` `Worker` (`hub/src/library/merge-worker.ts`) that opens its OWN connection to the same file (`new Database(dbPath)` + WAL + foreign_keys — no schema/migration re-run, the main process already did that) and runs `executeMergePipeline` there; the main thread keeps serving requests since WAL readers are never blocked by another connection's write transaction. Logging (`logPipelineReport`) happens back on the main thread after the worker's result message arrives — the worker itself never logs. For an in-memory DB (`db.name === ":memory:"` or `""`), or when the caller passes `{ inProcess: true }` (the unit-test path), the pipeline runs synchronously in-process instead — there's no second connection to hand a worker. A module-level promise-chain mutex serializes merges process-wide: concurrent callers queue rather than run interleaved, though each queued caller still gets its own independent merge run. `shutdownMergeWorker()` is wired into `server.ts`'s `onClose` — it `terminate()`s any in-flight worker (safe: the merge transaction just rolls back) before the main connection closes. The worker entry resolves dual `.ts`/`.js` paths (`import.meta.url.endsWith(".ts")`) so it loads under tsx in dev/test and as plain compiled JS in prod — see `docs/pitfalls.md`.
- **Retention** is count-based via `settings.activity_history_max_events` (default 10000), exposed as `GET/PUT /api/admin/hub/settings/activity`. `pruneToCount()` runs after every `finish()`. Stream pruning excludes rows with `finished_at IS NULL` so an in-flight stream's row is never deleted out from under its eventual `finish()` UPDATE.
- **API**: `GET /api/admin/hub/activity/active` (cross-user `nowPlaying[]` + active stream transfers + running syncs), `GET /api/admin/hub/activity/history?kinds=stream,sync&limit=N` (combined timeline), `DELETE /api/admin/hub/activity` (clear both), `GET /api/admin/hub/activity/summary` (dashboard counters). Now-playing entries carry a preferred-source snapshot (`sourceKind`/`sourcePeerId`/`format`/`bitrate`) and `albumId`, resolved at ping time. The SPA Activity page renders Now Playing and Transfers as separate subsections and coalesces consecutive same-listen History rows (clients issue several HTTP requests per listen) into one ×N row.

## Play counts (#197)

Canonical, federation-wide play history. **Distinct from activity tracking:**
`stream_operations` is an ephemeral operational feed (pruned to a cap, clearable
from the Activity page); `play_events` is durable and never pruned, and is the
source of truth for Subsonic `playCount` / `played`.

- **Table `play_events`** (`hub/src/db/schema.sql`): `user_id` (FK → users), `unified_track_id`, `source_instance_id` (`local` | peer id | NULL), `played_at` (millisecond precision via `strftime('%f')` so `type=recent` ordering is stable within a second), `duration_played_ms`, `client_name`. **No FK on `unified_track_id`** — the `unified_*` tables are rebuilt on every merge, so a row can outlive its track; orphans are dropped at read time via JOIN, exactly as `user_stars` does. Counts are **per-user** (Subsonic spec).
- **`PlayEventService`** (`hub/src/services/play-events.ts`): `record()` (unconditional — the threshold decision lives in the client), and `getTrackStats()` / `getAlbumStats()` (per-user aggregates; album = sum of its tracks' plays, last-played = max). Projected into Subsonic responses by the `annotatePlays` helper in `routes/subsonic/builders.ts` (mirrors `annotateStarred`). `getAlbumList2` `type=frequent`/`recent` skip `annotatePlays` and reuse the per-album aggregate already computed by their ranking `playJoin`, so the play history is scanned once per request, not twice.
- **One recording path: `POST /rest/scrobble?submission=true`.** Every playback surface reports its own play, so the server just persists what it's told and never infers plays from stream lifetimes. The SPA's `PlayerBar` fires the scrobble once per play when playback crosses the Last.fm-style threshold (≥ half the track, capped at 4 min):
  - *Local `<audio>`* → off the element's `timeupdate` position.
  - *Sonos cast* → off the device's reported transport position from the `getSonosState` poll (`s.position + base`). Real playback position, not a server-side estimate. A single `scrobbledRef` guard covers both so each play counts once.
  - `submission=false` is a now-playing notification and is ignored. `subsonic` / `proxy` stream kinds are never auto-recorded — those clients stream *and* scrobble.
- **DLNA:** not wired for play-counts yet (no SPA controller polling the renderer). When DLNA is put back into use it gets its own position-reporting path; it must not resurrect a server-side wall-clock estimate.
- **Out of scope for v1 (tracked separately):** Navidrome play-history backfill, and federating aggregate counts between peers.

## Data quality: folder audit (#252)

Read-only diagnostic that flags untagged-compilation damage — one source folder
split across several per-artist `[Unknown Album]` entries because the files carry
no album tag.

- **`runFolderAudit(db)`** (`hub/src/library/folder-audit.ts`): pure and read-only.
  Groups `instance_tracks` by `(instance_id, dirname(path))` (path is whatever
  the source Navidrome reports — see below), finds folders spanning ≥ 2
  `instance_albums`, and proposes a regroup **only** when ≥ 2 of those albums are
  sentinel-named (`[unknown album]` / `unknown album` / empty, case-insensitive).
  Non-sentinel multi-album folders (multi-disc layouts, artist folders) are
  reported as informational clusters with `proposal: null`. Excludes non-active
  instances to match `merge.ts`. NULL-path rows are counted in per-instance
  coverage and are non-crashing at 0% coverage (older peers are NULL until their
  next sync). Resolves each album's current `unifiedReleaseGroupId` via
  `unified_release_sources → unified_releases` for click-through.
- **`GET /api/admin/hub/data-quality/folder-report`** (`routes/admin.ts`,
  owner-gated, Hub namespace only): returns the report. **Dry run only** — makes
  zero catalog changes and never touches `merge.ts`. Automatic regrouping is out
  of scope: rewriting album identity churns deterministic ids (see
  [pitfalls.md](pitfalls.md) "Merge / unified IDs").
- **Path quality depends on the source Navidrome.** Real absolute container
  paths (`/music/…`) come from **native-API player provisioning**
  (`hub/src/services/navidrome-native.ts`): `reportRealPath` is a per-player
  Navidrome setting pinned into the player record at creation, so the hub sets
  it to `true` over the native API (`POST /auth/login`, `GET`/`PUT
  /api/player`) on the `poutine-sync` record (local sync) and the
  `poutine-proxy` record (the `/proxy` identity peers' syncs actually hit —
  the proxy overwrites `c` and drops the caller's UA). Runs at boot and before
  each local sync; `syncLocal` pings first so its player record exists before
  the flip. Known window: a peer's first sync against a freshly-reset
  Navidrome can get virtual paths once, self-corrected by the next
  provisioning pass. Best-effort by design — the native API is
  unversioned/internal, so any failure logs a warning and paths degrade to
  tag-derived **virtual** paths (`Artist/Album/Title.ext`): no folder signal,
  audit degrades to "no clusters", never false proposals; per-instance
  coverage % in the report is the canary. Peers report real paths once they
  run a provisioning-capable build + re-sync. See [pitfalls.md](pitfalls.md)
  "Navidrome ops".

## Share IDs

Users copy a "Share ID" for an album or artist from its detail page and paste it into Search on any peer hub that also syncs the same underlying library.

- **Token**: bare `instance_*.remote_id` — the Navidrome id. No prefix, no encoding. Collision across unrelated Navidromes is negligible. Navidrome 0.64+ ids are 22-char base62. The 0.64 migration (#283) leaves hash-derived album/artist ids unchanged, but re-encodes legacy 32-hex MD5 album ids from pre-BFR (< 0.55) libraries — Share IDs copied before such an upgrade stop resolving.
- **Sender** (`pickAlbumShareId` / `pickArtistShareId` in `hub/src/routes/subsonic/builders.ts`): picks one source row per entity; prefers `instance_id = 'local'`, else deterministic by instance id. Returned as `shareId` on `getAlbum` / `getArtist` responses.
- **Receiver**: `/rest/search3` (`id_hits` CTE) joins through `unified_*_sources → instance_*` and matches `remote_id` alongside the name/UUID/MBID cases. If no hub the receiver syncs has the album, the search is empty (scenario D).
- **No federation RPC involved.** Resolution is a local DB lookup against data the receiver already synced via `/proxy/*`.

## Frontend Subsonic client

`frontend/src/lib/subsonic.ts`.

- All library browsing and search calls go through the native Subsonic API: `getAlbumList2`, `getArtists`, `getArtist`, `getAlbum`, `search3`.
- Auth: JWT shared with admin API. See [authentication.md](authentication.md) for token management, refresh flow, and the "do not embed JWT in art/stream URLs" rule.
- **`streamUrl(id, format, maxBitRate)`** is the export, not `currentStreamUrl`. A local variable named `currentStreamUrl` would shadow and self-reference; use a distinct name.
- Subsonic IDs are prefixed: songs `t<uuid>`, albums `al<uuid>`, artists `ar<uuid>`. These appear in URL routes (e.g. `/albums/al<uuid>`) and pass straight to `getAlbum(id)` / `getArtist(id)`.
- `SubsonicSong.durationMs` = Subsonic `duration` × 1000. Rest of the frontend uses ms.
- **`getAlbumList2` replaces the old release-group list.** Subsonic has no "release group" concept; albums are flat. The Library page fetches 500 albums and sorts client-side, except the views in `SERVER_ORDERED` (Random, Most Played, Recently Added), which keep the API order.
- **`HOME_PATH`** (`lib/paths.ts`, `/library/random`) is the default page: `/`, unknown library views, and the non-admin fallback all lead there.
- **After `POST /api/admin/hub/sync` succeeds, invalidate** `["albumList2"]`, `["artists"]`, `["admin-instance"]`, `["admin-peers"]`. Without this, the library page shows stale data until React Query's 60 s `staleTime` expires.

## Search UI

One search (#326): `SearchBox` in the top bar (`AppLayout`) writes the URL, `SearchPage` renders it. No per-page filter boxes.

- **`/search?q=…&type=artists|albums|tracks` is the only state** (`lib/search-url.ts`; no `type` = overview). Never hold results or query in component state: Back must restore the listing.
- **History**: the first commit from another page pushes, refining replaces, result-type tabs push.
- **`SearchBox` tells its own URL writes from everyone else's** (`committed`). Its own never overwrite the text (keeps a trailing space); any other navigation resets the text and cancels the pending debounce, or a late keystroke drags the user back to `/search`.
- **Scroll** is restored per history entry (`useHistoryScrollRestoration`); search results keep a 30 min `gcTime` so Back finds every loaded page. Detail pages use the hook too: `<main>` is shared, so they would otherwise open mid-scroll.
- `/` focuses the box, except while typing in a field or with an `aria-modal` element open. New modals need `aria-modal="true"`.

## SPA serving

- When `PUBLIC_DIR` is set, `buildApp()` registers `@fastify/static` with `wildcard: false` and a `setNotFoundHandler` returning `index.html` for unmatched non-API routes. API routes (`/rest/*`, `/api/*`, `/federation/*`, `/admin/*` except bare `/admin` and `/admin/`) get JSON 404 instead.
- Dev: leave `PUBLIC_DIR` unset and run Vite dev server (`pnpm dev` in `frontend/`), which proxies backend paths to `localhost:3000`.
- Docker: `hub/Dockerfile` builds the frontend and copies `frontend/dist/` into `hub/public/`; `PUBLIC_DIR=/app/hub/public` is baked in.


## Binary endpoints

`getCoverArt`, `stream`, `download` return raw bytes. `sendSubsonicError` returns HTTP 200 with a JSON envelope (correct for JSON routes), but clients of a binary endpoint interpret any 200 as image/audio, silently corrupting the result. Two rules:

1. Use `sendBinaryError(reply, httpStatus, message)` (`subsonic-response.ts`) for all error paths in the handler.
2. Register via `binaryRoute()` in `routes/subsonic/index.ts` (uses `requireSubsonicAuthBinary`) so auth failures also return real HTTP codes.

Codes: `400` bad input, `401` auth, `404` not found, `502` upstream failure.

## Navidrome integration

- **Standard Subsonic API** (`/rest/*`): `getArtists`, `getAlbum`, `stream`, `getCoverArt`, `getScanStatus`, `startScan`. Navidrome adds `lastScan` and `folderCount` to `scanStatus`; `startScan` accepts `fullScan=true` (Navidrome extension). Navidrome's native web API is used in one place only: `services/navidrome-native.ts` (`/auth/login` + `/api/player`, to set `reportRealPath` on the hub's player records). It is unversioned; failures degrade to virtual paths.
- **Navidrome scans on startup** (`Scanner.ScanOnStartup`), then every `ND_SCANNER_SCHEDULE` (`@every 1h`, overridable via `NAVIDROME_SCAN_SCHEDULE`, #296) — a quick scan (folder mtimes). Before #296 compose set `ND_SCANSCHEDULE`, which Navidrome silently ignores (the key is `Scanner.Schedule`), so no periodic scan ran; new music appeared only via the watcher, a manual scan or a restart. Federation test driver polls `POST /api/admin/hub/sync` until `local.trackCount > 0` instead of sleeping.
- **Admin bootstrap env var:** use `ND_DEVAUTOCREATEADMINPASSWORD` (NOT `ND_INITIALADMINPASSWORD`, which is a silent no-op in 0.52+). Required on a fresh volume; if `navidrome-data` already has an `InitialSetup` property row, auto-create won't re-run — wipe the volume (`clean-wipe.sh`) and restart.
- **`ND_SCANNER_PURGEMISSING=never` (set in `docker-compose.yml`, #297; was `always` per #159).** On 0.64.2 a folder unreachable during a scan is marked missing and hidden from the Subsonic API; when it comes back the next scan (quick or full) restores the rows with the **same ids** and Navidrome-side annotations. Verified on 360 tracks / 60 artists over 3 cycles of 20 artists removed, 10 album folders unreadable, and an empty root — every recovery identical ([#296 spike](https://github.com/benders/poutine/issues/296#issuecomment-6479434267), #297). #159's reason for `always` — 0.61.2 never re-walked a missing folder — no longer reproduces. `always` was actively harmful: an empty mount point or **one unreadable top-level folder** (the scanner skips its parent) purged the whole library, `scanStatus.error` stayed empty, and recovered tracks came back with new ids, stranding peers' cached remote ids. **Trade-offs:** files deleted on purpose stay as hidden `missing` rows in Navidrome's DB (Navidrome UI → Missing Files purges them); the hub still sees an outage as a shrinking library — that is the shrink guard's job (below). Switching an existing instance needs no migration.
- **Version pinned in `docker-compose.yml`** (`${NAVIDROME_IMAGE:-deluan/navidrome:x.y.z}`, #293). Dependabot (`docker-compose` ecosystem, daily, `deluan/navidrome` only) rewrites the default; CI's `federation` job tests the bump. Upstream releases can change Subsonic output under us — 0.64.0 made `coverArt` conditional and re-encoded every Navidrome id; see [pitfalls.md](pitfalls.md#navidrome-ops). Trial another release with `NAVIDROME_IMAGE=deluan/navidrome:<ver> pnpm test:federation`. **Rolling a merged bump out:** back up `navidrome-data`, then `docker compose [-p <proj> --env-file <f>] pull navidrome && … up -d --no-deps navidrome`, then confirm the hub re-syncs and local streams play. A merged bump protects nothing until the container is recreated. **0.63 → 0.64 upgrade:** Navidrome's one-way migration re-encodes most track ids (verified: unified ids, stars, play counts and album Share IDs survive, since they key on metadata hashes / unchanged album ids). Until the hub re-syncs, `track_sources` points at dead remote ids and streams fail — locally until auto-sync sees the post-upgrade scan (one full sync), on peers until their next poll (≤ 6 min). Back up `navidrome-data` first; the migration has no down path. Details: #283, error relay: #285.
- **Scanner config drift check (#296).** Navidrome silently ignores unknown/renamed `ND_*` vars, so the hub reads the effective config back — `GET /api/config/` (native API, admin, **trailing slash required**; `services/navidrome-native.ts#checkScannerConfig`) at boot and before every local sync. Warns once per process per problem when `Scanner.Schedule` is unset/`0` or `Scanner.PurgeMissing` isn't `never`; Hub admin → Instance shows the schedule and any problems (`navidrome.scanner`, `navidrome.scannerProblems` on `GET /api/admin/hub/instance`). The body holds Navidrome's whole config, some secrets unmasked — read the two fields, never log the rest. Best-effort like the player provisioning: failure = no check, never an error.
- **No credentials in the DB.** Navidrome creds live in env vars only. Navidrome runs on an internal Docker network; only the hub can reach it.

### Change detection (#296)

Navidrome has two paths: the filesystem **watcher** (inotify, `Scanner.WatcherWait` 5 s, then a targeted scan) and the **periodic quick scan** (`ND_SCANNER_SCHEDULE`). The watcher is a latency optimisation; the periodic scan is the correctness guarantee. Measured on Navidrome 0.64.2 in Linux containers (Docker Desktop VM), 363 tracks, `@every 1m`, `PURGEMISSING=never`, changes made **server-side** (not through the mount), as a NAS or another machine would:

| Case                             | Local volume        | SMB (CIFS 3.0, `soft`)                       | NFS v4 (`soft,timeo=50`)                                                 |
|----------------------------------|---------------------|----------------------------------------------|--------------------------------------------------------------------------|
| Album added                      | watcher, < 15 s     | next scheduled scan                          | next scheduled scan                                                      |
| Re-tag in place (dir mtime same) | next quick scan     | next quick scan                              | next quick scan                                                          |
| File deleted                     | hidden at next scan | hidden at next scan                          | hidden at next scan                                                      |
| Server stopped between scans     | n/a                 | scan aborts ("host is down"), catalog intact | scan aborts (EIO), catalog intact                                        |
| Server stopped **during** a scan | n/a                 | —                                            | root read fails mid-scan → **all tracks hidden**; hub shrink guard holds |
| Server back                      | n/a                 | restored, same ids                           | restored, same ids (~2 min)                                              |
| Quick scan, steady state         | ~15 ms              | ~150 ms                                      | ~60–90 ms                                                                |
| Scan during outage               | n/a                 | 5–21 s (mount timeouts)                      | 30–48 s                                                                  |

- Network mounts produce **no** inotify events for server-side changes — new music arrives at the next scheduled scan. Hourly is cheap (a 7.5k-track local library quick-scans in ~2 s); lengthen `NAVIDROME_SCAN_SCHEDULE` only for very large libraries on slow NASes.
- The quick scan caught in-place re-tags on all three, so no periodic full scan is needed.
- `hard` NFS mounts (the default) block a scan until the server returns instead of erroring — no hidden window, but no scans either. Only `soft` was measured.
- Large local libraries: the watcher needs one inotify watch per directory; raise `fs.inotify.max_user_watches` on the host if Navidrome logs watch errors.

## Library-shrink guard (#297)

A sync deletes every `instance_*` row it didn't see (`_deleteStale`), so a library that reads as empty — share unmounted, one unreadable top-level folder on Navidrome 0.64, a peer's NAS down — would delete the catalog. `library/shrink-guard.ts` judges each error-free sync **before** deleting, for local and peers alike (`readNavidromeViaProxy`):

| Previous → seen                                      | Result                          |
|------------------------------------------------------|---------------------------------|
| first sync, growth, same size                        | applied                         |
| any size → 0                                         | **held**                        |
| ≥ 100 tracks, drop > `POUTINE_SHRINK_GUARD_PERCENT`  | **held**                        |
| < 100 tracks, partial drop                           | applied (normal edit)           |

- **Counts, never ids.** Navidrome re-encodes ids (0.64 migration; `PURGEMISSING=always` recovery), so an id diff would flag a same-size library as a total loss. Previous = `instances.track_count`, which only an applied sync updates.
- **Held** = no deletions; `last_sync_ok = 0`, `last_sync_message` explains, `shrink_held_at` set, the sync result's `errors` carry it (Activity). `last_synced_at` still advances — AutoSync re-syncs whenever Navidrome's `lastScan` is newer, and would otherwise full-sync every 30 s for the whole outage. Recovery needs a fresh Navidrome scan anyway; the next sync at full size applies and clears the flag.
- **Override:** `POST /api/admin/hub/instances/:id/accept-shrink` (owner; `local` or a peer id; 409 unless a shrink is held) sets `instances.accept_shrink_once`, which lets the next sync through regardless. Any applied sync clears it, so a stale acceptance can't wave a later outage through. SPA: `features/hub-admin/ShrinkHeldBanner.tsx` in the Instance and Peers sections ("Accept removal" → accept, then `POST /sync`).
- **Visibility:** `shrinkHeldAt` on `GET /api/admin/hub/instance` (`navidrome.*`) and `/peers`; `library: "held"` + `status: "degraded"` on `/api/health`.
- **Local Navidrome unreachable** (`getArtists` fails): the local catalog is kept, instance marked offline. Peers are still wiped on unreachable — deliberate, "prefer empty over stale".
- Stars and plays survive even an accepted wipe: they key on metadata-derived unified ids, which re-attach when the tracks return (`test/shrink-guard.test.ts`).

## SQLite notes

- **Two SQLite files.** Dual-DB layout, opener locations, ownership rules and migration boundary are documented in [system-architecture.md#data-model](system-architecture.md#data-model). Boundary enforcement: [system-architecture.md#hubplayer-boundary-enforcement-221](system-architecture.md#hubplayer-boundary-enforcement-221). Schemas: `hub/src/db/schema.sql` and `hub/src/db/player-schema.sql` (both picked up by the Dockerfile `hub/src/db/*.sql` copy rule).
- **`datetime('now')` has no timezone marker.** Output: `"2026-04-10 03:54:22"` (space separator, no `Z`). JavaScript `new Date()` parses this as local time, so users west of UTC see timestamps in the future — `formatTimeAgo` returns `"just now"` forever. **Always use `strftime('%Y-%m-%dT%H:%M:%SZ', col)`** in SELECTs that return timestamps to the frontend.
- **`.sql` files are not copied by `tsc`.** The hub Dockerfile explicitly copies `hub/src/db/*.sql` → `hub/dist/db/` after `tsc`. Update the Dockerfile if new non-TS assets are added under `hub/src/`.
- **Schema or merge-logic change → resync required.** Changes to unified-table storage only take effect after `syncAll()` + merge runs.

## Docker

- **`hub/Dockerfile`** — multi-stage: `deps` (all deps) → `prod-deps` (prod-only deps, compiles native addons) → `build` (`tsc` + `vite build` + copy sql) → `runtime` (exact `node:26.x.y-slim` tag, same as `base`, no build tools — copies pre-built node_modules from `prod-deps`). Frontend `dist/` copied into `hub/public/`. `PUBLIC_DIR=/app/hub/public` baked in. `deps` and `prod-deps` run independently and can be parallelized by BuildKit.
- **`docker-compose.yml`** — hub (port `${POUTINE_HOST_PORT:-3000}`) + navidrome (internal-only, no published ports). Single service for both API and SPA. (`PEERS_CONFIG_HOST_PATH` is no longer read since v0.5.0.)
- **Native deps:** nothing compiles today. `better-sqlite3` 13+ is N-API with prebuilds inside its npm tarball, listed in `pnpm.ignoredBuiltDependencies` (pnpm ignores its `"gypfile": false` and would run `node-gyp rebuild`). `@newrelic/native-metrics` / `@newrelic/fn-inspect` are in `pnpm.onlyBuiltDependencies`; their install step picks a per-ABI prebuild. pnpm v10+ ignores build scripts by default — a new native dep goes in one list or the other. `python3 make g++` stay in `base` as the fallback for a dep without a prebuild.
- **pnpm in the image:** `npm install -g pnpm@x.y.z` — Node 25+ dropped corepack (#292). Keep the version in step with `packageManager`.
- **Rebuild after source changes.** Running containers use the compiled image, not live source. `docker compose build <service> && docker compose up -d <service>` or stale routes/assets will be served.

## Node.js version policy (#290, #292)

Run the latest patch release of a supported Node LTS line. GitHub security alerts cover lockfile packages only, never the Node runtime — so currency is the control.

- **Pin:** `hub/Dockerfile`, exact tag, both stages (`FROM node:26.x.y-slim`). The only exact pin.
- **Updates:** `.github/dependabot.yml` (`docker` ecosystem, `/hub`, daily) opens a PR for every Node 26 release — roughly monthly, about half of them security releases. `cooldown: default-days: 0` overrides GitHub's 3-day default, which would otherwise hold security releases too (#304). Merge promptly, then rebuild the live hubs (`pnpm hub:up`): a merged bump protects nothing until the container is replaced. Majors are ignored; done by hand (#292 did 22 → 26). Next: Node 26 EOL 2029-04-30 — move to the next even-numbered LTS (28) after it reaches Active LTS (Oct 2028). Check per-ABI addon prebuilds and the Dockerfile's pnpm install.
- **CI / release:** `setup-node` `node-version: "26"` + `check-latest: true` — always the newest 26.x, no second pin to drift.
- **Local:** `package.json` `engines.node` (`>=26.12.1 <27`) + `.npmrc` `engine-strict=true` — `pnpm install` refuses other majors and anything below the floor. Dependabot does not bump the floor; raise it by hand after a security release worth enforcing locally.

## Observability (New Relic APM, #3 + #277)

Optional and key-gated. #3 attaches the agent at the process level; #277 adds a narrow app-level seam for failures the hub *handles* (which the agent cannot see on its own).

- **Wiring:** `hub/docker-entrypoint.sh` (container CMD). If `NEW_RELIC_LICENSE_KEY` is set it execs `node --import newrelic/esm-loader.mjs -r newrelic hub/dist/server.js`; otherwise plain `node hub/dist/server.js` (no agent loaded at all). The hub is ESM, so both the loader hook and the CJS preload are required (`newrelic` README, "ES Modules").
- **Config is env-only** (`NEW_RELIC_NO_CONFIG_FILE=true` set by the entrypoint) — no `newrelic.cjs` in the repo or image. App name defaults to `poutine-hub-<POUTINE_INSTANCE_ID>` so each federated hub is its own APM entity. Agent log goes to stdout (`NEW_RELIC_LOG=stdout`).
- **The license key is a secret.** `.env` only (gitignored). Never in compose defaults, docs examples, or test fixtures.
- **What you get:** Fastify transaction traces, distributed tracing across `/proxy/*` peer calls (undici is instrumented), event-loop/GC/CPU via `@newrelic/native-metrics`, pino logs-in-context.
- **Native addons:** `@newrelic/native-metrics` and `@newrelic/fn-inspect` are in root `pnpm.onlyBuiltDependencies` (see Docker → Native deps). They compile in the `prod-deps` Docker stage; if compilation ever fails the agent still runs, just without VM metrics.
- **Merge worker:** workers inherit `execArgv`, so the loader also loads in `merge-worker.ts`. The agent detects non-main threads and stubs itself — harmless, but don't "fix" the worker by stripping `execArgv` without checking #3.
- **Dev / native runs:** agent is Docker-entrypoint-gated, so `pnpm dev` and `scripts/hub-native-macos.sh` never load it. To profile locally, replicate the entrypoint's env + flags by hand.

### App-level telemetry (#277)

`services/telemetry.ts` is the only place that touches the agent API. It resolves once at boot and is exposed as `app.telemetry`:

- **Same gate as the entrypoint** — no `NEW_RELIC_LICENSE_KEY`, no `import("newrelic")`, every call a no-op. Nothing downstream re-checks.
- **Never throws** — a broken agent must not fail a request; each call is wrapped.
- Three calls only (`noticeError`, `recordCustomEvent`, `recordMetric`), typed by the local ambient declaration in `src/types/newrelic.d.ts` (the package ships none and `@types/newrelic` lags). Widen both together.
- The import stays a **bare specifier**: it resolves from `hub/dist/services/` → `hub/node_modules/newrelic`, unlike the entrypoint's `-r` flag which resolves from the cwd (`/app`) and therefore needs a path specifier. Don't make one match the other.

### Navidrome fault reporting (#277)

`services/navidrome-monitor.ts` is registered as the process-wide `SubsonicClient` observer (`adapters/subsonic.ts#setSubsonicObserver`), so every local Navidrome call — from any of the per-request clients — is seen in one place:

| Outcome                       | Log                                   | APM | Counts toward degradation |
|-------------------------------|---------------------------------------|-----|---------------------------|
| success                       | —                                     | —   | resets the stream streak  |
| 4xx                           | `warn` "client-level"                 | —   | no                        |
| 200 + Subsonic error envelope | `warn` (stream paths only)            | —   | no, and no streak reset   |
| the probe's own stream calls  | — (reported via `checks`)             | —   | ignored (`tag`)           |
| 5xx or transport failure      | `error` "upstream fault"              | `noticeError` + `PoutineNavidromeError` event, **max 5/min per path** | yes |
| mid-transfer stream abort     | `error` in `routes/subsonic/stream.ts`| `noticeError` | no (headers already succeeded) |

A 4xx is a request-level problem (stale id, bad params), not a sick server — counting it would let one third-party client take the hub out of service. An envelope's code is read by the caller, not the observer, so it is treated like a 4xx; the library-wide case is the stream probe's to catch. Probe traffic carries `observerTag` and is skipped, or a probe success on the smallest file would reset the streak while real traffic kept failing. `ERR_STREAM_PREMATURE_CLOSE` is normal listener behavior (skip, seek, tab close) and is never reported (#263).

State changes go out as the `PoutineNavidromeHealth` custom event on each `ok` ↔ `degraded` **edge** (roughly one per incident, not per sample), alongside a `Custom/Poutine/Navidrome/Degraded` gauge recorded on every probe. A background watchdog probes every `NAVIDROME_HEALTH_INTERVAL_MS` (60 s default, unref'd) so an outage reaches New Relic with no Synthetic monitor configured, and the first `/api/health/ready` call is answered warm. It starts in the `isMain` entrypoint, never in `buildApp` — the test harness builds apps against no live Navidrome and must make no network calls on a timer.

Alerting suggestions: NRQL on `PoutineNavidromeHealth WHERE status = 'degraded'`, or a Synthetic monitor on `/api/health/ready` (non-2xx = alert).

## Release process

Tag-triggered. `.github/workflows/release.yml` fires on `v*.*.*` pushes, verifies the tag matches `package.json`, builds multi-arch (`linux/amd64,linux/arm64`), pushes to `ghcr.io/benders/poutine`, and creates a GitHub Release. Version is propagated to `hub/package.json`, `frontend/package.json`, and `hub/src/version.ts` by `scripts/sync-version.mjs` via the root `package.json` `version` lifecycle hook — developers run `pnpm version <bump>` locally, never edit versions manually. Operator-facing instructions live in `README.md#cutting-a-release`.

## Three-hub federation test

- `pnpm test:federation` → `test/federation/run.sh`. Starts hub-a (3011), hub-b (3012), hub-c (3013) as separate Compose projects (`-p poutine-fed-a/b/c`) from the same `docker-compose.yml`, each with its own `--env-file`. The harness exports `POUTINE_IMAGE=poutine-federation-test:local` (compose default: `ghcr.io/benders/poutine:latest`) so its `up --build` never retags the image live hubs run (#310); `FEDERATION_TEST_IMAGE` overrides the test tag.
- Shared external Docker network `poutine-federation-test`; containers connected with DNS aliases `hub-a`/`hub-b`/`hub-c` matching peer URLs in `test/federation/peers-{a,b,c}.yaml`.
- Committed test keypairs (`test/federation/keys/`) are seeded into each project's `hub-data` volume via a throwaway `alpine` container before `up`. Each hub boots with a known identity.
- All three instances are fully-connected peers. Test verifies hub-a sees albums from all three and can stream tracks federated from both b and c. Ports 3011–3013 avoid conflicting with live instances on 3001–3003.
- **Ed25519 keys:** PKCS8 PEM for private. Public-key spec is `ed25519:<base64>` where base64 encodes the raw 32-byte key (last 32 bytes of SPKI DER). Canonical encoding: `hub/src/federation/signing.ts::loadOrCreatePrivateKey`.

## Local cluster setup

Mirrors the federation test pattern. `test/local-cluster/run.sh` starts three Compose projects (`cd-rips`, `digital-purchases`, `other`) from `docker-compose.yml`, creates a shared Docker network `poutine-local-cluster`, connects hubs with DNS aliases `hub-a`/`hub-b`/`hub-c`. Reuses `test/federation/keys/`.

Manual startup without the script requires creating the network and connecting containers:

```bash
docker network create poutine-local-cluster
docker network connect --alias hub-a poutine-local-cluster cd-rips-hub-1
# ...etc
```

## Sonos and DLNA

Both are optional Player sinks living under the Hub/Player boundary documented in [system-architecture.md](system-architecture.md). Implementation, protocol, runtime toggles and testing references are in their own docs — do not duplicate here.

- **Sonos casting** (#108) — [sonos.md](sonos.md).
- **DLNA MediaServer** (#175) — [dlna.md](dlna.md).

## Testing notes

- **`*.integration.test.ts` excluded from CI.** `vitest.config.ts` has the exclude glob. Integration tests that hit real external servers (e.g. `subsonic.integration.test.ts`) are manual-run only.
- **Stream route tests need a real HTTP server for the fake Navidrome.** `/rest/stream` uses `reply.raw.writeHead()` + `nodeStream.pipe(reply.raw)` and `SubsonicClient.stream()` calls real `fetch()`. Fastify inject captures the piped bytes correctly, but upstream is a real HTTP request, so the fake must be `http.createServer` bound to a random port. Pattern: `hub/test/stream.test.ts`.
- **Source selection tests: use distinct byte payloads per fake Navidrome** (e.g. `FAKE_AUDIO_LOCAL` vs `FAKE_AUDIO_PEER` differing in trailing bytes) and assert `res.rawPayload` equals the expected buffer. More unambiguous than checking content-type. Two-hub setup helper: `buildSharedTrackSetup` in `hub/test/stream.test.ts`.
