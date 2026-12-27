/**
 * Tests for the admin routes.
 *
 * Auth (`/login`, `/me`) is served at `/admin/*` per the historical mount
 * (#226 keeps the legacy prefix for the refresh-cookie path). Hub-owned
 * endpoints (users, peers, sync, instance, cache) are reached at
 * `/api/admin/hub/*`. Player-owned settings are tested in `sonos-settings.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { buildApp } from "../src/server.js";
import { otherAdminCount } from "../src/routes/admin.js";
import { setPassword } from "../src/auth/passwords.js";
import type { Config } from "../src/config.js";
import http from "node:http";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { seedPeer } from "./helpers/seed-peer.js";

const testConfig: Partial<Config> = {
  databasePath: ":memory:",
  jwtSecret: "test-secret-key-for-admin-tests",
};

function seedAdmin(
  app: FastifyInstance,
  username = "owner",
  password = "adminpass",
): string {
  const enc = setPassword(password, app.passwordKey);
  app.db
    .prepare(
      "INSERT INTO users (id, username, password_enc, is_admin) VALUES (?, ?, ?, 1)",
    )
    .run("admin-1", username, enc);
  return password;
}

async function loginAs(
  app: FastifyInstance,
  username: string,
  password: string,
): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/admin/login",
    payload: { username, password },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  return body.accessToken as string;
}

function authHeader(token: string) {
  return { authorization: `Bearer ${token}` };
}

// ── Login ─────────────────────────────────────────────────────────────────────

describe("admin — login", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp(testConfig);
    await app.ready();
    seedAdmin(app);
  });

  afterEach(async () => {
    await app.close();
  });

  it("correct credentials → 200 with user info, accessToken, and subsonic creds", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/login",
      payload: { username: "owner", password: "adminpass" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user.username).toBe("owner");
    expect(body.user.isAdmin).toBe(true);
    expect(typeof body.accessToken).toBe("string");
    expect(body.accessToken.length).toBeGreaterThan(0);
    // A session secret for /rest/*, never the account password (#338).
    expect(body.subsonicCredentials).toEqual({
      username: "owner",
      password: expect.stringMatching(/^pss1\./),
    });
    expect(res.body).not.toContain("adminpass");
  });

  it("wrong password → 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/login",
      payload: { username: "owner", password: "wrongpass" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("unknown username → 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/login",
      payload: { username: "nobody", password: "adminpass" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("missing body fields → 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/admin/login",
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it("non-admin user → 200 with isAdmin=false (#232)", async () => {
    const enc = setPassword("guestpass1", app.passwordKey);
    app.db
      .prepare(
        "INSERT INTO users (id, username, password_enc, is_admin) VALUES (?, ?, ?, 0)",
      )
      .run("guest-1", "guest", enc);

    const res = await app.inject({
      method: "POST",
      url: "/admin/login",
      payload: { username: "guest", password: "guestpass1" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ username: "guest", isAdmin: false });
  });

  it("unauthenticated request to protected endpoint → 401", async () => {
    const res = await app.inject({ method: "GET", url: "/api/admin/hub/users" });
    expect(res.statusCode).toBe(401);
  });
});

// ── /admin/me ─────────────────────────────────────────────────────────────────

describe("admin — me", () => {
  let app: FastifyInstance;
  let token: string;

  beforeEach(async () => {
    app = await buildApp(testConfig);
    await app.ready();
    seedAdmin(app);
    token = await loginAs(app, "owner", "adminpass");
  });

  afterEach(async () => {
    await app.close();
  });

  it("GET /admin/me → returns current user info", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/admin/me",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.username).toBe("owner");
    expect(body.isAdmin).toBe(true);
  });
});

// ── /api/admin/hub/users ──────────────────────────────────────────────────────────────

describe("admin — users CRUD", () => {
  let app: FastifyInstance;
  let token: string;

  beforeEach(async () => {
    app = await buildApp(testConfig);
    await app.ready();
    seedAdmin(app);
    token = await loginAs(app, "owner", "adminpass");
  });

  afterEach(async () => {
    await app.close();
  });

  it("GET /api/admin/hub/users → lists users (excluding __system__)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(200);
    const users = res.json() as Array<{ username: string }>;
    expect(Array.isArray(users)).toBe(true);
    expect(users.some((u) => u.username === "owner")).toBe(true);
    expect(users.some((u) => u.username === "__system__")).toBe(false);
  });

  it("POST /api/admin/hub/users → creates a guest user and returns 201", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
      payload: { username: "newguest", password: "guestpass1" },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.username).toBe("newguest");
    expect(body.isAdmin).toBe(false);
    expect(typeof body.id).toBe("string");
  });

  it("POST /api/admin/hub/users with duplicate username → 409", async () => {
    await app.inject({
      method: "POST",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
      payload: { username: "dupe", password: "password1" },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
      payload: { username: "dupe", password: "password2" },
    });
    expect(res.statusCode).toBe(409);
  });

  it("POST /api/admin/hub/users with short password → 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
      payload: { username: "shortpw", password: "abc" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("DELETE /api/admin/hub/users/:id → removes the user and returns 204", async () => {
    // Create a user to delete
    const create = await app.inject({
      method: "POST",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
      payload: { username: "todelete", password: "deletepass" },
    });
    const { id } = create.json() as { id: string };

    const del = await app.inject({
      method: "DELETE",
      url: `/api/admin/hub/users/${id}`,
      headers: authHeader(token),
    });
    expect(del.statusCode).toBe(204);

    // Verify it's gone
    const list = await app.inject({
      method: "GET",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
    });
    const users = list.json() as Array<{ username: string }>;
    expect(users.some((u) => u.username === "todelete")).toBe(false);
  });

  it("DELETE /api/admin/hub/users/:id for unknown id → 404", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/admin/hub/users/nonexistent-id",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(404);
  });

  it("DELETE own account → 400", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/admin/hub/users/admin-1",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(400);
  });

  it("PUT /api/admin/hub/users/:id/password → updates a guest user's password (204)", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
      payload: { username: "pwuser", password: "originalpw" },
    });
    const { id } = create.json() as { id: string };

    const res = await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${id}/password`,
      headers: authHeader(token),
      payload: { password: "newpassword1" },
    });
    expect(res.statusCode).toBe(204);

    // Old password should no longer authenticate via Subsonic verifyPassword path.
    const row = app.db
      .prepare("SELECT password_enc FROM users WHERE id = ?")
      .get(id) as { password_enc: string };
    const { verifyPassword } = await import("../src/auth/passwords.js");
    expect(verifyPassword(row.password_enc, "originalpw", app.passwordKey)).toBe(false);
    expect(verifyPassword(row.password_enc, "newpassword1", app.passwordKey)).toBe(true);
  });

  it("PUT /api/admin/hub/users/:id/password → admin can change own password and re-login", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/hub/users/admin-1/password",
      headers: authHeader(token),
      payload: { password: "newadminpw" },
    });
    expect(res.statusCode).toBe(204);

    // Old password fails
    const oldLogin = await app.inject({
      method: "POST",
      url: "/admin/login",
      payload: { username: "owner", password: "adminpass" },
    });
    expect(oldLogin.statusCode).toBe(401);

    // New password works
    const newLogin = await app.inject({
      method: "POST",
      url: "/admin/login",
      payload: { username: "owner", password: "newadminpw" },
    });
    expect(newLogin.statusCode).toBe(200);
  });

  it("PUT /api/admin/hub/users/:id/password with short password → 400", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/hub/users/admin-1/password",
      headers: authHeader(token),
      payload: { password: "abc" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("PUT /api/admin/hub/users/:id/password missing password → 400", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/hub/users/admin-1/password",
      headers: authHeader(token),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it("PUT /api/admin/hub/users/:id/password unknown id → 404", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/hub/users/nope/password",
      headers: authHeader(token),
      payload: { password: "validpassword" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("PUT /api/admin/hub/users/:id/password without auth → 401", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/hub/users/admin-1/password",
      payload: { password: "validpassword" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("PUT /api/admin/hub/users/:id/password as a non-admin guest → 403, password unchanged", async () => {
    const guestPassword = "guestpass1";
    const guestEnc = setPassword(guestPassword, app.passwordKey);
    app.db
      .prepare(
        "INSERT INTO users (id, username, password_enc, is_admin) VALUES (?, ?, ?, 0)",
      )
      .run("guest-1", "guest", guestEnc);
    const guestToken = await loginAs(app, "guest", guestPassword);

    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/hub/users/admin-1/password",
      headers: authHeader(guestToken),
      payload: { password: "newpassword1" },
    });
    expect(res.statusCode).toBe(403);

    const row = app.db
      .prepare("SELECT password_enc FROM users WHERE id = ?")
      .get("admin-1") as { password_enc: string };
    const { verifyPassword } = await import("../src/auth/passwords.js");
    expect(verifyPassword(row.password_enc, "adminpass", app.passwordKey)).toBe(true);
  });
});

// ── /api/admin/hub/users admin status + admin deletion (issue #274) ───────────

describe("admin — admin status and admin deletion (#274)", () => {
  let app: FastifyInstance;
  let token: string;

  /** Create a guest and return its id. */
  async function createGuest(username: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
      payload: { username, password: "guestpass1" },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { id: string }).id;
  }

  function isAdminOf(id: string): number {
    return (
      app.db.prepare("SELECT is_admin FROM users WHERE id = ?").get(id) as {
        is_admin: number;
      }
    ).is_admin;
  }

  beforeEach(async () => {
    app = await buildApp(testConfig);
    await app.ready();
    seedAdmin(app);
    token = await loginAs(app, "owner", "adminpass");
  });

  afterEach(async () => {
    await app.close();
  });

  it("PUT /users/:id/admin { isAdmin: true } → promotes a guest (204)", async () => {
    const id = await createGuest("promoteme");
    expect(isAdminOf(id)).toBe(0);

    const res = await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${id}/admin`,
      headers: authHeader(token),
      payload: { isAdmin: true },
    });
    expect(res.statusCode).toBe(204);
    expect(isAdminOf(id)).toBe(1);
  });

  it("a promoted user can then reach an owner-only endpoint", async () => {
    const id = await createGuest("promoted");

    const before = await app.inject({
      method: "GET",
      url: "/api/admin/hub/users",
      headers: authHeader(await loginAs(app, "promoted", "guestpass1")),
    });
    expect(before.statusCode).toBe(403);

    await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${id}/admin`,
      headers: authHeader(token),
      payload: { isAdmin: true },
    });

    const after = await app.inject({
      method: "GET",
      url: "/api/admin/hub/users",
      headers: authHeader(await loginAs(app, "promoted", "guestpass1")),
    });
    expect(after.statusCode).toBe(200);
  });

  it("PUT /users/:id/admin { isAdmin: false } → demotes another admin and revokes their access", async () => {
    const id = await createGuest("demoteme");
    await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${id}/admin`,
      headers: authHeader(token),
      payload: { isAdmin: true },
    });
    expect(isAdminOf(id)).toBe(1);

    const res = await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${id}/admin`,
      headers: authHeader(token),
      payload: { isAdmin: false },
    });
    expect(res.statusCode).toBe(204);
    expect(isAdminOf(id)).toBe(0);

    const denied = await app.inject({
      method: "GET",
      url: "/api/admin/hub/users",
      headers: authHeader(await loginAs(app, "demoteme", "guestpass1")),
    });
    expect(denied.statusCode).toBe(403);
  });

  it("the users list reflects the new admin flag", async () => {
    const id = await createGuest("listme");
    await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${id}/admin`,
      headers: authHeader(token),
      payload: { isAdmin: true },
    });

    const list = await app.inject({
      method: "GET",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
    });
    const users = list.json() as Array<{ id: string; isAdmin: boolean }>;
    expect(users.find((u) => u.id === id)?.isAdmin).toBe(true);
  });

  it("PUT /users/:id/admin on own account → 400 and leaves is_admin untouched", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/hub/users/admin-1/admin",
      headers: authHeader(token),
      payload: { isAdmin: false },
    });
    expect(res.statusCode).toBe(400);
    expect(isAdminOf("admin-1")).toBe(1);
  });

  it("PUT /users/:id/admin without a boolean isAdmin → 400", async () => {
    const id = await createGuest("badbody");
    for (const payload of [{}, { isAdmin: "true" }, { isAdmin: 1 }]) {
      const res = await app.inject({
        method: "PUT",
        url: `/api/admin/hub/users/${id}/admin`,
        headers: authHeader(token),
        payload,
      });
      expect(res.statusCode).toBe(400);
    }
    expect(isAdminOf(id)).toBe(0);
  });

  it("PUT /users/:id/admin for an unknown id → 404", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/hub/users/nonexistent-id/admin",
      headers: authHeader(token),
      payload: { isAdmin: true },
    });
    expect(res.statusCode).toBe(404);
  });

  it("PUT /users/:id/admin targeting the __system__ placeholder → 400", async () => {
    const sys = app.db
      .prepare("SELECT id FROM users WHERE username = '__system__'")
      .get() as { id: string };

    const res = await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${sys.id}/admin`,
      headers: authHeader(token),
      payload: { isAdmin: true },
    });
    expect(res.statusCode).toBe(400);
    expect(isAdminOf(sys.id)).toBe(0);
  });

  it("PUT /users/:id/admin as a non-admin → 403 and no change", async () => {
    const id = await createGuest("nosy");
    const guestToken = await loginAs(app, "nosy", "guestpass1");

    const res = await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${id}/admin`,
      headers: authHeader(guestToken),
      payload: { isAdmin: true },
    });
    expect(res.statusCode).toBe(403);
    expect(isAdminOf(id)).toBe(0);
  });

  it("DELETE /users/:id → an admin can now delete another admin (204)", async () => {
    const id = await createGuest("otheradmin");
    await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${id}/admin`,
      headers: authHeader(token),
      payload: { isAdmin: true },
    });

    const res = await app.inject({
      method: "DELETE",
      url: `/api/admin/hub/users/${id}`,
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(204);
    expect(
      app.db.prepare("SELECT id FROM users WHERE id = ?").get(id),
    ).toBeUndefined();
  });

  it("DELETE reassigns instances.owner_id to the acting admin instead of failing the FK", async () => {
    const id = await createGuest("instanceowner");
    app.db
      .prepare("UPDATE instances SET owner_id = ? WHERE id = 'local'")
      .run(id);

    const res = await app.inject({
      method: "DELETE",
      url: `/api/admin/hub/users/${id}`,
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(204);

    const local = app.db
      .prepare("SELECT owner_id FROM instances WHERE id = 'local'")
      .get() as { owner_id: string };
    expect(local.owner_id).toBe("admin-1");
  });

  it("DELETE targeting the __system__ placeholder → 400", async () => {
    const sys = app.db
      .prepare("SELECT id FROM users WHERE username = '__system__'")
      .get() as { id: string };

    const res = await app.inject({
      method: "DELETE",
      url: `/api/admin/hub/users/${sys.id}`,
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(400);
    expect(
      app.db.prepare("SELECT id FROM users WHERE id = ?").get(sys.id),
    ).toBeDefined();
  });

  it("DELETE cascades the target's stars and play events", async () => {
    const id = await createGuest("hasdata");
    app.db
      .prepare(
        "INSERT INTO user_stars (user_id, kind, target_id) VALUES (?, 'album', 'al-1')",
      )
      .run(id);
    app.db
      .prepare(
        "INSERT INTO play_events (id, user_id, unified_track_id) VALUES ('pe-1', ?, 'tr-1')",
      )
      .run(id);

    const res = await app.inject({
      method: "DELETE",
      url: `/api/admin/hub/users/${id}`,
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(204);

    expect(
      app.db
        .prepare("SELECT COUNT(*) AS n FROM user_stars WHERE user_id = ?")
        .get(id),
    ).toEqual({ n: 0 });
    expect(
      app.db
        .prepare("SELECT COUNT(*) AS n FROM play_events WHERE user_id = ?")
        .get(id),
    ).toEqual({ n: 0 });
  });

  it("POST /users cannot claim the reserved __system__ username", async () => {
    // Re-home `instances.local` first: the placeholder exists only to satisfy
    // that FK, and this hub already has a real admin to hand it to.
    app.db.prepare("UPDATE instances SET owner_id = 'admin-1'").run();
    app.db.prepare("DELETE FROM users WHERE username = '__system__'").run();

    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
      payload: { username: "__system__", password: "guestpass1" },
    });
    expect(res.statusCode).toBe(400);
    expect(
      app.db
        .prepare("SELECT COUNT(*) AS n FROM users WHERE username = '__system__'")
        .get(),
    ).toEqual({ n: 0 });
  });

  it("PUT /users/:id/password targeting the __system__ placeholder → 400", async () => {
    const sys = app.db
      .prepare("SELECT id, password_enc FROM users WHERE username = '__system__'")
      .get() as { id: string; password_enc: string };

    const res = await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${sys.id}/password`,
      headers: authHeader(token),
      payload: { password: "sneakypass1" },
    });
    expect(res.statusCode).toBe(400);
    expect(
      (
        app.db
          .prepare("SELECT password_enc FROM users WHERE id = ?")
          .get(sys.id) as { password_enc: string }
      ).password_enc,
    ).toBe(sys.password_enc);
  });

  it("otherAdminCount reaches zero once a concurrent write removes the acting admin", () => {
    // The state the demote/delete race produces: `requireOwner` authorized
    // both admins from its preHandler read, then the first write landed. No
    // single request can reach it — the second admin would just 403 — so the
    // guard is asserted directly rather than by racing two injects.
    const request = { server: app } as unknown as FastifyRequest;
    app.db
      .prepare(
        "INSERT INTO users (id, username, password_enc, is_admin) VALUES ('admin-2', 'racer', '', 1)",
      )
      .run();

    // Both still admins: demoting or deleting either is allowed.
    expect(otherAdminCount(request, "admin-1")).toBe(1);
    expect(otherAdminCount(request, "admin-2")).toBe(1);

    // admin-1's write lands first. admin-2's handler now sees no other admin
    // and must refuse.
    app.db.prepare("UPDATE users SET is_admin = 0 WHERE id = 'admin-2'").run();
    expect(otherAdminCount(request, "admin-1")).toBe(0);
  });

});

// ── owner-account protection ─────────────────────────────────────────────────────────────────────

describe("admin — the POUTINE_OWNER_USERNAME account is protected (#274)", () => {
  let app: FastifyInstance;
  let token: string;
  let ownerId: string;

  beforeEach(async () => {
    // A real owner username makes `seedOwner` insert the config-seeded row at
    // boot; `seedAdmin` then adds a second, unrelated admin to act as.
    app = await buildApp({
      ...testConfig,
      poutineOwnerUsername: "hubowner",
      poutineOwnerPassword: "hubownerpass",
    });
    await app.ready();
    ownerId = (
      app.db
        .prepare("SELECT id FROM users WHERE username = 'hubowner'")
        .get() as { id: string }
    ).id;
    seedAdmin(app, "otheradmin", "adminpass");
    token = await loginAs(app, "otheradmin", "adminpass");
  });

  afterEach(async () => {
    await app.close();
  });

  it("DELETE on the owner row → 400 and the row survives", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: `/api/admin/hub/users/${ownerId}`,
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/POUTINE_OWNER_USERNAME/);
    expect(
      app.db.prepare("SELECT id FROM users WHERE id = ?").get(ownerId),
    ).toBeDefined();
  });

  it("demoting the owner → 400 and is_admin stays 1", async () => {
    const res = await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${ownerId}/admin`,
      headers: authHeader(token),
      payload: { isAdmin: false },
    });
    expect(res.statusCode).toBe(400);
    expect(
      app.db.prepare("SELECT is_admin FROM users WHERE id = ?").get(ownerId),
    ).toEqual({ is_admin: 1 });
  });

  it("promoting the owner is still allowed — it is the recovery path", async () => {
    app.db.prepare("UPDATE users SET is_admin = 0 WHERE id = ?").run(ownerId);

    const res = await app.inject({
      method: "PUT",
      url: `/api/admin/hub/users/${ownerId}/admin`,
      headers: authHeader(token),
      payload: { isAdmin: true },
    });
    expect(res.statusCode).toBe(204);
    expect(
      app.db.prepare("SELECT is_admin FROM users WHERE id = ?").get(ownerId),
    ).toEqual({ is_admin: 1 });
  });

  it("an ordinary guest is still deletable on the same hub", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/admin/hub/users",
      headers: authHeader(token),
      payload: { username: "plainguest", password: "guestpass1" },
    });
    const guestId = (created.json() as { id: string }).id;

    const res = await app.inject({
      method: "DELETE",
      url: `/api/admin/hub/users/${guestId}`,
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(204);
  });
});

