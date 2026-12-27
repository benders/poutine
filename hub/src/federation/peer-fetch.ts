// Outbound HTTP to a federation peer (#317).
//
// Every request whose URL comes from a peer (its registry `url`, an
// invitation's `inviter_url`, a handshake invitee's `url`) goes through
// `peerFetch`, which enforces two rules `checkPeerUrlSafe` cannot:
//
//   - `redirect: "error"`: a 3xx answer rejects the promise instead of being
//     followed. Following it would let the peer pick a different destination
//     after the check — and the signed `x-poutine-*` headers would go with it.
//   - The address connected to is public (unless private peers are allowed).
//     `checkPeerUrlSafe` runs once, at admission; the peer controls its DNS
//     and can point the name at an internal host any time after that.
//
// Peer-facing files are barred from the global `fetch` by lint
// (`hub/eslint.config.js`), so a new call site cannot skip this.

import { lookup as dnsLookup } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { allowPrivatePeers, bareHost, isPrivateAddress } from "./url-safety.js";

export type PeerFetchInit = Omit<RequestInit, "redirect">;

export class PeerAddressError extends Error {
  constructor(host: string) {
    super(
      `Peer host ${host} resolves to a non-public address ` +
        "(for a LAN or VPN cluster, set POUTINE_ALLOW_PRIVATE_PEER_URLS=1)",
    );
    this.name = "PeerAddressError";
  }
}

type Resolve = typeof dnsLookup;

/**
 * `dns.lookup` that fails if any answer is non-public. The socket connects to
 * the addresses returned here, so there is no second resolution to subvert.
 */
export function createGuardedLookup(resolve: Resolve = dnsLookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
        return callback(new PeerAddressError(hostname), []);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

export function createPeerFetch(
  resolve?: Resolve,
): (url: string, init?: PeerFetchInit) => Promise<Response> {
  // Separate pools: a socket opened while private peers were allowed must
  // never serve a guarded request. undici is imported rather than using the
  // global fetch because a dispatcher only works with the undici it came from.
  const guarded = new Agent({ connect: { lookup: createGuardedLookup(resolve) } });
  const open = new Agent(resolve ? { connect: { lookup: resolve as LookupFunction } } : {});

  return async (url, init = {}) => {
    const allowPrivate = allowPrivatePeers();
    if (!allowPrivate) {
      // Connecting to an IP literal does no lookup.
      const host = bareHost(new URL(url));
      if (isIP(host) !== 0 && isPrivateAddress(host)) throw new PeerAddressError(host);
    }
    try {
      const res = await undiciFetch(url, {
        ...(init as Parameters<typeof undiciFetch>[1]),
        redirect: "error",
        dispatcher: allowPrivate ? open : guarded,
      });
      return res as unknown as Response;
    } catch (err) {
      // undici reports every network failure as `TypeError: fetch failed`.
      // Callers log `String(err)`, so surface the one cause worth acting on.
      const cause = (err as { cause?: unknown }).cause;
      if (cause instanceof PeerAddressError) throw cause;
      throw err;
    }
  };
}

export const peerFetch = createPeerFetch();

/** Read a peer's response body, giving up as soon as it exceeds `maxBytes`. */
export async function readBodyCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
