import type { FastifyReply, FastifyRequest } from "fastify";
import type Database from "better-sqlite3";
import { decodeJwt } from "jose";
import { createAccessToken, createRefreshToken } from "./jwt.js";
import { currentSessionSecret } from "./subsonic-session.js";

/**
 * Session cookie issuance and revocation (#315). Every place that signs a user
 * in — login, refresh, invite redemption — goes through `issueSession`, so the
 * cookie attributes cannot drift between them.
 */

const ACCESS_COOKIE = "access_token";
const REFRESH_COOKIE = "refresh_token";
/** The refresh cookie is only ever sent to the refresh endpoint. */
const REFRESH_PATH = "/admin/refresh";

/**
 * Did this request reach the edge over HTTPS? Decides the cookie `Secure`
 * flag. `X-Forwarded-Proto` is read even when `TRUST_PROXY` is unset: the
 * worst a spoofed value can do is mark the caller's own cookies `Secure`.
 */
export function isSecureRequest(request: FastifyRequest): boolean {
  if (request.protocol === "https") return true;
  const forwarded = request.headers["x-forwarded-proto"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  return first === "https";
}

/** Cookie lifetime matching the token's own `exp`, so the two cannot drift. */
function secondsUntilExpiry(token: string): number {
  const { exp = 0 } = decodeJwt(token);
  return Math.max(0, exp - Math.floor(Date.now() / 1000));
}

export interface IssuedSession {
  accessToken: string;
  /** For /rest/*. `password` is a session secret, never the account password. */
  subsonicCredentials: { username: string; password: string };
}

/** Mint an access + refresh pair, set both cookies, return what the SPA keeps. */
export async function issueSession(
  request: FastifyRequest,
  reply: FastifyReply,
  user: { id: string; username: string; tokenVersion: number },
): Promise<IssuedSession> {
  const { config, passwordKey } = request.server;
  const accessToken = await createAccessToken(user.id, config, user.tokenVersion);
  const refreshToken = await createRefreshToken(user.id, config, user.tokenVersion);
  const base = {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: isSecureRequest(request),
  };
  reply.setCookie(ACCESS_COOKIE, accessToken, {
    ...base,
    path: "/",
    maxAge: secondsUntilExpiry(accessToken),
  });
  reply.setCookie(REFRESH_COOKIE, refreshToken, {
    ...base,
    path: REFRESH_PATH,
    maxAge: secondsUntilExpiry(refreshToken),
  });
  return {
    accessToken,
    subsonicCredentials: {
      username: user.username,
      password: currentSessionSecret(passwordKey, user),
    },
  };
}

export function clearRefreshCookie(reply: FastifyReply): void {
  reply.clearCookie(REFRESH_COOKIE, { path: REFRESH_PATH });
}

export function clearSessionCookies(reply: FastifyReply): void {
  reply.clearCookie(ACCESS_COOKIE, { path: "/" });
  clearRefreshCookie(reply);
}

/**
 * Revoke every outstanding access and refresh token for a user. Tokens carry
 * the version they were minted under; `authenticateSession` and the refresh
 * handler reject any other. Call on password change, admin-status change and
 * logout.
 */
export function revokeUserSessions(db: Database.Database, userId: string): void {
  db.prepare("UPDATE users SET token_version = token_version + 1 WHERE id = ?").run(
    userId,
  );
}
