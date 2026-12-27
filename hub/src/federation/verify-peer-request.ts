// The one verification path for signed peer requests, used by /federation/*
// (`peer-auth.ts`) and /proxy/* (`proxy/auth.ts`).
//
// Nothing about the request is trusted, answered specifically, or written to
// the database until its signature has verified: an unknown peer, a bad
// signature, a stale timestamp and a replay all get the same 401. The reason
// goes to the log.

import type { FastifyRequest } from "fastify";
import type Database from "better-sqlite3";
import {
  canonicalBoundPayload,
  canonicalSigningPayload,
  parsePeerPublicKey,
  sha256Hex,
  verifyRequest,
} from "./signing.js";
import type { PeerRegistry } from "./peers.js";

/**
 * Minimum accepted federation API version — the floor, never the current
 * version: comparing against FEDERATION_API_VERSION cuts older supported peers
 * off at every bump. May be disabled via POUTINE_DISABLE_VERSION_CHECK=true
 * for testing/migration.
 *
 * 5 since #147 (signed-invitation admission): older peers lack the invitation
 * provenance fields.
 */
export const MIN_FEDERATION_API_VERSION = 5;

export const MAX_REQUEST_SKEW_MS = 5 * 60 * 1000;

/** Nonces remembered per peer. Past this the peer's own oldest are dropped. */
export const MAX_NONCES_PER_PEER = 50_000;

const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/** Remembers the nonces of accepted requests until their timestamp expires. */
export class ReplayGuard {
  private readonly seen = new Map<string, Map<string, number>>();

  constructor(private readonly maxPerPeer = MAX_NONCES_PER_PEER) {}

  /**
   * Record `nonce`; false if this peer already used it. Call only after the
   * signature verified, so strangers cannot fill the cache or burn a nonce.
   */
  accept(peerId: string, nonce: string, expiresAt: number, now = Date.now()): boolean {
    let nonces = this.seen.get(peerId);
    if (!nonces) this.seen.set(peerId, (nonces = new Map()));
    if (nonces.has(nonce)) return false;
    // Insertion order is close to expiry order, so dropping from the front is
    // enough to keep the map near its live size.
    for (const [old, expiry] of nonces) {
      if (expiry >= now && nonces.size < this.maxPerPeer) break;
      nonces.delete(old);
    }
    nonces.set(nonce, expiresAt);
    return true;
  }
}

export type PeerVerdict =
  | { ok: true; peerId: string; userAssertion: string }
  | { ok: false; status: 401 | 403; error: string };

export type PeerVerifier = (request: FastifyRequest) => PeerVerdict;

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function createPeerVerifier(deps: {
  registry: PeerRegistry;
  db: Database.Database;
  now?: () => number;
}): PeerVerifier {
  const { registry, db } = deps;
  const now = deps.now ?? Date.now;
  const versionCheckEnabled = process.env.POUTINE_DISABLE_VERSION_CHECK !== "true";
  const replays = new ReplayGuard();
  const readVersion = db.prepare("SELECT server_version FROM instances WHERE id = ?");
  const writeVersion = db.prepare("UPDATE instances SET server_version = ? WHERE id = ?");
  const writeBound = db.prepare("UPDATE instances SET bound_signatures = 1 WHERE id = ?");
  // Unknown ids are checked against our own key, which fails, so that they
  // take as long as known ones.
  const decoyKey = parsePeerPublicKey(registry.publicKeySpec);

  return function verifyPeerRequest(request) {
    const instanceId = single(request.headers["x-poutine-instance"]);
    const userAssertion = single(request.headers["x-poutine-user"]);
    const timestamp = single(request.headers["x-poutine-timestamp"]);
    const legacySignature = single(request.headers["x-poutine-signature"]);
    const boundSignature = single(request.headers["x-poutine-signature-v9"]);
    const nonce = single(request.headers["x-poutine-nonce"]);

    if (!instanceId || !userAssertion || !timestamp || !(boundSignature || legacySignature)) {
      return { ok: false, status: 401, error: "Missing required federation headers" };
    }

    const refuse = (reason: string): PeerVerdict => {
      request.log.warn({ peerId: instanceId, reason }, "Peer request refused");
      return { ok: false, status: 401, error: "Peer authentication failed" };
    };

    const at = now();
    const ts = Number(timestamp);
    if (!/^\d+$/.test(timestamp) || Math.abs(at - ts) > MAX_REQUEST_SKEW_MS) {
      return refuse("timestamp outside the accepted window");
    }

    // "-" stands for "no body". A body the signature cannot cover — one some
    // content-type parser turned into an object — is refused, not ignored.
    let bodyHash = "-";
    if (Buffer.isBuffer(request.body)) bodyHash = sha256Hex(request.body);
    else if (request.body != null) return refuse("body is not covered by the signature");

    const peer = registry.peers.get(instanceId);
    const signedFields = {
      method: request.method,
      path: request.url,
      bodyHash,
      timestamp,
      instanceId,
      userAssertion,
    };

    // Any v9 header selects the v9 rules: no falling back to the legacy
    // signature when the bound one is missing or wrong.
    const bound = boundSignature !== undefined || nonce !== undefined;
    if (bound && (!boundSignature || !nonce || !NONCE_PATTERN.test(nonce))) {
      return refuse("incomplete v9 signature headers");
    }
    const payload = bound
      ? canonicalBoundPayload({ ...signedFields, audience: registry.instanceId, nonce: nonce! })
      : canonicalSigningPayload(signedFields);
    const verified = verifyRequest(
      peer?.publicKey ?? decoyKey,
      payload,
      bound ? boundSignature! : legacySignature!,
    );
    if (!peer) return refuse("unknown peer");
    if (!verified) return refuse("signature does not verify for this hub");

    if (bound) {
      if (!replays.accept(peer.id, nonce!, ts + MAX_REQUEST_SKEW_MS, at)) {
        return refuse("replayed request");
      }
    } else if (peer.boundSignatures) {
      // The legacy signature names no receiver, so another hub could be
      // replaying it. Once a peer has shown it signs for us, nothing less will do.
      return refuse(
        "legacy signature from a peer known to use v9; if it was downgraded, disable and re-enable it",
      );
    }

    // ── The caller is the key holder from here on ──────────────────────────

    // #244: uniform body — it must not tell "disabled" from "tombstoned".
    if (peer.lifecycle !== "active") return { ok: false, status: 403, error: "forbidden" };

    if (versionCheckEnabled) {
      const version = parseInt(single(request.headers["poutine-api-version"]) ?? "", 10);
      if (Number.isNaN(version) || version < MIN_FEDERATION_API_VERSION) {
        const got = Number.isNaN(version) ? "(none)" : String(version);
        return {
          ok: false,
          status: 403,
          error: `Peer ${instanceId} apiVersion ${got} is below minimum required ${MIN_FEDERATION_API_VERSION}`,
        };
      }
      // For display. Written only on change: this runs on every peer request.
      const row = readVersion.get(peer.id) as { server_version: string | null } | undefined;
      if (row && row.server_version !== String(version)) {
        writeVersion.run(String(version), peer.id);
      }
    }

    if (bound && !peer.boundSignatures) {
      writeBound.run(peer.id);
      peer.boundSignatures = true;
    }

    return { ok: true, peerId: peer.id, userAssertion };
  };
}
