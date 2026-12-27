/**
 * Auth middleware for /proxy/* endpoints — peers only.
 *
 * Accepts exactly one kind of caller: a signed request from a registered,
 * active peer at or above the federation API floor. There is no local-user
 * path (no JWT, no Subsonic credentials): /proxy/* forwards with the Navidrome
 * admin credentials, and local users reach the library through /rest/* instead.
 *
 * All policy lives in `federation/verify-peer-request.ts`, shared with
 * /federation/*.
 */

import type { FastifyRequest, FastifyReply } from "fastify";
import type { PeerVerifier } from "../federation/verify-peer-request.js";

export interface ProxyAuthInfo {
  kind: "peer";
  /** The calling peer's instance ID */
  peerId: string;
}

declare module "fastify" {
  interface FastifyRequest {
    proxyAuth: ProxyAuthInfo;
  }
}

export function createRequireProxyAuth(
  verify: PeerVerifier,
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async function requireProxyAuth(request, reply) {
    const verdict = verify(request);
    if (!verdict.ok) {
      reply.code(verdict.status).send({ error: verdict.error });
      return;
    }
    request.proxyAuth = { kind: "peer", peerId: verdict.peerId };
  };
}
