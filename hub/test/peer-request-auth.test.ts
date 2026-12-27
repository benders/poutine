/**
 * Signed peer requests (federation v9): bound to one receiver, usable once,
 * verified before anything is written or revealed — identically on
 * /federation/* and /proxy/*. Pre-v9 peers keep working.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  canonicalBoundPayload,
  canonicalSigningPayload,
  signRequest,
} from "../src/federation/signing.js";
import { createFederationFetcher } from "../src/federation/sign-request.js";
import { ReplayGuard } from "../src/federation/verify-peer-request.js";
import {
  canonicalInvitationPayload,
  decodeInvitation,
  encodeInvitation,
} from "../src/federation/invitations.js";
import { admit, startHub, type Hub } from "./helpers/hub-setup.js";

const REFUSED = { error: "Peer authentication failed" };
const FED = "/federation/peers";
const PROXY = "/proxy/rest/getArtists";

let a: Hub; // sender
let b: Hub; // receiver
let c: Hub; // another receiver that knows A

beforeEach(async () => {
  a = await startHub("pra-a");
  b = await startHub("pra-b");
  c = await startHub("pra-c");
  await admit(b, a);
  await admit(c, a);
  // The announce fan-out talks to peers in the background; start from known state.
  await new Promise((r) => setTimeout(r, 30));
  for (const h of [b, c]) {
    h.app.db.prepare("UPDATE instances SET bound_signatures = 0, server_version = NULL").run();
    h.app.peerRegistry.reload();
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const h of [a, b, c]) {
    await h.app.close();
    if (fs.existsSync(h.keyPath)) fs.unlinkSync(h.keyPath);
  }
});

interface Opts {
  audience?: string;
  nonce?: string;
  timestamp?: number;
  form?: "v9" | "legacy" | "both";
  version?: string;
  method?: string;
  as?: string;
  body?: Buffer;
}

function headers(path: string, o: Opts = {}): Record<string, string> {
  const form = o.form ?? "v9";
  const fields = {
    method: o.method ?? "GET",
    path,
    bodyHash: o.body ? createHash("sha256").update(o.body).digest("hex") : "-",
    timestamp: String(o.timestamp ?? Date.now()),
    instanceId: o.as ?? "pra-a",
    userAssertion: "u",
  };
  const nonce = o.nonce ?? randomUUID();
  const h: Record<string, string> = {
    "x-poutine-instance": fields.instanceId,
    "x-poutine-user": "u",
    "x-poutine-timestamp": fields.timestamp,
    "poutine-api-version": o.version ?? "9",
  };
  if (form !== "v9") h["x-poutine-signature"] = signRequest(a.app.privateKey, canonicalSigningPayload(fields));
  if (form !== "legacy") {
    h["x-poutine-nonce"] = nonce;
    h["x-poutine-signature-v9"] = signRequest(
      a.app.privateKey,
      canonicalBoundPayload({ ...fields, audience: o.audience ?? "pra-b", nonce }),
    );
  }
  return h;
}

const get = (hub: Hub, url: string, h: Record<string, string>) =>
  hub.app.inject({ method: "GET", url, headers: h });

const row = (hub: Hub) =>
  hub.app.db
    .prepare("SELECT server_version, bound_signatures FROM instances WHERE id = 'pra-a'")
    .get() as { server_version: string | null; bound_signatures: number };

/** /proxy/* answers 500 here once authenticated: no Navidrome is running. */
describe.each([
  [FED, 200],
  [PROXY, 500],
])("%s", (path, accepted) => {
  it("accepts a request signed for this hub, once", async () => {
    const h = headers(path);
    expect((await get(b, path, h)).statusCode).toBe(accepted);
    const replay = await get(b, path, h);
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toEqual(REFUSED);
  });

  it("refuses a request signed for another hub", async () => {
    const h = headers(path, { audience: "pra-b" });
    expect((await get(c, path, h)).statusCode).toBe(401);
    // Also with the legacy signature alongside: no fallback.
    const both = headers(path, { audience: "pra-b", form: "both" });
    expect((await get(c, path, both)).statusCode).toBe(401);
  });

  it("accepts a pre-v9 peer until it has used v9", async () => {
    const legacy = () => headers(path, { form: "legacy", version: "8" });
    expect((await get(b, path, legacy())).statusCode).toBe(accepted);
    expect((await get(b, path, legacy())).statusCode).toBe(accepted);
    expect(row(b).bound_signatures).toBe(0);

    expect((await get(b, path, headers(path))).statusCode).toBe(accepted);
    expect(row(b).bound_signatures).toBe(1);
    expect((await get(b, path, legacy())).json()).toEqual(REFUSED);
    // Survives a registry reload.
    b.app.peerRegistry.reload();
    expect((await get(b, path, legacy())).statusCode).toBe(401);
  });

  it("stripping the v9 headers from a captured request does not help", async () => {
    await get(c, path, headers(path, { audience: "pra-c" }));
    const captured = headers(path, { audience: "pra-b", form: "both" });
    delete captured["x-poutine-signature-v9"];
    expect((await get(c, path, captured)).statusCode).toBe(401); // nonce still there
    delete captured["x-poutine-nonce"];
    expect((await get(c, path, captured)).statusCode).toBe(401);
  });

  it("answers unknown peer, bad signature and stale timestamp identically", async () => {
    const bad = headers(path);
    bad["x-poutine-signature-v9"] = Buffer.alloc(64).toString("base64");
    const answers = await Promise.all([
      get(b, path, headers(path, { as: "nobody" })),
      get(b, path, bad),
      get(b, path, headers(path, { timestamp: Date.now() - 6 * 60_000 })),
      get(b, path, { ...headers(path), "x-poutine-timestamp": "1e99" }),
    ]);
    for (const r of answers) {
      expect(r.statusCode).toBe(401);
      expect(r.json()).toEqual(REFUSED);
    }
  });

  it("writes nothing for a request that does not verify", async () => {
    const bad = headers(path, { version: "42" });
    bad["x-poutine-signature-v9"] = Buffer.alloc(64).toString("base64");
    await get(b, path, bad);
    expect(row(b)).toEqual({ server_version: null, bound_signatures: 0 });
    await get(b, path, headers(path, { version: "42" }));
    expect(row(b).server_version).toBe("42");
  });

  it("a forged request does not burn the nonce", async () => {
    const good = headers(path);
    await get(b, path, { ...good, "x-poutine-signature-v9": Buffer.alloc(64).toString("base64") });
    expect((await get(b, path, good)).statusCode).toBe(accepted);
  });

  it("keeps the lifecycle and version gates, for verified callers only", async () => {
    b.app.db.prepare("UPDATE instances SET lifecycle = 'disabled' WHERE id = 'pra-a'").run();
    b.app.peerRegistry.reload();
    const res = await get(b, path, headers(path, { version: "1" }));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "forbidden" });
    b.app.db.prepare("UPDATE instances SET lifecycle = 'active' WHERE id = 'pra-a'").run();
    b.app.peerRegistry.reload();
    expect((await get(b, path, headers(path, { version: "4" }))).statusCode).toBe(403);
    expect((await get(b, path, headers(path, { version: "5" }))).statusCode).toBe(accepted);
  });
});

