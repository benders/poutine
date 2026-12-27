/**
 * The SPA's /rest/* credential is a revocable, expiring session secret, never
 * the account password; and every response carries a content policy (#338).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server.js";
import { setPassword } from "../src/auth/passwords.js";
import { AUTH_FAILURES_PER_USER } from "../src/auth/rate-limit.js";
import { RELAYED_CSP, SPA_CSP } from "../src/util/security-headers.js";

const DAY = 24 * 60 * 60 * 1000;
const PASSWORD = "alice-password";
let app: FastifyInstance;

beforeEach(async () => {
  app = await buildApp({ databasePath: ":memory:", jwtSecret: "subsonic-session-test-secret" });
  const add = app.db.prepare(
    "INSERT INTO users (id, username, password_enc, is_admin) VALUES (?, ?, ?, ?)",
  );
  add.run("a", "alice", setPassword(PASSWORD, app.passwordKey), 1);
  add.run("b", "bob", setPassword("bob-password", app.passwordKey), 0);
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

const login = (username = "alice", password = PASSWORD) =>
  app.inject({ method: "POST", url: "/admin/login", payload: { username, password } });

/** Subsonic error code, or 0 for ok. */
async function ping(username: string, secret: string, how: "token" | "plain" = "token"): Promise<number> {
  const salt = "0123456789ab";
  const q = new URLSearchParams({ u: username, f: "json", v: "1.16.1", c: "t" });
  if (how === "token") {
    q.set("t", createHash("md5").update(secret + salt).digest("hex"));
    q.set("s", salt);
  } else q.set("p", secret);
  const res = await app.inject({ method: "GET", url: `/rest/ping?${q}` });
  const sr = res.json()["subsonic-response"];
  return sr.status === "ok" ? 0 : (sr.error.code || -1);
}

async function session() {
  const res = await login();
  const { accessToken, subsonicCredentials } = res.json() as {
    accessToken: string;
    subsonicCredentials: { username: string; password: string };
  };
  const refresh = res.cookies.find((c) => c.name === "refresh_token")!.value;
  return { accessToken, refresh, secret: subsonicCredentials.password };
}

describe("session secret", () => {
  it("works on /rest/*, for its own user only, and not as a login password", async () => {
    const { secret } = await session();
    expect(await ping("alice", secret)).toBe(0);
    expect(await ping("alice", secret, "plain")).toBe(0);
    expect(await ping("bob", secret)).toBe(40);
    expect((await login("alice", secret)).statusCode).toBe(401);
  });

  it("leaves the account password working for third-party clients", async () => {
    expect(await ping("alice", PASSWORD)).toBe(0);
    expect(await ping("alice", PASSWORD, "plain")).toBe(0);
  });

  it("is revoked by logout", async () => {
    const { accessToken, secret } = await session();
    await app.inject({
      method: "POST",
      url: "/admin/logout",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(await ping("alice", secret)).toBe(40);
    expect(await ping("alice", (await session()).secret)).toBe(0);
  });

  it("is revoked by a password change, and refresh supplies the new one", async () => {
    const { accessToken, secret } = await session();
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/hub/users/a/password",
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { password: "another-password" },
    });
    expect(res.statusCode).toBe(204);
    expect(await ping("alice", secret)).toBe(40);
    const cookie = res.cookies.find((c) => c.name === "refresh_token")!.value;
    const refreshed = await app.inject({
      method: "POST",
      url: "/admin/refresh",
      cookies: { refresh_token: cookie },
    });
    expect(refreshed.body).not.toContain("another-password");
    expect(await ping("alice", refreshed.json().subsonicCredentials.password)).toBe(0);
  });

  it("lasts at least 7 and at most 14 days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T12:00:00Z"));
    const { secret } = await session();
    vi.setSystemTime(Date.now() + 7 * DAY - 1000);
    expect(await ping("alice", secret)).toBe(0);
    vi.setSystemTime(Date.now() + 7 * DAY + 2000);
    expect(await ping("alice", secret)).toBe(40);
  });

  it("a revoked one does not count as password guessing", async () => {
    const { accessToken, secret } = await session();
    await app.inject({
      method: "POST",
      url: "/admin/logout",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    for (let i = 0; i < AUTH_FAILURES_PER_USER + 2; i++) await ping("alice", secret);
    expect((await login()).statusCode).toBe(200);
    // Real guesses still do.
    for (let i = 0; i < AUTH_FAILURES_PER_USER; i++) await ping("alice", "pss1.guess");
    expect((await login()).statusCode).toBe(429);
  });
});

describe("security headers", () => {
  it.each([
    ["/api/health/live", SPA_CSP],
    ["/rest/ping", RELAYED_CSP],
    ["/%72est/ping", RELAYED_CSP],
    ["/%70roxy/rest/ping", RELAYED_CSP],
    ["/proxy/rest/ping", RELAYED_CSP],
    ["/federation/peers", RELAYED_CSP],
  ])("%s", async (url, csp) => {
    const res = await app.inject({ method: "GET", url });
    expect(res.headers["content-security-policy"]).toBe(csp);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
  });
});
