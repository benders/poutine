/** Unknown usernames must cost a password decrypt on /rest/* (#315). */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";

const decrypts = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/auth/password-crypto.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/auth/password-crypto.js")>();
  return {
    ...real,
    decryptPassword: (...args: Parameters<typeof real.decryptPassword>) => {
      decrypts.count += 1;
      return real.decryptPassword(...args);
    },
  };
});

import { buildApp } from "../src/server.js";
import { setPassword } from "../src/auth/passwords.js";

describe("Subsonic unknown-username decoy (#315)", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp({ databasePath: ":memory:", jwtSecret: "decoy-test-secret" });
    app.db
      .prepare("INSERT INTO users (id, username, password_enc, is_admin) VALUES (?, ?, ?, 0)")
      .run("alice-1", "alice", setPassword("alicepass1", app.passwordKey));
  });
  afterEach(async () => {
    await app.close();
  });

  async function attempt(query: string) {
    decrypts.count = 0;
    const res = await app.inject({ url: `/rest/ping?${query}&v=1.16.1&c=test&f=json` });
    return { decrypts: decrypts.count, error: res.json()["subsonic-response"].error };
  }

  it.each([
    ["u+p", "p=wrong"],
    ["u+t+s", `t=${"0".repeat(32)}&s=abcdef`],
  ])("%s: unknown user and wrong password do the same work and answer alike", async (_n, creds) => {
    const known = await attempt(`u=alice&${creds}`);
    const unknown = await attempt(`u=nobody&${creds}`);
    expect(known.decrypts).toBe(1);
    expect(known.error.code).toBe(40);
    expect(unknown).toEqual(known);
  });
});