describe("the two surfaces share one replay cache", () => {
  it("a nonce used on /federation cannot be used again anywhere", async () => {
    const nonce = randomUUID();
    expect((await get(b, FED, headers(FED, { nonce }))).statusCode).toBe(200);
    expect((await get(b, PROXY, headers(PROXY, { nonce }))).statusCode).toBe(401);
  });
});

describe("request bodies", () => {
  it("refuses a body the signature does not cover", async () => {
    const res = await b.app.inject({
      method: "POST",
      url: "/federation/peers/announce",
      headers: { ...headers("/federation/peers/announce", { method: "POST" }), "content-type": "application/json" },
      payload: { peer: {} },
    });
    expect(res.statusCode).toBe(401);
  });

  it("accepts a covered body and refuses a changed one", async () => {
    const url = "/federation/peers/announce";
    const body = Buffer.from("{}");
    const send = (payload: Buffer) =>
      b.app.inject({
        method: "POST",
        url,
        headers: { ...headers(url, { method: "POST", body }), "content-type": "application/octet-stream" },
        payload,
      });
    expect((await send(body)).statusCode).toBe(400); // authenticated, then "Missing peer entry"
    expect((await send(Buffer.from("[]"))).statusCode).toBe(401);
  });
});

describe("operator reset", () => {
  it("disable + enable lets a downgraded peer back in", async () => {
    await get(b, FED, headers(FED));
    const admin = { authorization: `Bearer ${b.token}` };
    for (const action of ["disable", "enable"]) {
      const res = await b.app.inject({ method: "POST", url: `/api/admin/hub/peers/pra-a/${action}`, headers: admin });
      expect(res.statusCode).toBe(200);
    }
    expect((await get(b, FED, headers(FED, { form: "legacy", version: "8" }))).statusCode).toBe(200);
  });
});

