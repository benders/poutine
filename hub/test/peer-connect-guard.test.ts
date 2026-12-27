/**
 * Peer connections are refused at connect time when the host resolves to a
 * non-public address (#334), whatever it resolved to at admission.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { LookupAddress, lookup as dnsLookup } from "node:dns";
import {
  createGuardedLookup,
  createPeerFetch,
  PeerAddressError,
} from "../src/federation/peer-fetch.js";
import Database from "better-sqlite3";
import { AutoSyncService } from "../src/services/auto-sync.js";
import type { Config } from "../src/config.js";
import type { Peer } from "../src/federation/peers.js";
import { checkPeerUrlSafe, isPrivateAddress } from "../src/federation/url-safety.js";

let server: http.Server;
let port: number;
let hits: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push(`${req.headers.host} ${req.url}`);
    res.end("internal");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => {
  hits = [];
});
afterEach(() => vi.unstubAllEnvs());

function production(): void {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("POUTINE_ALLOW_PRIVATE_PEER_URLS", "");
}

/** A `dns.lookup` whose answer the test controls. */
function fakeDns(answer: () => string[]) {
  return ((_host: string, _opts: unknown, cb: (e: null, a: LookupAddress[]) => void) =>
    cb(null, answer().map((address) => ({ address, family: address.includes(":") ? 6 : 4 })))
  ) as unknown as typeof dnsLookup;
}

function runLookup(answers: string[], all: boolean) {
  return new Promise<{ err: Error | null; result: unknown }>((resolve) =>
    createGuardedLookup(fakeDns(() => answers))("peer.example", { all }, (err, result) =>
      resolve({ err, result }),
    ),
  );
}

describe("isPrivateAddress", () => {
  it.each([
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.31.0.1",
    "192.168.1.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12::1", "fe80::1", "febf::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "not-an-ip",
  ])("%s is not public", (a) => expect(isPrivateAddress(a)).toBe(true));

  it.each(["93.184.216.34", "100.128.0.1", "172.32.0.1", "223.255.255.255", "2606:4700::1111", "::ffff:8.8.8.8"])(
    "%s is public",
    (a) => expect(isPrivateAddress(a)).toBe(false),
  );
});

describe("createGuardedLookup", () => {
  it("passes public answers through in both callback shapes", async () => {
    expect(await runLookup(["93.184.216.34"], true)).toEqual({
      err: null,
      result: [{ address: "93.184.216.34", family: 4 }],
    });
    expect(await runLookup(["93.184.216.34"], false)).toEqual({ err: null, result: "93.184.216.34" });
  });

  it("refuses the whole answer when any address is non-public, or there is none", async () => {
    expect((await runLookup(["93.184.216.34", "10.0.0.1"], true)).err).toBeInstanceOf(PeerAddressError);
    expect((await runLookup([], true)).err).toBeInstanceOf(PeerAddressError);
  });
});

describe("peerFetch in production", () => {
  it("refuses a hostname that now resolves to an internal address", async () => {
    production();
    const fetchPeer = createPeerFetch(fakeDns(() => ["127.0.0.1"]));
    await expect(fetchPeer(`http://peer.example:${port}/x`)).rejects.toThrow(PeerAddressError);
    expect(hits).toEqual([]);
  });

  it.each(["127.0.0.1", "[::ffff:127.0.0.1]", "2130706433"])("refuses the IP literal %s", async (host) => {
    production();
    await expect(createPeerFetch()(`http://${host}:${port}/x`)).rejects.toThrow(PeerAddressError);
    expect(hits).toEqual([]);
  });

  it("does not reuse a connection opened while private peers were allowed", async () => {
    const fetchPeer = createPeerFetch(fakeDns(() => ["127.0.0.1"]));
    const res = await fetchPeer(`http://peer.example:${port}/dev`);
    expect(await res.text()).toBe("internal");
    production();
    await expect(fetchPeer(`http://peer.example:${port}/prod`)).rejects.toThrow(PeerAddressError);
    expect(hits).toEqual([`peer.example:${port} /dev`]);
  });

  it("POUTINE_ALLOW_PRIVATE_PEER_URLS=1 allows it", async () => {
    production();
    vi.stubEnv("POUTINE_ALLOW_PRIVATE_PEER_URLS", "1");
    const res = await createPeerFetch(fakeDns(() => ["127.0.0.1"]))(`http://peer.example:${port}/lan`);
    expect(res.status).toBe(200);
  });
});

describe("auto-sync health check", () => {
  it("marks the peer offline and logs which setting allows it", async () => {
    production();
    const db = new Database(":memory:");
    db.exec("CREATE TABLE instances (id TEXT, status TEXT, last_seen TEXT, updated_at TEXT)");
    db.exec("INSERT INTO instances (id, status) VALUES ('lan', 'online')");
    const error = vi.fn();
    const svc = new AutoSyncService(db, {} as Config, { info: () => {}, error });
    const alive = await (
      svc as unknown as { peerHealthCheck(p: Peer): Promise<boolean> }
    ).peerHealthCheck({ id: "lan", url: `http://127.0.0.1:${port}` } as Peer);
    expect(alive).toBe(false);
    expect(hits).toEqual([]);
    expect(JSON.stringify(error.mock.calls)).toContain("POUTINE_ALLOW_PRIVATE_PEER_URLS=1");
    expect(db.prepare("SELECT status FROM instances").get()).toEqual({ status: "offline" });
  });
});

describe("checkPeerUrlSafe with IPv6 literals", () => {
  it("classifies them by address", async () => {
    const opts = { allowPrivate: false };
    expect((await checkPeerUrlSafe("https://[::ffff:7f00:1]", opts)).ok).toBe(false);
    expect((await checkPeerUrlSafe("https://[fd00::1]", opts)).ok).toBe(false);
    expect((await checkPeerUrlSafe("https://[2606:4700::1111]", opts)).ok).toBe(true);
  });
});
