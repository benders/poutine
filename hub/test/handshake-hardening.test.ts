/**
 * Handshake and re-admission correctness: a failed attempt never loses the
 * tombstone, peer-asserted dates are bounded, older supported hubs may join,
 * and the unauthenticated route is rate-limited and says nothing internal.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  canonicalInvitationPayload,
  decodeInvitation,
  encodeInvitation,
  signInviteeProof,
} from "../src/federation/invitations.js";
import { signRequest } from "../src/federation/signing.js";
import {
  createTombstone,
  isPlausiblePastDate,
  tombstonePayload,
  tombstoneVerdict,
} from "../src/federation/tombstones.js";
import { ingestGossipEntry, ingestGossipTombstone } from "../src/federation/gossip.js";
import { MIN_FEDERATION_API_VERSION } from "../src/federation/verify-peer-request.js";
import { HANDSHAKES_PER_ADDRESS, HANDSHAKES_PER_INVITATION } from "../src/routes/federation.js";
import { admit, startHub, type Hub } from "./helpers/hub-setup.js";

const HOUR = 60 * 60 * 1000;

let a: Hub;
let b: Hub;
const servers: http.Server[] = [];

beforeEach(async () => {
  a = await startHub("hh-a");
  b = await startHub("hh-b");
});
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  for (const h of [a, b]) {
    await h.app.close();
    if (fs.existsSync(h.keyPath)) fs.unlinkSync(h.keyPath);
  }
});

async function invite(from: Hub, ourUrl = from.url): Promise<string> {
  const res = await from.app.inject({
    method: "POST",
    url: "/api/admin/hub/peers/invite",
    headers: { authorization: `Bearer ${from.token}` },
    payload: { ourUrl, expiresInSec: 600 },
  });
  expect(res.statusCode).toBe(200);
  return (res.json() as { invitation: string }).invitation;
}

interface Invitee {
  id: string;
  url: string;
  key: KeyObject;
  spec: string;
}

function newInvitee(id: string, url: string): Invitee {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32);
  return { id, url, key: privateKey, spec: `ed25519:${raw.toString("base64")}` };
}

function handshake(hub: Hub, invitation: string, who: Invitee, remoteAddress?: string) {
  const { nonce } = decodeInvitation(invitation).payload;
  return hub.app.inject({
    method: "POST",
    url: "/federation/handshake",
    remoteAddress,
    payload: {
      invitation,
      invitee: {
        id: who.id,
        url: who.url,
        public_key: who.spec,
        proof_signature: signInviteeProof(who.key, nonce),
      },
    },
  });
}

async function healthServer(apiVersion: number): Promise<{ url: string; hits: () => number }> {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits++;
    res.end(JSON.stringify({ apiVersion, appVersion: "0.0.0" }));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits: () => hits };
}

function evict(hub: Hub, id: string) {
  return hub.app.inject({
    method: "DELETE",
    url: `/api/admin/hub/peers/${id}`,
    headers: { authorization: `Bearer ${hub.token}` },
  });
}

const tombstoneOf = (hub: Hub, id: string) =>
  hub.app.db.prepare("SELECT * FROM peer_tombstones WHERE instance_id = ?").get(id);
const lifecycleOf = (hub: Hub, id: string) =>
  (hub.app.db.prepare("SELECT lifecycle FROM instances WHERE id = ?").get(id) as
    | { lifecycle: string }
    | undefined)?.lifecycle;

const tick = () => new Promise((r) => setTimeout(r, 15));

describe("failed re-admission keeps the tombstone", () => {
  it("handshake: health check fails, then a retry of the same invitation succeeds", async () => {
    await admit(a, b);
    await evict(a, "hh-b");
    await tick();
    const invitation = await invite(a);
    const self = { id: "hh-b", key: b.app.privateKey, spec: b.app.publicKeySpec };

    const failed = await handshake(a, invitation, { ...self, url: "http://127.0.0.1:1" });
    expect(failed.statusCode).toBe(502);
    expect(tombstoneOf(a, "hh-b")).toBeDefined();
    expect(lifecycleOf(a, "hh-b")).toBe("tombstoned");

    const retried = await handshake(a, invitation, { ...self, url: b.url });
    expect(retried.statusCode).toBe(200);
    expect(tombstoneOf(a, "hh-b")).toBeUndefined();
    expect(lifecycleOf(a, "hh-b")).toBe("active");
  });

  it("handshake: an eviction that lands during the health check wins", async () => {
    let onHealth = () => {};
    const server = http.createServer((_req, res) => {
      onHealth();
      res.end(JSON.stringify({ apiVersion: 99 }));
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const invitation = await invite(a);
    onHealth = () => {
      createTombstone(a.app.db, a.app.privateKey, { instanceId: "racer", removedBy: "hh-a" });
    };
    await tick();
    const res = await handshake(a, invitation, newInvitee("racer", url));
    expect(res.statusCode).toBe(403);
    expect(lifecycleOf(a, "racer")).toBeUndefined();
    expect(tombstoneOf(a, "racer")).toBeDefined();
    const { nonce } = decodeInvitation(invitation).payload;
    expect(
      a.app.db.prepare("SELECT consumed_at FROM invitations WHERE nonce = ?").get(nonce),
    ).toEqual({ consumed_at: null });
  });

  it("accept: the inviter is unreachable", async () => {
    await admit(a, b);
    await evict(b, "hh-a");
    await tick();
    const res = await b.app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/accept",
      headers: { authorization: `Bearer ${b.token}` },
      payload: { invitation: await invite(a, "http://127.0.0.1:1"), ourUrl: b.url },
    });
    expect(res.statusCode).toBe(502);
    expect(tombstoneOf(b, "hh-a")).toBeDefined();
    expect(lifecycleOf(b, "hh-a")).toBe("tombstoned");
  });

  it("a tombstone for an instance we hold no row for also blocks an older invitation", async () => {
    const invitation = await invite(a);
    await tick();
    createTombstone(a.app.db, a.app.privateKey, { instanceId: "ghost", removedBy: "hh-a" });
    const { url, hits } = await healthServer(8);
    const res = await handshake(a, invitation, newInvitee("ghost", url));
    expect(res.statusCode).toBe(403);
    expect(hits()).toBe(0);
  });
});

describe("dates asserted by a peer", () => {
  it("isPlausiblePastDate", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    expect(isPlausiblePastDate("2025-12-31T00:00:00.000Z", now)).toBe(true);
    expect(isPlausiblePastDate("2026-01-01T00:04:59.000Z", now)).toBe(true);
    expect(isPlausiblePastDate("2026-01-01T00:05:01.000Z", now)).toBe(false);
    for (const bad of ["", "soon", undefined, null, 0, {}]) {
      expect(isPlausiblePastDate(bad, now)).toBe(false);
    }
  });

  it.each([
    ["future", () => new Date(Date.now() + HOUR).toISOString()],
    ["garbage", () => "not a date"],
  ])("refuses a correctly signed tombstone with a %s created_at", async (_n, date) => {
    await admit(a, b);
    const created_at = date();
    const outcome = ingestGossipTombstone(
      a.app.db,
      a.app.peerRegistry,
      {
        instance_id: "victim",
        removed_by: "hh-b",
        reason: null,
        created_at,
        signature: signRequest(
          b.app.privateKey,
          tombstonePayload({ instanceId: "victim", removedBy: "hh-b", createdAt: created_at }),
        ),
      },
      { sourceLabel: "test" },
    );
    expect(outcome).toBe("rejected");
    expect(tombstoneOf(a, "victim")).toBeUndefined();
  });

  function futureInvitation(hub: Hub, encoded: string) {
    const { payload } = decodeInvitation(encoded);
    payload.issued_at = new Date(Date.now() + HOUR).toISOString();
    payload.expires_at = new Date(Date.now() + 2 * HOUR).toISOString();
    return { payload, signature: signRequest(hub.app.privateKey, canonicalInvitationPayload(payload)) };
  }

  it("refuses a gossiped peer whose invitation is dated in the future", async () => {
    await admit(a, b);
    const signed = futureInvitation(b, await invite(b));
    const who = newInvitee("immortal", "http://127.0.0.1:9");
    const owner = a.app.db.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    const outcome = await ingestGossipEntry(
      a.app.db,
      a.app.peerRegistry,
      {
        id: who.id,
        url: who.url,
        public_key: who.spec,
        invitation_payload: signed.payload,
        invitation_signature: signed.signature,
        inviter_id: signed.payload.inviter_id,
        inviter_url: signed.payload.inviter_url,
        inviter_public_key: signed.payload.inviter_public_key,
      },
      { sourceLabel: "t", sourcePeerId: "hh-b", via: "gossip", ownerId: owner.id, knownIds: new Set() },
    );
    expect(outcome).toBe("rejected");
  });

  it("accept refuses an invitation dated in the future", async () => {
    const invitation = encodeInvitation(futureInvitation(a, await invite(a)));
    const res = await b.app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/accept",
      headers: { authorization: `Bearer ${b.token}` },
      payload: { invitation, ourUrl: b.url },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("clocks");
  });

  it("tombstoneVerdict never lets a future-dated invitation clear a tombstone", () => {
    createTombstone(a.app.db, a.app.privateKey, { instanceId: "x", removedBy: "hh-a" });
    expect(tombstoneVerdict(a.app.db, "x", new Date(Date.now() + HOUR).toISOString())).toBe("blocks");
    expect(tombstoneVerdict(a.app.db, "never-seen", "2020-01-01T00:00:00Z")).toBe("none");
  });
});

describe("handshake admission rules", () => {
  it("admits a hub at the floor version and refuses one below it", async () => {
    const ok = await healthServer(MIN_FEDERATION_API_VERSION);
    const old = await healthServer(MIN_FEDERATION_API_VERSION - 1);
    expect((await handshake(a, await invite(a), newInvitee("floor", ok.url))).statusCode).toBe(200);
    expect((await handshake(a, await invite(a), newInvitee("below", old.url))).statusCode).toBe(409);
    expect(lifecycleOf(a, "below")).toBeUndefined();
  });

  it("refuses a known id under a different key without using up the invitation", async () => {
    await admit(a, b);
    const { url } = await healthServer(8);
    const invitation = await invite(a);
    expect((await handshake(a, invitation, newInvitee("hh-b", url))).statusCode).toBe(409);
    expect((await handshake(a, invitation, newInvitee("someone-else", url))).statusCode).toBe(200);
    const row = a.app.db.prepare("SELECT public_key FROM instances WHERE id = 'hh-b'").get();
    expect(row).toEqual({ public_key: b.app.publicKeySpec });
  });

  it("refuses an id admitted under a different key during the health check", async () => {
    const first = newInvitee("racer", (await healthServer(8)).url);
    const firstInvitation = await invite(a);
    const server = http.createServer((_req, res) => {
      void handshake(a, firstInvitation, first).then((r) => {
        expect(r.statusCode).toBe(200);
        res.end(JSON.stringify({ apiVersion: 8 }));
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const invitation = await invite(a);
    const res = await handshake(a, invitation, newInvitee("racer", url));
    expect(res.statusCode).toBe(409);
    expect(a.app.db.prepare("SELECT public_key FROM instances WHERE id = 'racer'").get()).toEqual({
      public_key: first.spec,
    });
    const { nonce } = decodeInvitation(invitation).payload;
    expect(
      a.app.db.prepare("SELECT consumed_at FROM invitations WHERE nonce = ?").get(nonce),
    ).toEqual({ consumed_at: null });
  });

  it("does not echo internal error text", async () => {
    for (const payload of [
      { invitation: "!!", invitee: { id: "x", url: "x", public_key: "x", proof_signature: "x" } },
      { invitation: await invite(a), invitee: { id: "x", url: "x", public_key: "bad", proof_signature: "x" } },
    ]) {
      const res = await a.app.inject({ method: "POST", url: "/federation/handshake", payload });
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toContain("Error:");
    }
  });

  it("accept explains a refusal in this hub's own words", async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 401;
      res.end("<script>remote text</script>");
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await b.app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/accept",
      headers: { authorization: `Bearer ${b.token}` },
      payload: { invitation: await invite(a, url), ourUrl: b.url },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "Handshake rejected by inviter: HTTP 401" });
  });
});

describe("handshake rate limits", () => {
  it("per address, whatever the outcome", async () => {
    const send = (remoteAddress: string) =>
      a.app.inject({ method: "POST", url: "/federation/handshake", remoteAddress, payload: {} });
    for (let i = 0; i < HANDSHAKES_PER_ADDRESS; i++) {
      expect((await send("203.0.113.1")).statusCode).toBe(400);
    }
    const blocked = await send("203.0.113.1");
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect((await send("203.0.113.2")).statusCode).toBe(400);
  });

  it("per invitation, across addresses: bounds outbound health checks", async () => {
    const { url, hits } = await healthServer(1); // always refused, never consumed
    const invitation = await invite(a);
    const who = newInvitee("prober", url);
    const codes: number[] = [];
    for (let i = 0; i <= HANDSHAKES_PER_INVITATION; i++) {
      codes.push((await handshake(a, invitation, who, `203.0.113.${i + 1}`)).statusCode);
    }
    expect(codes.slice(0, -1).every((c) => c === 409)).toBe(true);
    expect(codes.at(-1)).toBe(429);
    expect(hits()).toBe(HANDSHAKES_PER_INVITATION);
  });
});