// ── /api/admin/hub/peers ──────────────────────────────────────────────────────────────

describe("admin — peers", () => {
  let app: FastifyInstance;
  let token: string;

  beforeEach(async () => {
    app = await buildApp(testConfig);
    await app.ready();
    seedAdmin(app);
    token = await loginAs(app, "owner", "adminpass");
  });

  afterEach(async () => {
    await app.close();
  });

  it("GET /api/admin/hub/peers → returns an array (empty when no peers configured)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/admin/hub/peers",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.json())).toBe(true);
  });

  describe("Last Seen vs Last Sync (#154)", () => {
    const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

    function seedPeerWithTimes(url: string) {
      const raw = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32);
      seedPeer(app, { id: "peer-x", url, publicKeySpec: `ed25519:${raw.toString("base64")}` });
      app.db
        .prepare(
          "UPDATE instances SET last_seen = '2026-01-02 03:04:05', last_synced_at = '2026-01-01 00:00:00' WHERE id = 'peer-x'",
        )
        .run();
    }

    async function getPeer() {
      const res = await app.inject({
        method: "GET",
        url: "/api/admin/hub/peers",
        headers: authHeader(token),
      });
      expect(res.statusCode).toBe(200);
      return (res.json() as Array<{ id: string; lastSeen: string | null; lastSynced: string | null; status: string }>)
        .find((p) => p.id === "peer-x")!;
    }

    it("returns both timestamps as ISO-8601 UTC, distinct", async () => {
      // Port 9 (discard) refuses → health check fails → last_seen untouched.
      seedPeerWithTimes("http://127.0.0.1:9");
      const peer = await getPeer();
      expect(peer.status).toBe("offline");
      expect(peer.lastSeen).toBe("2026-01-02T03:04:05Z");
      expect(peer.lastSynced).toBe("2026-01-01T00:00:00Z");
    });

    it("a successful health check counts as being seen; Last Sync is unchanged", async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", appVersion: "9.9.9", apiVersion: 7 }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      try {
        seedPeerWithTimes(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        const peer = await getPeer();
        expect(peer.status).toBe("online");
        expect(peer.lastSeen).toMatch(ISO_UTC);
        expect(Date.now() - Date.parse(peer.lastSeen!)).toBeLessThan(60_000);
        expect(peer.lastSynced).toBe("2026-01-01T00:00:00Z");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});

// ── /api/admin/hub/peers/data ─────────────────────────────────────────────────────────

describe("admin — delete peer data", () => {
  let app: FastifyInstance;
  let token: string;

  beforeEach(async () => {
    app = await buildApp(testConfig);
    await app.ready();
    seedAdmin(app);
    token = await loginAs(app, "owner", "adminpass");

    // Seed a fake peer instance and some peer data
    app.db.prepare(
      `INSERT OR IGNORE INTO instances (id, name, url, adapter_type, encrypted_credentials, owner_id, status, last_synced_at, track_count)
       VALUES ('peer-1', 'Peer One', 'http://peer1.example.com', 'subsonic', '', 'admin-1', 'online', datetime('now'), 5)`,
    ).run();
    app.db.prepare(
      `INSERT OR IGNORE INTO instance_artists (id, instance_id, remote_id, name)
       VALUES ('peer-1:artist-1', 'peer-1', 'artist-1', 'Test Artist')`,
    ).run();
    app.db.prepare(
      `INSERT OR IGNORE INTO instance_albums (id, instance_id, remote_id, name, artist_id, artist_name, track_count, duration_ms)
       VALUES ('peer-1:album-1', 'peer-1', 'album-1', 'Test Album', 'peer-1:artist-1', 'Test Artist', 1, 60000)`,
    ).run();
    app.db.prepare(
      `INSERT OR IGNORE INTO instance_tracks (id, instance_id, remote_id, album_id, title, artist_name, duration_ms, track_number, disc_number, bitrate, format, size)
       VALUES ('peer-1:track-1', 'peer-1', 'track-1', 'peer-1:album-1', 'Test Track', 'Test Artist', 60000, 1, 1, 128, 'mp3', 1000000)`,
    ).run();
  });

  afterEach(async () => {
    await app.close();
  });

  it("DELETE /api/admin/hub/peers/data → returns 200 with { deleted: true }", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/admin/hub/peers/data",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ deleted: true });
  });

  it("DELETE /api/admin/hub/peers/data → clears peer instance data and resets sync state", async () => {
    await app.inject({
      method: "DELETE",
      url: "/api/admin/hub/peers/data",
      headers: authHeader(token),
    });

    const artists = app.db
      .prepare("SELECT * FROM instance_artists WHERE instance_id != 'local'")
      .all();
    expect(artists).toHaveLength(0);

    const albums = app.db
      .prepare("SELECT * FROM instance_albums WHERE instance_id != 'local'")
      .all();
    expect(albums).toHaveLength(0);

    const tracks = app.db
      .prepare("SELECT * FROM instance_tracks WHERE instance_id != 'local'")
      .all();
    expect(tracks).toHaveLength(0);

    const peer = app.db
      .prepare("SELECT * FROM instances WHERE id = 'peer-1'")
      .get() as { last_synced_at: string | null; track_count: number; status: string };
    expect(peer.last_synced_at).toBeNull();
    expect(peer.track_count).toBe(0);
    expect(peer.status).toBe("offline");
  });

  it("DELETE /api/admin/hub/peers/data → 401 without auth", async () => {
    const res = await app.inject({ method: "DELETE", url: "/api/admin/hub/peers/data" });
    expect(res.statusCode).toBe(401);
  });
});

