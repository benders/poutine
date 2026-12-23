import { DEFAULT_SHRINK_GUARD_PERCENT } from "./library/shrink-guard.js";

export interface Config {
  port: number;
  host: string;
  databasePath: string;
  /**
   * Player database path (`player.db`). Optional override; defaults to a
   * sibling of `databasePath` (see `db/player-db.ts#defaultPlayerDbPath`).
   * Introduced in #215 (Phase 1 of #212) — Player BE owns this file
   * exclusively.
   */
  playerDatabasePath: string | undefined;
  jwtSecret: string;
  jwtAccessExpiresIn: string;
  jwtRefreshExpiresIn: string;
  syncIntervalMs: number;
  /**
   * Library-shrink guard (#297): a sync that would drop more than this
   * percentage of an instance's tracks is held instead of applied. 0 disables.
   */
  shrinkGuardPercent: number;
  instanceTimeoutMs: number;
  instanceConcurrency: number;
  // Phase 1: bundled Navidrome + peer federation config.
  navidromeUrl: string;
  navidromeUsername: string;
  navidromePassword: string;
  poutineInstanceId: string;
  poutinePrivateKeyPath: string;
  poutinePasswordKeyPath: string;
  poutineOwnerUsername: string;
  poutineOwnerPassword: string;
  // Optional: path to a directory of static frontend files to serve.
  // When set, the hub serves the SPA at / in addition to all API routes.
  // Leave unset in dev — the Vite dev server handles the frontend instead.
  staticDir: string | undefined;
  // Optional: Last.fm API key for artist images and metadata
  lastFmApiKey: string | undefined;
  // fanart.tv: project API key (defaults to bundled Poutine key) + optional
  // personal client_key for faster image updates. Base URL is overridable for
  // tests.
  fanartTvProjectKey: string;
  fanartTvPersonalKey: string | undefined;
  fanartTvBaseUrl: string;
  // Optional: overrides the persisted art_cache_max_bytes setting on every
  // boot. Useful for test clusters where you want a tiny cap regardless of
  // what's stored in the DB.
  artCacheMaxBytes: number | undefined;
  // Sonos casting (issue #108). Requires network_mode: host so SSDP
  // multicast works. The LAN-reachable base URL Sonos + DLNA devices use
  // to fetch streams now lives in the `settings` table under `lan_url`
  // (issue #209) — admin-toggleable, no restart needed. See
  // services/sonos-settings.ts.
  //
  // The enabled flag and volume cap are runtime-configurable from the admin
  // UI and persisted in the `settings` table (issue #184). `sonosEnabled`
  // here is the *first-boot seed* used when no setting row exists yet —
  // useful for tests and programmatic boot. Env (`SONOS_ENABLED`) is
  // intentionally not read.
  sonosEnabled: boolean;
  /** First-boot seed for the `lan_url` setting. Tests use this; production
   *  boots leave it empty and operators set the URL from the admin UI. */
  initialLanUrl: string | undefined;
  sonosDiscoveryIntervalMs: number;
  // DLNA MediaServer (issue #175). Off by default. Shares the runtime
  // `lan_url` setting (#209) with Sonos casting and requires the same host
  // networking override. Stream endpoint is open on the LAN — gate by
  // network reachability, not by user identity (DLNA has no notion of one).
  dlnaEnabled: boolean;
  dlnaFriendlyName: string;
  /**
   * Navidrome health (#277). The readiness probe behind `/api/health/ready`
   * pulls a byte range off a real local track to prove audio actually flows;
   * set `NAVIDROME_STREAM_PROBE=false` to reduce readiness to ping + DB only
   * (the stream leg then reports `skipped`).
   */
  navidromeStreamProbeEnabled: boolean;
  /**
   * Cadence of the background health watchdog — the probe that makes a
   * degraded Navidrome visible in New Relic without a Synthetic monitor.
   * Started only from the real entrypoint, never in tests.
   */
  navidromeHealthIntervalMs: number;
  /**
   * Test-only escape hatch: when true, never bind the DLNA SSDP advertiser
   * to UDP 1900, even if `lan_url` is set. Lets the dlna-http integration
   * test exercise `/dlna/control/content-directory` (which needs a non-empty
   * `lan_url` to emit `res@uri`) without fighting `dlna-ssdp.integration.test.ts`
   * for the multicast socket.
   */
  dlnaSkipSsdp?: boolean;
  /**
   * Reverse-proxy trust (#315), passed to Fastify as `trustProxy`. Decides
   * what `request.ip` is, and therefore what the auth rate limits key on.
   * `false` behind a proxy puts every client in one bucket.
   */
  trustProxy: boolean | string;
  /**
   * Origins allowed to make **credentialed** cross-origin requests (#315).
   * Empty by default: the SPA is same-origin. `/rest/*` is separate — it
   * always answers credential-less CORS for browser Subsonic clients.
   */
  corsAllowedOrigins: string[];
}

/**
 * `TRUST_PROXY` → Fastify's `trustProxy`. Unset / `false` = trust nothing
 * (`request.ip` is the socket peer). `true` = trust every hop (spoofable
 * unless the proxy overwrites `X-Forwarded-For`). Anything else = a
 * comma-separated list of proxy addresses, CIDRs, or the `proxy-addr` names
 * `loopback` / `linklocal` / `uniquelocal`. See docs/hub-internals.md.
 *
 * A bare hop count is refused: Fastify fails closed on one (it cannot
 * validate the immediate peer), which would silently trust nothing.
 */
