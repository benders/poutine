/**
 * Gossip ingest limits, URL checks and provenance rules (#332).
 *
 * The receiver is a real hub. The other hubs are key pairs plus hand-built
 * responses, so each test controls exactly what a peer says.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { seedPeer } from "./helpers/seed-peer.js";
import { admit, startHub, type Hub } from "./helpers/hub-setup.js";
import {
  gossipFromPeer,
  MAX_GOSSIP_ENTRY_BYTES,
  MAX_GOSSIP_PEERS,
  MAX_GOSSIP_RESPONSE_BYTES,
  MAX_UNKNOWN_TOMBSTONES,
  type GossipPeerEntry,
  type GossipTombstoneEntry,
} from "../src/federation/gossip.js";
import {
  canonicalInvitationPayload,
  createInvitation,
  type InvitationPayload,
  type SignedInvitation,
} from "../src/federation/invitations.js";
import { signRequest } from "../src/federation/signing.js";
import { tombstonePayload } from "../src/federation/tombstones.js";
import { checkPeerUrlSafe } from "../src/federation/url-safety.js";

interface FakeHub {
  id: string;
  url: string;
  key: KeyObject;
  pub: string;
}

function fakeHub(id: string, url = `https://${id}.example`): FakeHub {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32);
  return { id, url, key: privateKey, pub: `ed25519:${raw.toString("base64")}` };
}

function invite(from: FakeHub, inviteeUrl: string | null = null): SignedInvitation {
  return createInvitation({
    privateKey: from.key,
    inviterId: from.id,
    inviterUrl: from.url,
    inviterPublicKey: from.pub,
    inviteeUrl,
  });
}

function entry(
  who: Pick<FakeHub, "id" | "url" | "pub">,
  inv: SignedInvitation,
): GossipPeerEntry {
  return {
    id: who.id,
    url: who.url,
    public_key: who.pub,
    invitation_payload: inv.payload,
    invitation_signature: inv.signature,
    inviter_id: inv.payload.inviter_id,
    inviter_url: inv.payload.inviter_url,
    inviter_public_key: inv.payload.inviter_public_key,
  };
}

function tombstone(by: FakeHub, instanceId: string): GossipTombstoneEntry {
  const createdAt = new Date().toISOString();
  return {
    instance_id: instanceId,
    removed_by: by.id,
    reason: null,
    created_at: createdAt,
    signature: signRequest(by.key, tombstonePayload({ instanceId, removedBy: by.id, createdAt })),
  };
}

describe("gossip ingest hardening (#332)", () => {
  let hub: Hub;
  let peer: FakeHub; // the known peer that answers our gossip pull
  let warnings: string[];

  beforeEach(async () => {
    hub = await startHub("gh-a");
    peer = fakeHub("gh-b");
    seedPeer(hub.app, { id: peer.id, url: peer.url, publicKeySpec: peer.pub });
    warnings = [];
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await hub.app.close();
    if (fs.existsSync(hub.keyPath)) fs.unlinkSync(hub.keyPath);
  });

  function pullRaw(body: string, from: FakeHub = peer) {
    return gossipFromPeer(
      hub.app.db,
      hub.app.peerRegistry,
      hub.app.peerRegistry.peers.get(from.id)!,
      (async () => new Response(body)) as typeof hub.app.federatedFetch,
      "admin",
      { warn: (m) => warnings.push(m), info: () => {} },
    );
  }
  const pull = (peers: unknown[], tombstones: unknown[] = [], from: FakeHub = peer) =>
    pullRaw(JSON.stringify({ peers, tombstones }), from);
  const has = (id: string) => hub.app.peerRegistry.peers.has(id);

  describe("provenance", () => {
    it("rejects an invented inviter that vouches for someone else", async () => {
      const ghost = fakeHub("ghost");
      const result = await pull([entry(fakeHub("sock"), invite(ghost))]);
      expect(result).toMatchObject({ added: [], rejected: 1 });
      expect(has("sock")).toBe(false);
      expect(warnings.join("\n")).toContain("inviter ghost is not a known peer");
    });

    it("admits an invitee listed before its inviter", async () => {
      const c = fakeHub("gh-c");
      const d = fakeHub("gh-d");
      const result = await pull([entry(d, invite(c)), entry(c, invite(peer))]);
      expect(result.added).toEqual(["gh-c", "gh-d"]);
      expect(has("gh-d")).toBe(true);
    });

    it("rejects a self-vouched entry whose key or URL is not the signer's", async () => {
      const root = fakeHub("root");
      const inv = invite(root);
      const other = fakeHub("root");
      const result = await pull([
        entry({ ...root, pub: other.pub }, inv),
        entry({ ...root, url: "https://elsewhere.example" }, inv),
      ]);
      expect(result).toMatchObject({ added: [], rejected: 2 });
      expect(has("root")).toBe(false);
    });

    it("rejects an invitation issued for a different URL", async () => {
      const inv = invite(peer, "https://gh-c.example");
      const result = await pull([entry(fakeHub("sock"), inv)]);
      expect(result).toMatchObject({ added: [], rejected: 1 });
      expect((await pull([entry(fakeHub("gh-c"), inv)])).added).toEqual(["gh-c"]);
    });

    it("rejects a relayed invitation that already admitted another instance", async () => {
      const relay = fakeHub("relay");
      seedPeer(hub.app, { id: relay.id, url: relay.url, publicKeySpec: relay.pub });
      const inv = invite(peer);
      await pull([entry(fakeHub("gh-c"), inv)]);
      const result = await pull([entry(fakeHub("sock"), inv)], [], relay);
      expect(result).toMatchObject({ added: [], rejected: 1 });
      expect(has("sock")).toBe(false);
    });

    it("replaying an invitation early does not lock out its real holder", async () => {
      const relay = fakeHub("relay");
      seedPeer(hub.app, { id: relay.id, url: relay.url, publicKeySpec: relay.pub });
      const inv = invite(peer);
      await pull([entry(fakeHub("sock"), inv)], [], relay);
      expect((await pull([entry(fakeHub("gh-c"), inv)])).added).toEqual(["gh-c"]);
    });

    it("rejects signed payloads with non-string fields instead of throwing", async () => {
      const bad = { ...invite(peer).payload, nonce: ["x"], invitee_url: ["y"] } as unknown as InvitationPayload;
      const inv = { payload: bad, signature: signRequest(peer.key, canonicalInvitationPayload(bad)) };
      const result = await pull([entry(fakeHub("sock"), inv), entry(fakeHub("gh-c"), invite(peer))]);
      expect(result.added).toEqual(["gh-c"]);
      expect(result.rejected).toBe(1);
    });
  });

  describe("limits", () => {
    it("stops adding peers at MAX_GOSSIP_PEERS, across responses", async () => {
      const batch = (p: string) =>
        Array.from({ length: 20 }, (_, i) => entry(fakeHub(`${p}${i}`), invite(peer)));
      await pull(batch("x"));
      await pull(batch("y"));
      const { n } = hub.app.db
        .prepare("SELECT COUNT(*) AS n FROM instances WHERE id != 'local'")
        .get() as { n: number };
      expect(n).toBe(MAX_GOSSIP_PEERS);
    });

    it("the cap also holds for tombstoned ids we never had a row for", async () => {
      await pull([], [tombstone(peer, "sock")]);
      await new Promise((r) => setTimeout(r, 10));
      await pull(Array.from({ length: 40 }, (_, i) => entry(fakeHub(`x${i}`), invite(peer))));
      expect((await pull([entry(fakeHub("sock"), invite(peer))])).added).toEqual([]);
    });

    it("rejects an oversized entry and reads no oversized response", async () => {
      const big = { ...entry(fakeHub("big"), invite(peer)), pad: "x".repeat(MAX_GOSSIP_ENTRY_BYTES) };
      expect(await pull([big])).toMatchObject({ added: [], rejected: 1 });
      await expect(
        pullRaw(JSON.stringify({ peers: [], pad: "x".repeat(MAX_GOSSIP_RESPONSE_BYTES) })),
      ).rejects.toThrow(/exceeds/);
    });

    it("caps tombstones for unknown instances without blocking a real eviction", async () => {
      await pull([entry(fakeHub("gh-c"), invite(peer))]);
      await new Promise((r) => setTimeout(r, 10));
      const filler = Array.from({ length: MAX_UNKNOWN_TOMBSTONES + 5 }, () =>
        tombstone(peer, randomUUID()),
      );
      const result = await pull([], [...filler, tombstone(peer, "gh-c")]);
      expect(result.tombstonesAdded).toBe(MAX_UNKNOWN_TOMBSTONES + 1);
      expect(hub.app.peerRegistry.peers.get("gh-c")?.lifecycle).toBe("tombstoned");
    });
  });

  describe("URLs", () => {
    it.each(["https://x.example/?u=", "https://x.example/?", "https://x.example/#", "https://u:p@x.example", "ftp://x.example"])(
      "rejects %s even where private addresses are allowed",
      async (url) => {
        const result = await pull([entry(fakeHub("bad", url), invite(peer))]);
        expect(result).toMatchObject({ added: [], rejected: 1 });
      },
    );

    it("rejects private and plain-http URLs in production", async () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("POUTINE_ALLOW_PRIVATE_PEER_URLS", "");
      const result = await pull([
        entry(fakeHub("p1", "https://127.0.0.1"), invite(peer)),
        entry(fakeHub("p2", "https://169.254.169.254"), invite(peer)),
        entry(fakeHub("p3", "http://93.184.216.34"), invite(peer)),
        entry(fakeHub("ok", "https://93.184.216.34"), invite(peer)),
      ]);
      expect(result).toMatchObject({ added: ["ok"], rejected: 3 });
    });

    it("handshake and accept still allow plain http to a public address", async () => {
      const opts = { allowPrivate: false };
      expect((await checkPeerUrlSafe("http://93.184.216.34", opts)).ok).toBe(true);
      expect((await checkPeerUrlSafe("http://93.184.216.34", { ...opts, requireHttps: true })).ok).toBe(false);
    });
  });
});

describe("gossip through a real invitee (#332)", () => {
  const hubs: Hub[] = [];
  const start = async (id: string) => {
    const h = await startHub(id);
    hubs.push(h);
    return h;
  };
  afterEach(async () => {
    for (const h of hubs.splice(0)) {
      await h.app.close();
      if (fs.existsSync(h.keyPath)) fs.unlinkSync(h.keyPath);
    }
  });

  // X invites B, X invites Y, B invites newcomer N. N knows only B, whose row
  // for X is self-vouched. Refusing unknown inviters outright would leave N
  // without X, and so without Y — while both of them know N.
  it("a newcomer discovers its inviter's inviter, and that hub's other invitees", async () => {
    const [x, y, b, n] = [await start("t-x"), await start("t-y"), await start("t-b"), await start("t-n")];
    await admit(x, b);
    await admit(x, y);
    await vi.waitFor(() => expect(b.app.peerRegistry.peers.has("t-y")).toBe(true));
    await admit(b, n);

    const result = await gossipFromPeer(
      n.app.db,
      n.app.peerRegistry,
      n.app.peerRegistry.peers.get("t-b")!,
      n.app.federatedFetch,
      "admin",
    );
    expect(result.added.sort()).toEqual(["t-x", "t-y"]);
  });

  it("announce accepts only the announcer's own invitees", async () => {
    const [a, b] = [await start("n-a"), await start("n-b")];
    await admit(a, b);
    const third = fakeHub("n-c");
    seedPeer(b.app, { id: third.id, url: third.url, publicKeySpec: third.pub });
    const root = fakeHub("n-root");
    for (const e of [entry(fakeHub("n-d"), invite(third)), entry(root, invite(root))]) {
      const res = await a.app.federatedFetch(
        a.app.peerRegistry.peers.get("n-b")!,
        "/federation/peers/announce",
        { method: "POST", body: Buffer.from(JSON.stringify({ peer: e })), asUser: "admin" },
      );
      expect(res.status).toBe(400);
      expect(b.app.peerRegistry.peers.has(e.id)).toBe(false);
    }
  });
});