// ── /api/admin/hub/peers/:id lifecycle (issue #244, Phase 2) ─────────────────────────

describe("admin — peer lifecycle", () => {
  let app: FastifyInstance;
  let token: string;

  function seedPeer(id: string, lifecycle = "active") {
    app.db
      .prepare(
        `INSERT OR IGNORE INTO instances (id, name, url, adapter_type, encrypted_credentials, owner_id, status, public_key, lifecycle)
         VALUES (?, ?, ?, 'subsonic', '', 'admin-1', 'online', 'ed25519:${Buffer.alloc(32, 7).toString("base64")}', ?)`,
      )
      .run(id, id, `http://${id}.example.com`, lifecycle);
    app.peerRegistry.reload();
  }

  beforeEach(async () => {
    app = await buildApp(testConfig);
    await app.ready();
    seedAdmin(app);
    token = await loginAs(app, "owner", "adminpass");
  });

  afterEach(async () => {
    await app.close();
  });

  it("POST /peers/:id/disable → sets lifecycle=disabled and reloads the registry", async () => {
    seedPeer("peer-a");
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/peer-a/disable",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: "peer-a", lifecycle: "disabled" });
    expect(app.peerRegistry.peers.get("peer-a")?.lifecycle).toBe("disabled");
  });

  it("disable → enable round trip returns to active and reloads the registry", async () => {
    seedPeer("peer-b");
    await app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/peer-b/disable",
      headers: authHeader(token),
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/peer-b/enable",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: "peer-b", lifecycle: "active" });
    expect(app.peerRegistry.peers.get("peer-b")?.lifecycle).toBe("active");
  });

  it("POST /peers/:id/disable for unknown id → 404", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/nonexistent/disable",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(404);
  });

  it("POST /peers/local/disable → rejected (400)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/local/disable",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(400);
  });

  it("tombstoned peer cannot be disabled", async () => {
    seedPeer("peer-c", "tombstoned");
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/peer-c/disable",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(409);
  });

  it("tombstoned peer cannot be enabled", async () => {
    seedPeer("peer-d", "tombstoned");
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/peer-d/enable",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(409);
  });

  it("unauthenticated request → 401", async () => {
    seedPeer("peer-e");
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/peer-e/disable",
    });
    expect(res.statusCode).toBe(401);
  });

  it("authenticated non-admin user → 403", async () => {
    seedPeer("peer-e2");
    const enc = setPassword("userpass", app.passwordKey);
    app.db
      .prepare(
        "INSERT INTO users (id, username, password_enc, is_admin) VALUES (?, ?, ?, 0)",
      )
      .run("user-1", "regular", enc);
    const userToken = await loginAs(app, "regular", "userpass");
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/peer-e2/disable",
      headers: authHeader(userToken),
    });
    expect(res.statusCode).toBe(403);
  });

  it("DELETE /peers/:id → tombstones the peer and writes a verifiable signed tombstone", async () => {
    seedPeer("peer-f");
    const res = await app.inject({
      method: "DELETE",
      url: "/api/admin/hub/peers/peer-f",
      headers: authHeader(token),
      payload: { reason: "spamming gossip" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ id: "peer-f", lifecycle: "tombstoned" });
    expect(body.tombstone.reason).toBe("spamming gossip");
    expect(app.peerRegistry.peers.get("peer-f")?.lifecycle).toBe("tombstoned");

    const row = app.db
      .prepare("SELECT * FROM peer_tombstones WHERE instance_id = 'peer-f'")
      .get() as {
      instance_id: string;
      removed_by: string;
      reason: string | null;
      created_at: string;
      signature: string;
    };
    expect(row).toBeTruthy();
    const { verifyTombstone } = await import("../src/federation/tombstones.js");
    const { createPublicKey } = await import("node:crypto");
    expect(
      verifyTombstone(
        {
          instanceId: row.instance_id,
          removedBy: row.removed_by,
          reason: row.reason,
          createdAt: row.created_at,
          signature: row.signature,
        },
        createPublicKey(app.privateKey),
      ),
    ).toBe(true);
  });

  it("DELETE /peers/:id is idempotent — deleting an already-tombstoned peer doesn't error or duplicate the row", async () => {
    seedPeer("peer-g");
    const first = await app.inject({
      method: "DELETE",
      url: "/api/admin/hub/peers/peer-g",
      headers: authHeader(token),
    });
    expect(first.statusCode).toBe(200);
    const firstCreatedAt = first.json().tombstone.createdAt;

    const second = await app.inject({
      method: "DELETE",
      url: "/api/admin/hub/peers/peer-g",
      headers: authHeader(token),
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().tombstone.createdAt).toBe(firstCreatedAt);

    const count = app.db
      .prepare("SELECT COUNT(*) AS n FROM peer_tombstones WHERE instance_id = 'peer-g'")
      .get() as { n: number };
    expect(count.n).toBe(1);
  });

  it("DELETE /peers/:id for unknown id → 404", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/admin/hub/peers/nonexistent",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(404);
  });

  it("DELETE /peers/local → rejected (400)", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/admin/hub/peers/local",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(400);
  });
});