export function parseTrustProxy(raw: string | undefined): boolean | string {
  const v = raw?.trim() ?? "";
  if (v === "" || v.toLowerCase() === "false") return false;
  if (v.toLowerCase() === "true") return true;
  if (/^\d+$/.test(v)) {
    throw new Error(
      "TRUST_PROXY: a hop count is not supported — list the proxy's address or CIDR (e.g. `loopback,uniquelocal`), or use `true`",
    );
  }
  return v;
}

/**
 * `CORS_ALLOWED_ORIGINS` — comma-separated exact origins, e.g.
 * `https://a.example`. These get credentialed access, so wildcards, `null` and
 * anything that is not a bare http(s) origin fail the boot instead of being
 * passed to the CORS plugin (which turns a listed `*` into allow-any).
 */
export function parseOrigins(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.length > 0)
    .map((o) => {
      const url = URL.canParse(o) ? new URL(o) : undefined;
      if (
        !url ||
        o.includes("*") ||
        !["http:", "https:"].includes(url.protocol) ||
        url.href !== `${url.origin}/`
      ) {
        throw new Error(
          `CORS_ALLOWED_ORIGINS: "${o}" is not an exact origin — use scheme://host[:port], no wildcard or path`,
        );
      }
      return url.origin;
    });
}

function requireInProd(name: string, value: string | undefined): string {
  if (!value && process.env.NODE_ENV === "production") {
    throw new Error(`${name} environment variable is required in production`);
  }
  return value || "";
}

/** 0–100, default 20; anything unparseable falls back to the default. */
function parseShrinkGuardPercent(raw: string | undefined): number {
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : DEFAULT_SHRINK_GUARD_PERCENT;
}

export function loadConfig(): Config {
  return {
    port: parseInt(process.env.PORT || "3000", 10),
    host: process.env.HOST || "0.0.0.0",
    databasePath: process.env.DATABASE_PATH || "./data/poutine.db",
    playerDatabasePath: process.env.PLAYER_DATABASE_PATH || undefined,
    jwtSecret: "",
    jwtAccessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN || "15m",
    jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || "7d",
    syncIntervalMs: parseInt(
      process.env.SYNC_INTERVAL_MS || String(6 * 60 * 60 * 1000),
      10
    ),
    shrinkGuardPercent: parseShrinkGuardPercent(
      process.env.POUTINE_SHRINK_GUARD_PERCENT,
    ),
    instanceTimeoutMs: parseInt(
      process.env.INSTANCE_TIMEOUT_MS || "10000",
      10
    ),
    instanceConcurrency: parseInt(
      process.env.INSTANCE_CONCURRENCY || "3",
      10
    ),
    navidromeUrl: process.env.NAVIDROME_URL || "http://navidrome:4533",
    navidromeUsername: requireInProd(
      "NAVIDROME_USERNAME",
      process.env.NAVIDROME_USERNAME
    ),
    navidromePassword: requireInProd(
      "NAVIDROME_PASSWORD",
      process.env.NAVIDROME_PASSWORD
    ),
    poutineInstanceId: requireInProd(
      "POUTINE_INSTANCE_ID",
      process.env.POUTINE_INSTANCE_ID
    ),
    poutinePrivateKeyPath:
      process.env.POUTINE_PRIVATE_KEY_PATH || "./data/poutine_ed25519.pem",
    poutinePasswordKeyPath:
      process.env.POUTINE_PASSWORD_KEY_PATH || "./data/poutine_password_key",
    poutineOwnerUsername: requireInProd(
      "POUTINE_OWNER_USERNAME",
      process.env.POUTINE_OWNER_USERNAME
    ),
    poutineOwnerPassword: requireInProd(
      "POUTINE_OWNER_PASSWORD",
      process.env.POUTINE_OWNER_PASSWORD
    ),
    staticDir: process.env.PUBLIC_DIR || undefined,
    lastFmApiKey: process.env.LASTFM_API_KEY || undefined,
    fanartTvProjectKey:
      process.env.FANARTTV_API_KEY || "dd4c8d4d423b6bae65169cd5a6339d3f",
    fanartTvPersonalKey: process.env.FANARTTV_CLIENT_KEY || undefined,
    fanartTvBaseUrl:
      process.env.FANARTTV_API_URL || "https://webservice.fanart.tv/v3.2",
    artCacheMaxBytes: process.env.ART_CACHE_MAX_BYTES
      ? parseInt(process.env.ART_CACHE_MAX_BYTES, 10)
      : undefined,
    // First-boot seed only — runtime state lives in the `settings` table.
    // See SonosSettings in services/sonos-settings.ts.
    sonosEnabled: false,
    initialLanUrl: undefined,
    sonosDiscoveryIntervalMs: parseInt(
      process.env.SONOS_DISCOVERY_INTERVAL_MS || "30000",
      10,
    ),
    navidromeStreamProbeEnabled: process.env.NAVIDROME_STREAM_PROBE !== "false",
    navidromeHealthIntervalMs: parseInt(
      process.env.NAVIDROME_HEALTH_INTERVAL_MS || "60000",
      10,
    ),
    dlnaEnabled: process.env.DLNA_ENABLED === "true",
    dlnaFriendlyName: process.env.DLNA_FRIENDLY_NAME || "Poutine",
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    corsAllowedOrigins: parseOrigins(process.env.CORS_ALLOWED_ORIGINS),
  };
}
