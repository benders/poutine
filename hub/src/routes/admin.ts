import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import { verifyPassword, setPassword, getStoredPassword } from "../auth/passwords.js";
import { verifyRefreshToken } from "../auth/jwt.js";
import {
  issueSession,
  clearRefreshCookie,
  clearSessionCookies,
  revokeUserSessions,
} from "../auth/session.js";
import { clientAddress } from "../auth/rate-limit.js";
import { syncAll } from "../library/sync.js";
import { SyncOperationService } from "../services/sync-operations.js";
import { StreamTrackingService } from "../services/stream-tracking.js";
import { runMergePipelineAsync } from "../library/merge-pipeline.js";
import { runFolderAudit } from "../library/folder-audit.js";
import { getLastScannerConfig, scannerConfigProblems } from "../services/navidrome-native.js";
import { SubsonicClient } from "../adapters/subsonic.js";
import { APP_VERSION, FEDERATION_API_VERSION, USER_AGENT } from "../version.js";
import { peerFetch, readBodyCapped } from "../federation/peer-fetch.js";
import { checkPeerUrlSafe } from "../federation/url-safety.js";
import {
  createInvitation,
  encodeInvitation,
  decodeInvitation,
  verifyInvitationSignature,
  isInvitationNonce,
  signInviteeProof,
} from "../federation/invitations.js";
import {
  createUserInvite,
  encodeUserInvite,
  recordUserInvite,
  revokeUserInvite,
  inviteState,
  type UserInviteRow,
} from "../services/user-invites.js";
import { randomUUID } from "node:crypto";
import { normalizeLanUrl } from "../services/sonos-settings.js";
import { requireAuth, authenticateSession } from "../auth/middleware.js";
import {
  createTombstone,
  isPlausiblePastDate,
  tombstoneVerdict,
} from "../federation/tombstones.js";
import type { PeerLifecycle } from "../federation/peers.js";
import { SYSTEM_USERNAME } from "../db/system-user.js";

declare module "fastify" {
  interface FastifyRequest {
    adminUsername: string;
    userId: string;
    isAdmin: boolean;
  }
}

/**
 * Best-effort public origin of this hub, used when the caller doesn't supply
 * one. Honors the reverse-proxy headers Fastify already trusts; the SPA sends
 * an explicit `baseUrl` (its own origin) in practice.
 */
function requestOrigin(request: FastifyRequest): string {
  const proto =
    (request.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0] ??
    request.protocol;
  const host =
    (request.headers["x-forwarded-host"] as string | undefined)?.split(",")[0] ??
    request.headers.host ??
    "localhost";
  return `${proto}://${host}`;
}

async function requireOwner(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const session = await authenticateSession(request);
  if (!("user" in session)) {
    return void reply.code(session.code).send({ error: session.error });
  }
  if (!session.user.isAdmin) {
    return void reply.code(403).send({ error: "Admin access required" });
  }
  request.userId = session.user.id;
  request.isAdmin = true;
  request.adminUsername = session.user.username;
}

/** A `users` row an admin mutation may target. */
interface TargetUser {
  id: string;
  username: string;
  is_admin: number;
}

/** Either the loaded target row, or the reply the caller should send instead. */
type TargetLookup = { user: TargetUser } | { code: number; error: string };

/**
 * Load the target of an admin-initiated mutation of another user's row and
 * apply the guards those endpoints share (#274). Every guard lives here so
 * adding one cannot be half-applied across the three call sites.
 *
 * - `__system__` is never a target. It is hidden from `GET /users` and exists
 *   only so `instances.owner_id`'s FK has a row to point at.
 * - `selfError` rejects `id === request.userId`. Set on demote and delete;
 *   *not* on the password endpoint, where an admin may target their own id.
 * - `protectOwner` rejects the `POUTINE_OWNER_USERNAME` row. Losing it is
 *   permanent — `seedOwner` re-seeds only when the table holds no real
 *   accounts, and `reset-password.sh` errors on a missing user — and the DLNA
 *   browse path authenticates as that account's u+p (`HubSubsonicCaller` with
 *   no `asUser`), so a delete silently blanks the whole DLNA library.
 */
function loadTargetUser(
  request: FastifyRequest,
  id: string,
  opts: { selfError?: string; protectOwner?: boolean } = {},
): TargetLookup {
  const { config, db } = request.server;

  if (opts.selfError && id === request.userId) {
    return { code: 400, error: opts.selfError };
  }

  const user = db
    .prepare("SELECT id, username, is_admin FROM users WHERE id = ?")
    .get(id) as TargetUser | undefined;
  if (!user) {
    return { code: 404, error: "User not found" };
  }

  if (user.username === SYSTEM_USERNAME) {
    return { code: 400, error: "Cannot modify the system placeholder user" };
  }
  if (
    opts.protectOwner &&
    config.poutineOwnerUsername &&
    user.username === config.poutineOwnerUsername
  ) {
    return {
      code: 400,
      error:
        "Cannot demote or delete the hub owner account " +
        "(POUTINE_OWNER_USERNAME) — it is not recoverable and internal " +
        "services authenticate as it",
    };
  }

  return { user };
}

/**
 * Admins other than `excludeId`. The self-guard alone does not keep an admin
 * alive: `requireOwner` reads `is_admin` in the preHandler, so two admins who
 * both pass authorization before either write lands can demote or delete each
 * other and leave the hub with none — after which no `requireOwner` route is
 * reachable and recovery is manual SQL. This count runs in the handler body,
 * synchronously with the write, so the second request observes the first.
 *
 * Exported for its own test: the state it guards against — actor authorized,
 * target now the sole admin — is not reachable through a single request, so
 * `admin-routes.test.ts` asserts it directly rather than racing two injects.
 */
export function otherAdminCount(request: FastifyRequest, excludeId: string): number {
  const row = request.server.db
    .prepare(
      "SELECT COUNT(*) AS count FROM users WHERE is_admin = 1 AND id != ?",
    )
    .get(excludeId) as { count: number };
  return row.count;
}

// Auth endpoints. Mounted at all three admin prefixes so /login, /refresh,
// /logout, and /me are reachable from any namespace. The refresh-token cookie
// is hard-bound to path `/admin/refresh` for backward compatibility with
// browser sessions that pre-date the namespace split (#226).
/** What each `/federation/handshake` refusal means to the invitee's admin. */
const HANDSHAKE_REFUSALS: Record<number, string> = {
  400: "the invitation or this hub's URL is not acceptable to it",
  403: "the invitation is for another URL, or it has removed this hub",
  404: "it does not know this invitation",
  409: "the invitation was already used, this hub's version is too old, or its instance id is taken",
  410: "the invitation has expired",
  429: "too many attempts, try again later",
  502: "it could not reach this hub at the URL given",
};