// ── /api/admin/hub/sync ───────────────────────────────────────────────────────────────

describe("admin — sync", () => {
  let app: FastifyInstance;
  let token: string;

  beforeEach(async () => {
    app = await buildApp(testConfig);
    await app.ready();
    seedAdmin(app);
    token = await loginAs(app, "owner", "adminpass");
  });

  afterEach(async () => {
    await app.close();
  });

  it("POST /api/admin/hub/sync → returns 200 with local + peers result shape", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/sync",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // syncAll always returns this shape even when Navidrome is unreachable
    expect(body).toHaveProperty("local");
    expect(body).toHaveProperty("peers");
    expect(Array.isArray(body.peers)).toBe(true);
    expect(body.local).toHaveProperty("errors");
  });
});

// ── /api/admin/hub/instance ───────────────────────────────────────────────────────────

/** Wrap a value in a Subsonic JSON envelope. */
function subsonicEnvelope(payload: Record<string, unknown>) {
  return JSON.stringify({
    "subsonic-response": { status: "ok", version: "1.16.1", ...payload },
  });
}

describe("admin — instance", () => {
  let app: FastifyInstance;
  let token: string;
  let fetchMock: Mock;

  beforeEach(async () => {
    app = await buildApp(testConfig);
    await app.ready();
    seedAdmin(app);
    token = await loginAs(app, "owner", "adminpass");

    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  it("GET /api/admin/hub/instance → returns instanceId, publicKey, and navidrome fields", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        subsonicEnvelope({
          scanStatus: { scanning: false, count: 0, folderCount: 2, lastScan: "2024-06-01T10:00:00Z" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res = await app.inject({
      method: "GET",
      url: "/api/admin/hub/instance",
      headers: authHeader(token),
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(typeof body.instanceId).toBe("string");
    expect(body.publicKey).toMatch(/^ed25519:/);
    expect(typeof body.appVersion).toBe("string");
    expect(typeof body.apiVersion).toBe("number");
    expect(typeof body.artistCount).toBe("number");
    expect(typeof body.albumCount).toBe("number");
    expect(typeof body.trackCount).toBe("number");
    expect(body.navidrome.reachable).toBe(true);
    expect(body.navidrome.scanning).toBe(false);
    expect(body.navidrome.folderCount).toBe(2);
    expect(body.navidrome.lastScan).toBe("2024-06-01T10:00:00Z");
    expect(typeof body.navidrome.trackCount).toBe("number");
    expect(body.navidrome.status).toBe("online"); // seeded as online by seedSyntheticInstances
  });

  it("GET /api/admin/hub/instance → reachable=false when Navidrome is down", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const res = await app.inject({
      method: "GET",
      url: "/api/admin/hub/instance",
      headers: authHeader(token),
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.navidrome.reachable).toBe(false);
    expect(body.navidrome.scanning).toBe(false);
    expect(body.navidrome.lastScan).toBeNull();
    expect(body.navidrome.folderCount).toBeNull();
  });

  it("GET /api/admin/hub/instance → 401 without auth", async () => {
    const res = await app.inject({ method: "GET", url: "/api/admin/hub/instance" });
    expect(res.statusCode).toBe(401);
  });

  it("POST /api/admin/hub/instance/scan → triggers scan and returns status", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        subsonicEnvelope({
          scanStatus: { scanning: true, count: 0, folderCount: 2, lastScan: "2024-06-01T10:00:00Z" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/instance/scan",
      headers: authHeader(token),
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.scanning).toBe(true);
    expect(body.folderCount).toBe(2);

    const calledUrl = new URL(fetchMock.mock.calls[0][0] as string);
    expect(calledUrl.pathname).toBe("/rest/startScan");
  });

  it("POST /api/admin/hub/instance/scan → 502 when Navidrome is unreachable", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const res = await app.inject({
      method: "POST",
      url: "/api/admin/hub/instance/scan",
      headers: authHeader(token),
    });

    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatch(/unreachable/i);
  });

  it("POST /api/admin/hub/instance/scan → 401 without auth", async () => {
    const res = await app.inject({ method: "POST", url: "/api/admin/hub/instance/scan" });
    expect(res.statusCode).toBe(401);
  });
});

// ── /api/admin/hub/cache ──────────────────────────────────────────────────────────────

describe("admin — cache", () => {
  let app: FastifyInstance;
  let token: string;

  beforeEach(async () => {
    app = await buildApp(testConfig);
    await app.ready();
    seedAdmin(app);
    token = await loginAs(app, "owner", "adminpass");
  });

  afterEach(async () => {
    await app.close();
  });

  it("GET /api/admin/hub/cache → returns cache stats with expected keys", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/admin/hub/cache",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(typeof body.artCacheMaxBytes).toBe("number");
    expect(typeof body.artCacheCurrentBytes).toBe("number");
    expect(typeof body.artCacheFileCount).toBe("number");
  });

  it("PUT /api/admin/hub/cache with artCacheMaxBytes → updates and returns new stats", async () => {
    const newMax = 50 * 1024 * 1024; // 50 MB
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/hub/cache",
      headers: authHeader(token),
      payload: { artCacheMaxBytes: newMax },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.artCacheMaxBytes).toBe(newMax);
  });

  it("PUT /api/admin/hub/cache with negative value → 400", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/hub/cache",
      headers: authHeader(token),
      payload: { artCacheMaxBytes: -1 },
    });
    expect(res.statusCode).toBe(400);
  });

  it("DELETE /api/admin/hub/cache → clears cache and returns 204", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: "/api/admin/hub/cache",
      headers: authHeader(token),
    });
    expect(res.statusCode).toBe(204);
  });
});

