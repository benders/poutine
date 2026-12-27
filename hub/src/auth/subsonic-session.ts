import { createHmac } from "node:crypto";

/**
 * The credential the SPA uses on /rest/* in place of the account password
 * (#338). It fits Subsonic's `u+t+s` as a password would, but:
 *
 * - it signs in to /rest/* only — never `POST /admin/login`;
 * - a `token_version` bump (logout, password change, admin change) revokes it
 *   together with the user's JWTs;
 * - it expires: it is derived per 7-day period and accepted in that period and
 *   the next. Login, refresh and invite redemption hand out the current one.
 *
 * Derived rather than stored, so there is no table to expire or leak.
 */

const PERIOD_MS = 7 * 24 * 60 * 60 * 1000;
/** Lets the SPA tell it from an account password saved by an older version. */
export const SESSION_SECRET_PREFIX = "pss1.";

/** How far back `isRetiredSessionSecret` looks. */
const RETIRED_VERSIONS = 5;
const RETIRED_PERIODS = 8;

export interface SubsonicSessionUser {
  id: string;
  tokenVersion: number;
}

function derive(key: Buffer, userId: string, tokenVersion: number, period: number): string {
  const mac = createHmac("sha256", key)
    .update(["poutine-subsonic-session/v1", userId, tokenVersion, period].join("\n"))
    .digest("base64url");
  return SESSION_SECRET_PREFIX + mac;
}

export function currentSessionSecret(
  key: Buffer,
  user: SubsonicSessionUser,
  now = Date.now(),
): string {
  return derive(key, user.id, user.tokenVersion, Math.floor(now / PERIOD_MS));
}

/** `matches` compares one candidate password with what the client sent. */
export function isLiveSessionSecret(
  key: Buffer,
  user: SubsonicSessionUser,
  matches: (secret: string) => boolean,
  now = Date.now(),
): boolean {
  const period = Math.floor(now / PERIOD_MS);
  const current = matches(derive(key, user.id, user.tokenVersion, period));
  const previous = matches(derive(key, user.id, user.tokenVersion, period - 1));
  return current || previous;
}

/**
 * Was this once a valid secret for the user? Such a caller is refused, but is
 * not guessing passwords: a tab left open through a logout elsewhere would
 * otherwise lock its own user out of the login form.
 */
export function isRetiredSessionSecret(
  key: Buffer,
  user: SubsonicSessionUser,
  matches: (secret: string) => boolean,
  now = Date.now(),
): boolean {
  const period = Math.floor(now / PERIOD_MS);
  let found = false;
  for (let v = 0; v <= RETIRED_VERSIONS; v++) {
    for (let p = 0; p <= RETIRED_PERIODS; p++) {
      if (matches(derive(key, user.id, user.tokenVersion - v, period - p))) found = true;
    }
  }
  return found;
}