export const authRoutes: FastifyPluginAsync = async (app) => {
  // POST /admin/login
  app.post<{ Body: { username?: string; password?: string } }>(
    "/login",
    async (request, reply) => {
      const { username, password } = request.body ?? {};
      if (
        typeof username !== "string" ||
        typeof password !== "string" ||
        !username ||
        !password
      ) {
        return reply.code(400).send({ error: "Username and password required" });
      }

      const address = clientAddress(request);
      const retryAfter = app.authThrottle.blockedFor(address, username);
      if (retryAfter > 0) {
        return reply
          .code(429)
          .header("retry-after", retryAfter)
          .send({ error: "Too many failed attempts. Try again later." });
      }

      const user = app.db
        .prepare(
          "SELECT id, username, password_enc, is_admin, token_version FROM users WHERE username = ?",
        )
        .get(username) as
        | {
            id: string;
            username: string;
            password_enc: string;
            is_admin: number;
            token_version: number;
          }
        | undefined;

      const valid = verifyPassword(
        user?.password_enc || app.decoyPasswordEnc,
        password,
        app.passwordKey,
      );
      if (!user || !valid) {
        app.authThrottle.recordFailure(address, username);
        return reply.code(401).send({ error: "Invalid credentials" });
      }
      app.authThrottle.recordSuccess(address, username);

      // #232: non-admins can now log in to the SPA — they get a regular
      // session and the same Subsonic creds. Admin-only routes still 403
      // them via `requireOwner` on every other endpoint.
      const isAdmin = user.is_admin === 1;

      const accessToken = await issueSession(request, reply, {
        id: user.id,
        tokenVersion: user.token_version,
      });

      // Return the plaintext password to the SPA so it can authenticate
      // /rest/* via Subsonic u+t+s. The SPA stashes these in localStorage.
      // See docs/authentication.md.
      const plaintext = getStoredPassword(user.password_enc, app.passwordKey);
      return {
        user: { id: user.id, username: user.username, isAdmin },
        accessToken,
        subsonicCredentials: plaintext
          ? { username: user.username, password: plaintext }
          : null,
      };
    },
  );

  // POST /admin/refresh
  app.post("/refresh", async (request, reply) => {
    const refreshToken = request.cookies?.refresh_token;
    if (!refreshToken) {
      return reply.code(401).send({ error: "No refresh token" });
    }
    try {
      const { userId, tokenVersion } = await verifyRefreshToken(
        refreshToken,
        app.config,
      );
      const user = app.db
        .prepare("SELECT id, token_version FROM users WHERE id = ?")
        .get(userId) as { id: string; token_version: number } | undefined;
      if (!user) {
        clearRefreshCookie(reply);
        return reply.code(401).send({ error: "User not found" });
      }
      // Revoked: password change, admin-status change or logout since mint.
      if (user.token_version !== tokenVersion) {
        throw new Error("Token version mismatch");
      }
      const accessToken = await issueSession(request, reply, {
        id: user.id,
        tokenVersion: user.token_version,
      });
      return { accessToken };
    } catch {
      clearRefreshCookie(reply);
      return reply.code(401).send({ error: "Invalid or expired refresh token" });
    }
  });

  // POST /admin/logout — ends this session AND every other session of the
  // same user: there is no per-session state, so revocation is per user
  // (#315). Without a valid access token there is nobody to revoke for; the
  // cookies are still cleared.
  app.post("/logout", async (request, reply) => {
    const session = await authenticateSession(request);
    if ("user" in session) revokeUserSessions(app.db, session.user.id);
    clearSessionCookies(reply);
    return reply.code(204).send();
  });

  // GET /admin/me — readable by any logged-in user (#232). The response
  // includes `isAdmin` so the SPA can hide admin-only nav.
  app.get("/me", { preHandler: requireAuth }, async (request) => {
    const user = app.db
      .prepare(
        "SELECT id, username, is_admin, created_at FROM users WHERE id = ?",
      )
      .get(request.userId) as {
      id: string;
      username: string;
      is_admin: number;
      created_at: string;
    };
    return {
      id: user.id,
      username: user.username,
      isAdmin: user.is_admin === 1,
      createdAt: user.created_at,
    };
  });
};