describe("admin — accept a held library shrink (#297)", () => {
  let app: FastifyInstance;
  let token: string;

  beforeEach(async () => {
    app = await buildApp(testConfig);
    await app.ready();
    token = await loginAs(app, "owner", seedAdmin(app));
  });

  afterEach(async () => {
    await app.close();
  });

  const accept = (id: string, auth = authHeader(token)) =>
    app.inject({ method: "POST", url: `/api/admin/hub/instances/${id}/accept-shrink`, headers: auth });
  const flag = () =>
    (app.db.prepare("SELECT accept_shrink_once FROM instances WHERE id = 'local'").get() as {
      accept_shrink_once: number;
    }).accept_shrink_once;

  it("arms the one-shot override when a shrink is held, and reports the hold", async () => {
    app.db.prepare("UPDATE instances SET shrink_held_at = datetime('now') WHERE id = 'local'").run();

    const info = await app.inject({ method: "GET", url: "/api/admin/hub/instance", headers: authHeader(token) });
    expect(info.json().navidrome.shrinkHeldAt).toMatch(/Z$/);

    const res = await accept("local");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: "local", acceptShrinkOnce: true });
    expect(flag()).toBe(1);
  });

  it("refuses to pre-arm the override when nothing is held", async () => {
    const res = await accept("local");
    expect(res.statusCode).toBe(409);
    expect(flag()).toBe(0);
  });

  it("404s an unknown instance", async () => {
    expect((await accept("no-such-instance")).statusCode).toBe(404);
  });

  it("is owner-only", async () => {
    app.db.prepare("UPDATE instances SET shrink_held_at = datetime('now') WHERE id = 'local'").run();
    app.db
      .prepare("INSERT INTO users (id, username, password_enc, is_admin) VALUES ('u-2', 'listener', ?, 0)")
      .run(setPassword("listenerpass", app.passwordKey));
    const listener = await loginAs(app, "listener", "listenerpass");

    expect((await accept("local", authHeader(listener))).statusCode).toBe(403);
    expect((await accept("local", {} as { authorization: string })).statusCode).toBe(401);
    expect(flag()).toBe(0);
  });
});