describe("federatedFetch", () => {
  it("sends both forms, with a fresh nonce each time", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const peer = { ...a.app.peerRegistry.peers.get("pra-b")! };
    const http = await import("node:http");
    const server = http.createServer((req, res) => {
      seen.push(req.headers);
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    peer.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const fetcher = createFederationFetcher({ privateKey: a.app.privateKey, instanceId: "pra-a" });
    await fetcher(peer, FED, { asUser: "u" });
    await fetcher(peer, FED, { asUser: "u" });
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    expect(seen).toHaveLength(2);
    for (const h of seen) {
      expect(h["x-poutine-signature"]).toBeTruthy();
      expect(h["x-poutine-signature-v9"]).toBeTruthy();
    }
    expect(seen[0]["x-poutine-nonce"]).not.toBe(seen[1]["x-poutine-nonce"]);
    // And a real hub accepts it.
    const res = await a.app.federatedFetch(a.app.peerRegistry.peers.get("pra-b")!, FED, { asUser: "u" });
    expect(res.status).toBe(200);
    expect(row(b).bound_signatures).toBe(1);
  });
});

describe("ReplayGuard", () => {
  it("forgets expired nonces, and only a peer's own overflow evicts its nonces", () => {
    const g = new ReplayGuard(2);
    expect(g.accept("p", "n1", 100, 0)).toBe(true);
    expect(g.accept("p", "n1", 100, 50)).toBe(false);
    expect(g.accept("q", "n1", 100, 50)).toBe(true);
    expect(g.accept("p", "n2", 200, 150)).toBe(true); // drops expired n1
    expect(g.accept("p", "n3", 300, 150)).toBe(true);
    expect(g.accept("p", "n4", 300, 150)).toBe(true); // over the cap: drops n2
    expect(g.accept("p", "n3", 300, 150)).toBe(false);
    expect(g.accept("q", "n1", 100, 60)).toBe(false);
  });
});

describe("invitation nonces", () => {
  it("accept refuses to sign a nonce that is not a UUID", async () => {
    const issue = await b.app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/invite",
      headers: { authorization: `Bearer ${b.token}` },
      payload: { ourUrl: b.url, expiresInSec: 600 },
    });
    const { payload } = decodeInvitation((issue.json() as { invitation: string }).invitation);
    payload.nonce = "TOMBSTONE\nvictim\npra-c\n2026-01-01T00:00:00.000Z";
    const invitation = encodeInvitation({
      payload,
      signature: signRequest(b.app.privateKey, canonicalInvitationPayload(payload)),
    });
    const res = await c.app.inject({
      method: "POST",
      url: "/api/admin/hub/peers/accept",
      headers: { authorization: `Bearer ${c.token}` },
      payload: { invitation, ourUrl: c.url },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "Invalid invitation" });
  });
});