// Hub-owned admin endpoints: users, peers, sync, instance, cache, activity,
// activity-retention settings. Mounted only at /api/admin/hub/* (#226).
export const hubAdminRoutes: FastifyPluginAsync = async (app) => {
  // GET /admin/users
  app.get("/users", { preHandler: requireOwner }, async () => {
    const users = app.db
      .prepare(
        "SELECT id, username, is_admin, created_at FROM users WHERE username != ? ORDER BY created_at ASC",
      )
      .all(SYSTEM_USERNAME) as Array<{
      id: string;
      username: string;
      is_admin: number;
      created_at: string;
    }>;
    return users.map((u) => ({
      id: u.id,
      username: u.username,
      isAdmin: u.is_admin === 1,
      createdAt: u.created_at,
    }));
  });

  // POST /admin/users — create a guest user
  app.post<{ Body: { username?: string; password?: string } }>(
    "/users",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { username, password } = request.body ?? {};
      if (!username || !password) {
        return reply.code(400).send({ error: "Username and password required" });
      }
      // `__system__` is load-bearing: `GET /users` hides it and every user
      // mutation refuses it. Letting an admin claim the name would create a
      // usable account that is invisible in the UI and undeletable via the
      // API, and that `seedOwner` does not count as a real user (#274).
      if (username === SYSTEM_USERNAME) {
        return reply.code(400).send({ error: "Username is reserved" });
      }
      if (password.length < 8) {
        return reply
          .code(400)
          .send({ error: "Password must be at least 8 characters" });
      }

      const existing = app.db
        .prepare("SELECT id FROM users WHERE username = ?")
        .get(username);
      if (existing) {
        return reply.code(409).send({ error: "Username already taken" });
      }

      const enc = setPassword(password, app.passwordKey);
      const id = crypto.randomUUID();
      app.db
        .prepare(
          "INSERT INTO users (id, username, password_enc, is_admin) VALUES (?, ?, ?, 0)",
        )
        .run(id, username, enc);

      return reply.code(201).send({ id, username, isAdmin: false });
    },
  );

  // PUT /admin/users/:id/password — admin sets any user's password
  app.put<{ Params: { id: string }; Body: { password?: string } }>(
    "/users/:id/password",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { id } = request.params;
      const { password } = request.body ?? {};
      if (!password) {
        return reply.code(400).send({ error: "Password required" });
      }
      if (password.length < 8) {
        return reply
          .code(400)
          .send({ error: "Password must be at least 8 characters" });
      }

      // No `selfError`: an admin may re-set their own password here.
      const target = loadTargetUser(request, id);
      if (!("user" in target)) {
        return reply.code(target.code).send({ error: target.error });
      }

      const enc = setPassword(password, app.passwordKey);
      // The version bump revokes the target's outstanding JWTs (#315) — a
      // password reset that left a stolen session alive would not be one.
      const { token_version: tokenVersion } = app.db
        .prepare(
          "UPDATE users SET password_enc = ?, token_version = token_version + 1 WHERE id = ? RETURNING token_version",
        )
        .get(enc, id) as { token_version: number };

      // An admin re-setting their own password keeps this browser signed in:
      // fresh cookies under the new version. Their other sessions are gone,
      // and the SPA's stale bearer token recovers through /admin/refresh.
      if (id === request.userId) {
        await issueSession(request, reply, { id, tokenVersion });
      }

      return reply.code(204).send();
    },
  );

  // PUT /admin/users/:id/admin — grant or revoke admin on another user (#274).
  // Neither self, the `__system__` placeholder, nor the config-seeded owner is
  // a valid target; a demotion that would leave zero admins is refused.
  app.put<{ Params: { id: string }; Body: { isAdmin?: boolean } }>(
    "/users/:id/admin",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { id } = request.params;
      const { isAdmin } = request.body ?? {};
      if (typeof isAdmin !== "boolean") {
        return reply.code(400).send({ error: "isAdmin (boolean) required" });
      }
      // Only a *demotion* of the owner is refused — promoting it back is the
      // recovery path if the row ever ends up non-admin.
      const target = loadTargetUser(request, id, {
        selfError: "Cannot change your own admin status",
        protectOwner: !isAdmin,
      });
      if (!("user" in target)) {
        return reply.code(target.code).send({ error: target.error });
      }
      if (
        !isAdmin &&
        target.user.is_admin === 1 &&
        otherAdminCount(request, id) === 0
      ) {
        return reply
          .code(400)
          .send({ error: "Cannot demote the last remaining admin" });
      }

      app.db
        .prepare(
          "UPDATE users SET is_admin = ?, token_version = token_version + 1, updated_at = datetime('now') WHERE id = ?",
        )
        .run(isAdmin ? 1 : 0, id);

      return reply.code(204).send();
    },
  );

  // DELETE /admin/users/:id — an admin may delete any user but themselves
  // (#274), including other admins, but not the config-seeded owner and not
  // the last remaining admin.
  app.delete<{ Params: { id: string } }>(
    "/users/:id",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { id } = request.params;
      const target = loadTargetUser(request, id, {
        selfError: "Cannot delete your own account",
        protectOwner: true,
      });
      if (!("user" in target)) {
        return reply.code(target.code).send({ error: target.error });
      }
      if (target.user.is_admin === 1 && otherAdminCount(request, id) === 0) {
        return reply
          .code(400)
          .send({ error: "Cannot delete the last remaining admin" });
      }

      // `instances.owner_id` has no ON DELETE CASCADE (deliberately — losing
      // the peer registry with a user account would be catastrophic), so a
      // user who owns instance rows would fail the FK check on delete. The
      // seeded first user owns `local`, which makes that the common case once
      // admins are deletable. Reassign to the acting admin instead.
      app.db.transaction(() => {
        app.db
          .prepare("UPDATE instances SET owner_id = ? WHERE owner_id = ?")
          .run(request.userId, id);
        app.db.prepare("DELETE FROM users WHERE id = ?").run(id);
      })();

      return reply.code(204).send();
    },
  );

  // ── User invitations (#272) ───────────────────────────────────────────────
  // The user-facing mirror of the peer invite flow below: issue a signed,
  // expiring, single-use URL instead of typing a password on someone's behalf.
  // Redemption is public and lives in routes/invites.ts.

  // POST /admin/user-invites — issue an invite
  app.post<{
    Body: {
      expiresInSec?: number;
      suggestedUsername?: string;
      isAdmin?: boolean;
      note?: string;
      baseUrl?: string;
    };
  }>("/user-invites", { preHandler: requireOwner }, async (request, reply) => {
    const { expiresInSec, suggestedUsername, isAdmin, note, baseUrl } =
      request.body ?? {};

    const signed = createUserInvite({
      key: app.userInviteKey,
      expiresInSec,
      suggestedUsername: suggestedUsername?.trim() || null,
      isAdmin: isAdmin === true,
    });
    const token = encodeUserInvite(signed);
    const id = recordUserInvite(app.db, {
      signed,
      token,
      createdBy: request.userId,
      note: note?.trim() || null,
    });

    // The token rides in the fragment: it never reaches the server on a GET,
    // so it stays out of access logs and Referer headers.
    const base = (baseUrl ?? requestOrigin(request)).replace(/\/+$/, "");
    return reply.code(201).send({
      id,
      url: `${base}/invite#${token}`,
      token,
      expiresAt: signed.payload.expires_at,
      isAdmin: signed.payload.is_admin,
      suggestedUsername: signed.payload.suggested_username,
    });
  });

  // GET /admin/user-invites — never returns the token; only its hash is stored
  app.get("/user-invites", { preHandler: requireOwner }, async () => {
    const rows = app.db
      .prepare(
        `SELECT i.*, u.username AS consumed_by_username, c.username AS created_by_username
           FROM user_invitations i
           LEFT JOIN users u ON u.id = i.consumed_by_id
           LEFT JOIN users c ON c.id = i.created_by
          ORDER BY i.issued_at DESC`,
      )
      .all() as Array<
      UserInviteRow & {
        consumed_by_username: string | null;
        created_by_username: string | null;
      }
    >;
    return rows.map((r) => ({
      id: r.id,
      state: inviteState(r),
      suggestedUsername: r.suggested_username,
      isAdmin: r.is_admin === 1,
      note: r.note,
      createdBy: r.created_by_username,
      issuedAt: r.issued_at,
      expiresAt: r.expires_at,
      consumedAt: r.consumed_at,
      consumedBy: r.consumed_by_username,
      revokedAt: r.revoked_at,
    }));
  });

  // DELETE /admin/user-invites/:id — revoke an outstanding invite
  app.delete<{ Params: { id: string } }>(
    "/user-invites/:id",
    { preHandler: requireOwner },
    async (request, reply) => {
      const row = app.db
        .prepare("SELECT id FROM user_invitations WHERE id = ?")
        .get(request.params.id);
      if (!row) return reply.code(404).send({ error: "Invitation not found" });
      if (!revokeUserInvite(app.db, request.params.id)) {
        return reply
          .code(409)
          .send({ error: "Invitation is already consumed or revoked" });
      }
      return reply.code(204).send();
    },
  );

  // GET /admin/instance — returns identity and local Navidrome status
  app.get("/instance", { preHandler: requireOwner }, async () => {
    const local = app.db
      .prepare(`SELECT status, track_count, last_sync_ok, last_sync_message,
          strftime('%Y-%m-%dT%H:%M:%SZ', shrink_held_at) as shrink_held_at,
          strftime('%Y-%m-%dT%H:%M:%SZ', last_synced_at) as last_synced_at,
          strftime('%Y-%m-%dT%H:%M:%SZ', last_seen) as last_seen
        FROM instances WHERE id = 'local'`)
      .get() as { status: string; track_count: number; last_synced_at: string | null; last_seen: string | null; last_sync_ok: number | null; last_sync_message: string | null; shrink_held_at: string | null } | undefined;

    const naviClient = new SubsonicClient({
      url: app.config.navidromeUrl,
      username: app.config.navidromeUsername,
      password: app.config.navidromePassword,
    });

    let scanStatus: { scanning: boolean; count: number; folderCount: number; lastScan: string | null } | null = null;
    try {
      scanStatus = await naviClient.getScanStatus();
    } catch {
      // Navidrome unreachable — leave as null
    }

    const localStats = app.db
      .prepare<[], { track_count: number; artist_count: number; album_count: number }>(`
        SELECT
          COUNT(DISTINCT ts.unified_track_id) AS track_count,
          COUNT(DISTINCT ut.artist_id)        AS artist_count,
          COUNT(DISTINCT ut.release_id)       AS album_count
        FROM track_sources ts
        JOIN unified_tracks ut ON ts.unified_track_id = ut.id
        WHERE ts.instance_id = 'local'
      `)
      .get() ?? { track_count: 0, artist_count: 0, album_count: 0 };

    return {
      instanceId: app.config.poutineInstanceId,
      publicKey: app.publicKeySpec,
      appVersion: APP_VERSION,
      apiVersion: FEDERATION_API_VERSION,
      artistCount: localStats.artist_count,
      albumCount: localStats.album_count,
      trackCount: localStats.track_count,
      navidrome: {
        reachable: scanStatus !== null,
        scanning: scanStatus?.scanning ?? false,
        folderCount: scanStatus?.folderCount ?? null,
        lastScan: scanStatus?.lastScan ?? null,
        status: local?.status ?? "unknown",
        trackCount: local?.track_count ?? 0,
        lastSynced: local?.last_synced_at ?? null,
        lastSeen: local?.last_seen ?? null,
        lastSyncOk: local?.last_sync_ok != null ? local.last_sync_ok === 1 : null,
        lastSyncMessage: local?.last_sync_message ?? null,
        shrinkHeldAt: local?.shrink_held_at ?? null,
        // Effective Navidrome scanner config as last read (#296); null until
        // the first successful read.
        scanner: getLastScannerConfig(),
        scannerProblems: (() => {
          const cfg = getLastScannerConfig();
          return cfg ? scannerConfigProblems(cfg) : [];
        })(),
      },
    };
  });

  // POST /admin/instances/:id/accept-shrink — the owner confirms a held
  // library shrink was a genuine removal (#297). Arms a one-shot override the
  // next sync consumes; the caller triggers that sync. `local` or a peer id.
  app.post<{ Params: { id: string } }>(
    "/instances/:id/accept-shrink",
    { preHandler: requireOwner },
    async (request, reply) => {
      const row = app.db
        .prepare("SELECT shrink_held_at FROM instances WHERE id = ?")
        .get(request.params.id) as { shrink_held_at: string | null } | undefined;
      if (!row) return reply.code(404).send({ error: "Instance not found" });
      // Only a held sync can be accepted — arming the override pre-emptively
      // would wave through the next outage.
      if (row.shrink_held_at === null) {
        return reply.code(409).send({ error: "No library shrink is being held" });
      }
      app.db
        .prepare("UPDATE instances SET accept_shrink_once = 1, updated_at = datetime('now') WHERE id = ?")
        .run(request.params.id);
      request.log.warn({ instanceId: request.params.id }, "Owner accepted a held library shrink");
      return { id: request.params.id, acceptShrinkOnce: true };
    },
  );

  // POST /admin/instance/scan — trigger a Navidrome library scan
  app.post("/instance/scan", { preHandler: requireOwner }, async (request, reply) => {
    const naviClient = new SubsonicClient({
      url: app.config.navidromeUrl,
      username: app.config.navidromeUsername,
      password: app.config.navidromePassword,
    });

    try {
      const status = await naviClient.startScan();
      return { scanning: status.scanning, count: status.count, folderCount: status.folderCount, lastScan: status.lastScan };
    } catch (err) {
      return reply.code(502).send({ error: `Navidrome unreachable: ${String(err)}` });
    }
  });

  // GET /admin/peers/summary — lightweight list for non-admin UI (sidebar).
  // Skips the per-peer health fetch; returns just enough to render nav entries.
  app.get("/peers/summary", { preHandler: requireOwner }, async () => {
    const peers = Array.from(app.peerRegistry.peers.values());
    const albumCountStmt = app.db.prepare<[string], { album_count: number }>(`
      SELECT COUNT(DISTINCT urs.unified_release_id) AS album_count
      FROM unified_release_sources urs
      WHERE urs.instance_id = ?
    `);
    const nameStmt = app.db.prepare<[string], { name: string; status: string }>(
      "SELECT name, status FROM instances WHERE id = ?",
    );
    return peers.map((peer) => {
      const inst = nameStmt.get(peer.id);
      const stats = albumCountStmt.get(peer.id) ?? { album_count: 0 };
      return {
        id: peer.id,
        name: inst?.name ?? peer.id,
        status: inst?.status ?? "offline",
        albumCount: stats.album_count,
      };
    });
  });

  // GET /admin/peers
  app.get("/peers", { preHandler: requireOwner }, async () => {
    const peers = Array.from(app.peerRegistry.peers.values());

    interface HealthPayload {
      appVersion?: string;
      apiVersion?: number;
    }

    const healthChecks = await Promise.allSettled(
      peers.map(async (peer) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
          const res = await peerFetch(`${peer.url}/api/health`, { signal: controller.signal, headers: { "user-agent": USER_AGENT } });
          if (!res.ok) return null;
          return (await res.json()) as HealthPayload;
        } catch {
          return null;
        } finally {
          clearTimeout(timeout);
        }
      }),
    );

    const peerStatsStmt = app.db.prepare<[string], { track_count: number; artist_count: number; album_count: number }>(`
      SELECT
        COUNT(DISTINCT ts.unified_track_id) AS track_count,
        COUNT(DISTINCT ut.artist_id)        AS artist_count,
        COUNT(DISTINCT ut.release_id)       AS album_count
      FROM track_sources ts
      JOIN unified_tracks ut ON ts.unified_track_id = ut.id
      WHERE ts.instance_id = ?
    `);

    // Last Seen = most recent successful contact of any kind (this health
    // check, AutoSync's poll, a sync); Last Sync = most recent library sync
    // (#154). Both as ISO-8601 UTC — SQLite's bare `datetime('now')` text
    // parses as *local* time in the browser.
    const peerRowStmt = app.db.prepare<[string], { last_seen: string | null; last_synced_at: string | null; last_sync_ok: number | null; last_sync_message: string | null; shrink_held_at: string | null }>(`
      SELECT strftime('%Y-%m-%dT%H:%M:%SZ', last_seen) AS last_seen,
             strftime('%Y-%m-%dT%H:%M:%SZ', last_synced_at) AS last_synced_at,
             last_sync_ok, last_sync_message,
             strftime('%Y-%m-%dT%H:%M:%SZ', shrink_held_at) AS shrink_held_at
      FROM instances WHERE id = ?
    `);
    const markSeenStmt = app.db.prepare<[string]>(
      "UPDATE instances SET last_seen = datetime('now') WHERE id = ?",
    );

    return peers.map((peer, i) => {
      const health = healthChecks[i].status === "fulfilled" ? healthChecks[i].value : null;
      const alive = health !== null;
      if (alive) markSeenStmt.run(peer.id);
      const row = peerRowStmt.get(peer.id);
      const stats = peerStatsStmt.get(peer.id) ?? { track_count: 0, artist_count: 0, album_count: 0 };
      return {
        id: peer.id,
        url: peer.url,
        publicKey: peer.publicKeySpec,
        lifecycle: peer.lifecycle,
        status: alive ? "online" : "offline",
        lastSeen: row?.last_seen ?? null,
        lastSynced: row?.last_synced_at ?? null,
        lastSyncOk: row?.last_sync_ok != null ? row.last_sync_ok === 1 : null,
        lastSyncMessage: row?.last_sync_message ?? null,
        shrinkHeldAt: row?.shrink_held_at ?? null,
        appVersion: health?.appVersion ?? null,
        apiVersion: health?.apiVersion ?? null,
        trackCount: stats.track_count,
        artistCount: stats.artist_count,
        albumCount: stats.album_count,
      };
    });
  });

  // Shared lookup + guard for the three lifecycle-mutating routes below.
  // Returns the current lifecycle row, or replies and returns null if the
  // request should be rejected.
  function loadPeerForLifecycleChange(
    peerId: string,
    reply: FastifyReply,
  ): { lifecycle: PeerLifecycle } | null {
    if (peerId === "local") {
      reply.code(400).send({ error: "Cannot change lifecycle of the local instance" });
      return null;
    }
    const row = app.db
      .prepare("SELECT lifecycle FROM instances WHERE id = ?")
      .get(peerId) as { lifecycle: PeerLifecycle } | undefined;
    if (!row) {
      reply.code(404).send({ error: "Peer not found" });
      return null;
    }
    return row;
  }

  // POST /admin/peers/:peerId/disable — reversible local-only admission
  // policy (#244 Phase 2). Stops sync/proxy/inbound for the peer immediately
  // (enforcement is Phase 1); content disappears from the merged catalog on
  // the next merge, which we run inline so the effect is immediate.
  app.post<{ Params: { peerId: string } }>(
    "/peers/:peerId/disable",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { peerId } = request.params;
      const peer = loadPeerForLifecycleChange(peerId, reply);
      if (!peer) return;
      if (peer.lifecycle === "tombstoned") {
        return reply.code(409).send({ error: "Peer is tombstoned; disable/enable no longer applies" });
      }
      app.db
        .prepare(
          "UPDATE instances SET lifecycle = 'disabled', lifecycle_changed_at = datetime('now') WHERE id = ?",
        )
        .run(peerId);
      app.peerRegistry.reload();
      await runMergePipelineAsync(app.db, {
        logger: { warn: (msg) => app.log.warn(msg), info: (msg) => app.log.info(msg) },
      });
      return { id: peerId, lifecycle: "disabled" };
    },
  );

  // POST /admin/peers/:peerId/enable — reverse of disable. Triggers the
  // merge pipeline so the peer's tracks reappear without waiting for the
  // next scheduled sync.
  app.post<{ Params: { peerId: string } }>(
    "/peers/:peerId/enable",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { peerId } = request.params;
      const peer = loadPeerForLifecycleChange(peerId, reply);
      if (!peer) return;
      if (peer.lifecycle === "tombstoned") {
        return reply.code(409).send({ error: "Peer is tombstoned; it cannot be re-enabled" });
      }
      app.db
        .prepare(
          "UPDATE instances SET lifecycle = 'active', bound_signatures = 0, lifecycle_changed_at = datetime('now') WHERE id = ?",
        )
        .run(peerId);
      app.peerRegistry.reload();
      await runMergePipelineAsync(app.db, {
        logger: { warn: (msg) => app.log.warn(msg), info: (msg) => app.log.info(msg) },
      });
      return { id: peerId, lifecycle: "active" };
    },
  );

  // DELETE /admin/peers/:peerId — evict the peer (tombstone). Not
  // reversible via enable. Writes a signed peer_tombstones row (Phase 3
  // gossips this) and runs the merge pipeline so the peer's content
  // disappears from the merged catalog immediately. Idempotent: deleting an
  // already-tombstoned peer returns the existing tombstone rather than
  // erroring (the INSERT is a no-op on PK conflict).
  app.delete<{ Params: { peerId: string }; Body: { reason?: string } }>(
    "/peers/:peerId",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { peerId } = request.params;
      const peer = loadPeerForLifecycleChange(peerId, reply);
      if (!peer) return;

      const alreadyTombstoned = peer.lifecycle === "tombstoned";
      if (!alreadyTombstoned) {
        app.db
          .prepare(
            "UPDATE instances SET lifecycle = 'tombstoned', lifecycle_changed_at = datetime('now') WHERE id = ?",
          )
          .run(peerId);
      }
      const tombstone = createTombstone(app.db, app.privateKey, {
        instanceId: peerId,
        removedBy: app.peerRegistry.instanceId,
        reason: request.body?.reason ?? null,
      });
      app.peerRegistry.reload();
      if (!alreadyTombstoned) {
        await runMergePipelineAsync(app.db, {
          logger: { warn: (msg) => app.log.warn(msg), info: (msg) => app.log.info(msg) },
        });
      }
      return {
        id: peerId,
        lifecycle: "tombstoned",
        tombstone: {
          removedBy: tombstone.removedBy,
          reason: tombstone.reason,
          createdAt: tombstone.createdAt,
        },
      };
    },
  );

  // POST /admin/peers/invite — issue a signed invitation (federation v5, #147).
  // Body: { ourUrl: string, inviteeUrl?: string, expiresInSec?: number }
  // Returns: { invitation: <base64-encoded signed payload> }
  // Persists the nonce in the `invitations` table; consumed via /federation/handshake.
  app.post<{ Body: { ourUrl?: string; inviteeUrl?: string; expiresInSec?: number } }>(
    "/peers/invite",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { ourUrl, inviteeUrl, expiresInSec } = request.body ?? {};
      if (!ourUrl || typeof ourUrl !== "string") {
        return reply.code(400).send({
          error: "ourUrl is required (the public base URL of this hub)",
        });
      }

      const signed = createInvitation({
        privateKey: app.privateKey,
        inviterId: app.peerRegistry.instanceId,
        inviterUrl: ourUrl,
        inviterPublicKey: app.publicKeySpec,
        inviteeUrl: inviteeUrl ?? null,
        expiresInSec,
      });

      app.db
        .prepare(
          `INSERT INTO invitations (id, payload, signature, invitee_url, nonce, issued_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          JSON.stringify(signed.payload),
          signed.signature,
          signed.payload.invitee_url,
          signed.payload.nonce,
          signed.payload.issued_at,
          signed.payload.expires_at,
        );

      return { invitation: encodeInvitation(signed) };
    },
  );

  // POST /admin/peers/accept — admin pastes an invitation received out-of-band;
  // we contact the inviter's /federation/handshake to complete admission.
  // Body: { invitation: string, ourUrl: string }
  app.post<{ Body: { invitation?: string; ourUrl?: string } }>(
    "/peers/accept",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { invitation, ourUrl } = request.body ?? {};
      if (!invitation || typeof invitation !== "string") {
        return reply.code(400).send({ error: "invitation is required" });
      }
      if (!ourUrl || typeof ourUrl !== "string") {
        return reply.code(400).send({ error: "ourUrl is required" });
      }

      let signed;
      try {
        signed = decodeInvitation(invitation);
      } catch (err) {
        request.log.warn({ err }, "Accept: undecodable invitation");
        return reply.code(400).send({ error: "Invalid invitation" });
      }

      const verified = verifyInvitationSignature(signed);
      if (!verified.ok) {
        return reply.code(400).send({ error: verified.error });
      }

      // We sign the nonce below, so it must be a nonce and nothing else.
      if (!isInvitationNonce(signed.payload.nonce)) {
        return reply.code(400).send({ error: "Invalid invitation" });
      }

      // Defend against the inviter's id colliding with ours.
      if (signed.payload.inviter_id === app.peerRegistry.instanceId) {
        return reply
          .code(400)
          .send({ error: "Invitation issuer is this hub" });
      }

      // inviter_url is attacker-controllable (it rides in a pasted blob) and
      // is both contacted below and stored as the peer's url. Same SSRF guard
      // the inviter side applies to the invitee (#156, #317). Runs before any
      // state change or network call.
      const inviterUrlSafe = await checkPeerUrlSafe(signed.payload.inviter_url);
      if (!inviterUrlSafe.ok) {
        request.log.warn(
          { inviterUrl: signed.payload.inviter_url, reason: inviterUrlSafe.reason },
          "Rejecting accept: inviter URL failed SSRF check",
        );
        // Owner-only route, and the reason is our own text: safe to return.
        return reply.code(400).send({ error: `Inviter URL not permitted: ${inviterUrlSafe.reason}` });
      }

      // #244 re-admission, invitee side: if WE have tombstoned the inviter,
      // accepting its invitation is only allowed when the invitation
      // postdates our tombstone — the same rule the inviter-side handshake
      // applies (see routes/federation.ts). Checked before the network call
      // so a refused accept never contacts the evicted hub.
      // The tombstone is cleared below, once the inviter has admitted us.
      if (!isPlausiblePastDate(signed.payload.issued_at)) {
        return reply.code(400).send({
          error: "Invitation is dated in the future. Check the clocks of both hubs",
        });
      }
      const inviterId = signed.payload.inviter_id;
      const issuedAt = signed.payload.issued_at;
      if (tombstoneVerdict(app.db, inviterId, issuedAt) === "blocks") {
        return reply.code(403).send({ error: "Inviter is tombstoned by this hub" });
      }

      const proof = signInviteeProof(app.privateKey, signed.payload.nonce);
      const handshakeUrl = `${signed.payload.inviter_url}/federation/handshake`;
      const ourBaseUrl = ourUrl.replace(/\/+$/, "");
      const requestBody = {
        invitation,
        invitee: {
          id: app.peerRegistry.instanceId,
          url: ourBaseUrl,
          public_key: app.publicKeySpec,
          proof_signature: proof,
        },
      };

      let res: Response;
      try {
        res = await peerFetch(handshakeUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": USER_AGENT,
            "poutine-api-version": String(FEDERATION_API_VERSION),
          },
          body: JSON.stringify(requestBody),
          // The inviter calls back to our /api/health before it answers.
          signal: AbortSignal.timeout(20_000),
        });
      } catch (err) {
        // Detail (incl. a refused redirect) is logged, not echoed (#156).
        request.log.warn({ err, handshakeUrl }, "Accept: inviter handshake request failed");
        return reply.code(502).send({ error: "Inviter unreachable" });
      }

      if (!res.ok) {
        const detail = await readBodyCapped(res, 4096).catch(() => "(unreadable)");
        request.log.warn({ handshakeUrl, status: res.status, detail }, "Accept: inviter refused the handshake");
        // The inviter's text is remote input: log it, answer with our own.
        // 401 here would make the SPA think its own session had expired.
        const code = res.status in HANDSHAKE_REFUSALS ? res.status : 502;
        return reply.code(code).send({
          error: `Handshake rejected by inviter: ${HANDSHAKE_REFUSALS[res.status] ?? `HTTP ${res.status}`}`,
        });
      }

      // On success, mirror the inviter's row locally: store the inviter as a
      // peer, with the same invitation payload as our own provenance for that
      // peer (so it can be re-gossiped to others).
      const owner = app.db.prepare("SELECT id FROM users LIMIT 1").get() as
        | { id: string }
        | undefined;
      if (!owner) {
        return reply.code(500).send({ error: "No user row available for instance ownership" });
      }
      const next = (
        app.db
          .prepare("SELECT COALESCE(MAX(musicfolder_id), 0) + 1 AS next FROM instances")
          .get() as { next: number }
      ).next;
      const url = signed.payload.inviter_url.replace(/\/+$/, "");
      const store = app.db.transaction(() => {
        // Decided again: the handshake yielded.
        const verdict = tombstoneVerdict(app.db, inviterId, issuedAt);
        if (verdict === "blocks") return false;
        if (verdict === "clears") {
          app.db.prepare("DELETE FROM peer_tombstones WHERE instance_id = ?").run(inviterId);
        }
        // Idempotent: re-accepting from an already-known inviter refreshes
        // our stored provenance to the fresh invitation instead of erroring
        // on the PK. This matters for #244 re-admission — a re-invited hub
        // still has the inviter's row from before its eviction, and the
        // fresh payload is what our own gossip re-emits so OTHER hubs'
        // postdating checks can clear their tombstones too. lifecycle flips
        // to 'active' only from 'tombstoned' (cleared above); a locally
        // disabled inviter stays disabled — accept doesn't override that
        // local policy.
        app.db
          .prepare(
            `INSERT INTO instances
               (id, name, url, adapter_type, encrypted_credentials, owner_id, status, musicfolder_id,
                public_key, invitation_payload, invitation_signature, inviter_id, inviter_url, inviter_public_key)
             VALUES (?, ?, ?, 'subsonic', '', ?, 'online', ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               url = excluded.url,
               status = 'online',
               public_key = excluded.public_key,
               bound_signatures = 0,
               invitation_payload = excluded.invitation_payload,
               invitation_signature = excluded.invitation_signature,
               inviter_id = excluded.inviter_id,
               inviter_url = excluded.inviter_url,
               inviter_public_key = excluded.inviter_public_key,
               lifecycle = CASE WHEN instances.lifecycle = 'tombstoned' THEN 'active' ELSE instances.lifecycle END,
               lifecycle_changed_at = CASE WHEN instances.lifecycle = 'tombstoned' THEN datetime('now') ELSE instances.lifecycle_changed_at END,
               updated_at = datetime('now')`,
          )
          .run(
            signed.payload.inviter_id,
            signed.payload.inviter_id,
            url,
            owner.id,
            next,
            signed.payload.inviter_public_key,
            JSON.stringify(signed.payload),
            signed.signature,
            signed.payload.inviter_id,
            url,
            signed.payload.inviter_public_key,
          );
        return true;
      });
      try {
        if (!store()) {
          return reply.code(403).send({ error: "Inviter is tombstoned by this hub" });
        }
      } catch (err) {
        request.log.error({ err, inviterId }, "Accept: could not store inviter");
        return reply.code(409).send({ error: "Could not store peer" });
      }
      app.peerRegistry.reload();
      return { ok: true, peerId: signed.payload.inviter_id, peerUrl: url };
    },
  );

  // POST /admin/sync — trigger a full sync (local + peers)
  app.post("/sync", { preHandler: requireOwner }, async (request) => {
   return syncAll(
      app.db,
      app.config,
      app.peerRegistry,
      app.federatedFetch,
      request.adminUsername,
      app.syncOpService,
      "manual",
      app.lastFmClient,
      app.fanartTvClient,
    );
  });

  // GET /admin/peers/:peerId/data — raw instance_* rows for a peer (debug)
  app.get<{ Params: { peerId: string } }>(
    "/peers/:peerId/data",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { peerId } = request.params;

      const instance = app.db
        .prepare("SELECT id FROM instances WHERE id = ?")
        .get(peerId) as { id: string } | undefined;
      if (!instance) {
        return reply.code(404).send({ error: "Peer not found" });
      }

      const artists = app.db
        .prepare("SELECT id, remote_id, name, musicbrainz_id, album_count, image_url FROM instance_artists WHERE instance_id = ? ORDER BY name")
        .all(peerId);
      const albums = app.db
        .prepare("SELECT id, remote_id, name, artist_name, year, genre, musicbrainz_id, release_group_mbid, track_count, cover_art_id FROM instance_albums WHERE instance_id = ? ORDER BY artist_name, name")
        .all(peerId);
      const tracks = app.db
        .prepare("SELECT id, remote_id, album_id, title, artist_name, track_number, disc_number, duration_ms, bitrate, format, size, musicbrainz_id FROM instance_tracks WHERE instance_id = ? ORDER BY artist_name, title")
        .all(peerId);

      return {
        peerId,
        artistCount: (artists as unknown[]).length,
        albumCount: (albums as unknown[]).length,
        trackCount: (tracks as unknown[]).length,
        artists,
        albums,
        tracks,
      };
    },
  );

  // DELETE /admin/peers/data — remove all data fetched from peers, reset sync state
  app.delete("/peers/data", { preHandler: requireOwner }, async () => {
    app.db.transaction(() => {
      app.db.prepare("DELETE FROM instance_tracks WHERE instance_id != 'local'").run();
      app.db.prepare("DELETE FROM instance_albums WHERE instance_id != 'local'").run();
      app.db.prepare("DELETE FROM instance_artists WHERE instance_id != 'local'").run();
      app.db
        .prepare(
          "UPDATE instances SET last_synced_at = NULL, track_count = 0, status = 'offline' WHERE id != 'local'",
        )
        .run();
    })();
    await runMergePipelineAsync(app.db, { logger: { warn: (msg) => app.log.warn(msg), info: (msg) => app.log.info(msg) } });
    return { deleted: true };
  });

  // GET /admin/cache
  app.get("/cache", { preHandler: requireOwner }, async () => {
    const stats = app.artCache.getStats();
    return {
      artCacheMaxBytes: stats.maxBytes,
      artCacheCurrentBytes: stats.currentBytes,
      artCacheFileCount: stats.fileCount,
    };
  });

  // PUT /admin/cache
  app.put<{ Body: { artCacheMaxBytes?: number } }>(
    "/cache",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { artCacheMaxBytes } = request.body ?? {};
      if (artCacheMaxBytes !== undefined) {
        if (typeof artCacheMaxBytes !== "number" || artCacheMaxBytes < 0) {
          return reply
            .code(400)
            .send({ error: "artCacheMaxBytes must be a non-negative number" });
        }
        app.artCache.setMaxBytes(Math.round(artCacheMaxBytes));
      }
      const stats = app.artCache.getStats();
      return {
        artCacheMaxBytes: stats.maxBytes,
        artCacheCurrentBytes: stats.currentBytes,
        artCacheFileCount: stats.fileCount,
      };
    },
  );

  // DELETE /admin/cache
  app.delete("/cache", { preHandler: requireOwner }, async (_request, reply) => {
    app.artCache.clear();
    return reply.code(204).send();
  });

  // GET /admin/activity/active — combined now-playing + active streams +
  // running syncs. `nowPlaying` (#237) is the cross-user view of live playback
  // (fed by scrobble?submission=false pings); `streams` remains in-flight HTTP
  // transfers, which for a buffering client finish long before playback does.
  app.get("/activity/active", { preHandler: requireOwner }, async () => {
    return {
      nowPlaying: app.nowPlaying.getAll().map((e) => ({
        ...e,
        minutesAgo: app.nowPlaying.minutesAgo(e),
      })),
      streams: app.streamTracking.getActive(),
      syncs: app.syncOpService.getRunning(),
    };
  });

  // GET /admin/activity/history?kinds=stream,sync&limit=N — combined timeline
  app.get("/activity/history", { preHandler: requireOwner }, async (request) => {
    const q = request.query as Record<string, string>;
    const limit = Math.min(parseInt(q.limit ?? "200", 10), 1000);
    const kindsParam = (q.kinds ?? "stream,sync").toLowerCase();
    const wantStreams = kindsParam.includes("stream");
    const wantSyncs = kindsParam.includes("sync");

    const streams = wantStreams ? app.streamTracking.getRecent(limit) : [];
    const syncs = wantSyncs ? app.syncOpService.getRecent(limit) : [];
    return { streams, syncs };
  });

  // DELETE /admin/activity — clear all activity history
  app.delete("/activity", { preHandler: requireOwner }, async () => {
    app.streamTracking.clearAll();
    app.syncOpService.clearAll();
    return { cleared: true };
  });

  // GET /admin/activity/summary — dashboard summary
  app.get("/activity/summary", { preHandler: requireOwner }, async () => {
    const activeStreams = app.streamTracking.getActiveCount();
    const runningSyncs = app.syncOpService.getRunning().length;
    const recentSyncs = app.syncOpService.getRecent(10);
    const recentStreams = app.streamTracking.getRecent(10);

    return {
      activeStreams,
      runningSyncs,
      recentSyncCount: recentSyncs.length,
      recentStreamCount: recentStreams.length,
      lastSync: recentSyncs[0] ?? null,
      lastStream: recentStreams[0] ?? null,
    };
  });

  // GET /admin/settings/activity — retention settings
  app.get("/settings/activity", { preHandler: requireOwner }, async () => {
    return {
      maxEvents: app.streamTracking.getMaxRows(),
    };
  });

  // PUT /admin/settings/activity
  app.put<{ Body: { maxEvents?: number } }>(
    "/settings/activity",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { maxEvents } = request.body ?? {};
      if (maxEvents !== undefined) {
        if (typeof maxEvents !== "number" || maxEvents < 0) {
          return reply
            .code(400)
            .send({ error: "maxEvents must be a non-negative number" });
        }
        const n = Math.round(maxEvents);
        app.streamTracking.setMaxRows(n);
        app.syncOpService.setMaxRows(n);
        app.db
          .prepare(
            `INSERT INTO settings (key, value) VALUES ('activity_history_max_events', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .run(String(n));
      }
      return { maxEvents: app.streamTracking.getMaxRows() };
    },
  );

  // GET /admin/data-quality/folder-report — read-only dry run (#252). Detects
  // untagged-compilation damage from instance_tracks.path and reports what a
  // regroup WOULD propose. Makes zero catalog changes; see folder-audit.ts.
  app.get("/data-quality/folder-report", { preHandler: requireOwner }, async () => {
    return runFolderAudit(app.db);
  });
};

