// SSRF guard for federation peer URLs (issue #156).
//
// /federation/handshake fetches the invitee's `/api/health` URL before
// admitting them. An attacker holding a (possibly open) invitation can
// otherwise make us GET arbitrary internal hosts. We restrict outbound
// peer URLs to public http(s) endpoints by default; tests / local dev
// override via POUTINE_ALLOW_PRIVATE_PEER_URLS=1.

import { BlockList, isIP } from "node:net";
import { promises as dns } from "node:dns";

export interface UrlSafetyOptions {
  allowPrivate?: boolean;
  requireHttps?: boolean;
}

export interface UrlSafetyResult {
  ok: boolean;
  reason?: string;
}

/** Names the setting: this is what an operator building a LAN mesh hits first. */
const NON_PUBLIC_REASON =
  "URL resolves to a non-public address (for a LAN or VPN cluster, set POUTINE_ALLOW_PRIVATE_PEER_URLS=1)";

/** Whether peers at private addresses are allowed (dev, tests, LAN meshes). */
export function allowPrivatePeers(): boolean {
  if (process.env.POUTINE_ALLOW_PRIVATE_PEER_URLS === "1") return true;
  return process.env.NODE_ENV !== "production";
}

export function parsePeerUrl(value: string): URL | null {
  try {
    const u = new URL(value);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u;
  } catch {
    return null;
  }
}

// Loopback, private, link-local, CGNAT, reserved and multicast ranges.
// `BlockList` also applies the IPv4 rules to IPv4-mapped IPv6 addresses, in
// either spelling (`::ffff:10.0.0.1`, `::ffff:a00:1`).
const nonPublic = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, incl. cloud metadata
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3], // multicast + reserved
] as const) {
  nonPublic.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7], // ULA
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
] as const) {
  nonPublic.addSubnet(net, prefix, "ipv6");
}

export function isPrivateAddress(addr: string): boolean {
  const fam = isIP(addr);
  if (fam === 0) return true; // unknown — refuse by default
  return nonPublic.check(addr, fam === 4 ? "ipv4" : "ipv6");
}

/** `URL.hostname` keeps the brackets on an IPv6 literal; `isIP` wants none. */
export function bareHost(u: URL): string {
  return u.hostname.replace(/^\[|\]$/g, "");
}

/**
 * Validate that `value` is a peer-safe base URL: http/https scheme, nothing
 * after the path, no userinfo, and (unless `allowPrivate`) does not resolve to
 * a private/loopback/reserved address. `requireHttps` additionally refuses
 * plain http; `allowPrivate` waives that too (dev / LAN meshes).
 */
export async function checkPeerUrlSafe(
  value: string,
  opts?: UrlSafetyOptions,
): Promise<UrlSafetyResult> {
  const u = parsePeerUrl(value);
  if (!u) return { ok: false, reason: "URL must be http(s)" };

  // Callers build requests as `peer.url + path`, so a query or fragment would
  // swallow the path and let the URL's owner choose the whole request target.
  // Test the raw string: `new URL("http://h/?").search` is empty.
  if (/[?#]/.test(value)) return { ok: false, reason: "URL must not have a query or fragment" };
  if (u.username || u.password) return { ok: false, reason: "URL must not carry credentials" };

  const allowPrivate = opts?.allowPrivate ?? allowPrivatePeers();
  if (allowPrivate) return { ok: true };
  if (opts?.requireHttps && u.protocol !== "https:") {
    return { ok: false, reason: "URL must be https" };
  }

  const host = bareHost(u);
  // Literal IPs: classify directly.
  if (isIP(host) !== 0) {
    return isPrivateAddress(host)
      ? { ok: false, reason: NON_PUBLIC_REASON }
      : { ok: true };
  }

  // Hostname: resolve and reject if any address is private. DNS can answer
  // differently later, so `peerFetch` applies the same rule to the address
  // each connection actually uses.
  let addrs: { address: string }[];
  try {
    addrs = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    return { ok: false, reason: "URL hostname did not resolve" };
  }
  if (addrs.length === 0) {
    return { ok: false, reason: "URL hostname did not resolve" };
  }
  for (const a of addrs) {
    if (isPrivateAddress(a.address)) {
      return { ok: false, reason: NON_PUBLIC_REASON };
    }
  }
  return { ok: true };
}
