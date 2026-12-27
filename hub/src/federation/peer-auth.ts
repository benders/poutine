import type { FastifyRequest, FastifyReply } from "fastify";
import type { PeerVerifier } from "./verify-peer-request.js";

declare module "fastify" {
  interface FastifyRequest {
    peer: { id: string; userAssertion: string };
  }
}

/**
 * Peer auth for /federation/*. All policy lives in `verify-peer-request.ts`,
 * shared with /proxy/* (`proxy/auth.ts`).
 *
 * POST routes that need their body covered by the signature must register a
 * content-type parser that leaves the raw bytes on `request.body` as a Buffer
 * (see federationRoutes).
 */
export function createRequirePeerAuth(
  verify: PeerVerifier,
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async function requirePeerAuth(request, reply) {
    const verdict = verify(request);
    if (!verdict.ok) {
      reply.code(verdict.status).send({ error: verdict.error });
      return;
    }
    request.peer = { id: verdict.peerId, userAssertion: verdict.userAssertion };
  };
}