// Player-owned admin endpoints: Sonos settings (incl. shared `lanUrl`).
// Mounted only at /api/admin/player/* (#226). Future DLNA toggles land here.
export const playerAdminRoutes: FastifyPluginAsync = async (app) => {
  // GET /admin/settings/sonos — runtime Sonos config (#184). `lanUrl` (#209)
  // is shared with DLNA but lives under this section for UI simplicity.
  app.get("/settings/sonos", { preHandler: requireOwner }, async () => {
    return {
      enabled: app.sonosSettings.getEnabled(),
      volumeCap: app.sonosSettings.getVolumeCap(),
      lanUrl: app.sonosSettings.getLanUrl(),
      allowNonAdmin: app.sonosSettings.getAllowNonAdmin(),
    };
  });

  // PUT /admin/settings/sonos
  //
  // Validate the full payload before applying any setter so a 400 on one
  // field can't partially mutate state. Order of application: lanUrl
  // first (so the enabled-requires-lanUrl invariant can read the new value),
  // then volumeCap, then enabled.
  //
  // Invariant: Sonos cannot be enabled with an empty lan_url (#209). The
  // request can flip enable + lanUrl in one PUT — the post-payload lanUrl
  // is what matters.
  app.put<{
    Body: { enabled?: boolean; volumeCap?: number; lanUrl?: string; allowNonAdmin?: boolean };
  }>(
    "/settings/sonos",
    { preHandler: requireOwner },
    async (request, reply) => {
      const { enabled, volumeCap, lanUrl, allowNonAdmin } = request.body ?? {};

      if (enabled !== undefined && typeof enabled !== "boolean") {
        return reply.code(400).send({ error: "enabled must be a boolean" });
      }
      if (allowNonAdmin !== undefined && typeof allowNonAdmin !== "boolean") {
        return reply
          .code(400)
          .send({ error: "allowNonAdmin must be a boolean" });
      }
      if (
        volumeCap !== undefined &&
        (typeof volumeCap !== "number" ||
          !Number.isFinite(volumeCap) ||
          volumeCap < 0 ||
          volumeCap > 100)
      ) {
        return reply
          .code(400)
          .send({ error: "volumeCap must be a number between 0 and 100" });
      }
      if (lanUrl !== undefined && typeof lanUrl !== "string") {
        return reply.code(400).send({ error: "lanUrl must be a string" });
      }

      // Compute the post-write enabled + lanUrl so we can enforce the
      // invariant before mutating anything.
      const nextEnabled =
        enabled !== undefined ? enabled : app.sonosSettings.getEnabled();
      let normalizedLanUrl: string | undefined;
      if (lanUrl !== undefined) {
        try {
          normalizedLanUrl = normalizeLanUrl(lanUrl);
        } catch (err) {
          return reply
            .code(400)
            .send({ error: err instanceof Error ? err.message : "invalid lanUrl" });
        }
      }
      const nextLanUrl =
        normalizedLanUrl !== undefined
          ? normalizedLanUrl
          : app.sonosSettings.getLanUrl();
      if (nextEnabled && !nextLanUrl) {
        return reply.code(400).send({
          error:
            "Sonos cannot be enabled while the LAN URL is empty — set a valid http(s) URL first",
        });
      }

      // Wrap the three setters in a SQLite transaction so a partial write
      // can't survive an exception mid-batch. Each setter still fires its
      // onChange listener inside the transaction — listeners run synchronously
      // and don't issue SQL, so this is safe (SSDP rebuild reads its inputs
      // from the same connection and sees the queued writes).
      app.db.transaction(() => {
        // Reuse the value we already normalized for the invariant check —
        // setLanUrl re-normalizes internally but feeding it the canonical
        // form skips the redundant URL parse.
        if (normalizedLanUrl !== undefined) {
          app.sonosSettings.setLanUrl(normalizedLanUrl);
        }
        if (volumeCap !== undefined) app.sonosSettings.setVolumeCap(volumeCap);
        if (enabled !== undefined) app.sonosSettings.setEnabled(enabled);
        if (allowNonAdmin !== undefined)
          app.sonosSettings.setAllowNonAdmin(allowNonAdmin);
      })();

      return {
        enabled: app.sonosSettings.getEnabled(),
        volumeCap: app.sonosSettings.getVolumeCap(),
        lanUrl: app.sonosSettings.getLanUrl(),
        allowNonAdmin: app.sonosSettings.getAllowNonAdmin(),
      };
    },
  );
};
