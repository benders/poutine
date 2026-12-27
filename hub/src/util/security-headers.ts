import type { FastifyInstance } from "fastify";

/**
 * Policy for the SPA. Everything it loads is same-origin: external artwork
 * comes through /rest/getCoverArt. Inline styles are allowed because UI
 * libraries inject them; inline script is not.
 */
export const SPA_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * Policy for responses whose body, or content type, comes from somewhere else:
 * a peer, Navidrome, an artwork service. Opened directly, an HTML or SVG
 * document among them would otherwise run script in the SPA's origin.
 */
export const RELAYED_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const RELAYED_PREFIXES = ["/rest", "/proxy", "/federation"];

/**
 * Set on `reply.raw`, so that handlers which stream with `raw.writeHead`
 * send them too.
 */
export function registerSecurityHeaders(app: FastifyInstance): void {
  app.addHook("onRequest", async (request, reply) => {
    // The matched route, not the raw URL: the router decodes `/%72est/ping`.
    const path = request.routeOptions.url ?? request.url;
    const relayed = RELAYED_PREFIXES.some((p) => path.startsWith(p));
    reply.raw.setHeader("content-security-policy", relayed ? RELAYED_CSP : SPA_CSP);
    reply.raw.setHeader("x-content-type-options", "nosniff");
    // Media URLs carry credentials in the query string.
    reply.raw.setHeader("referrer-policy", "no-referrer");
  });
}
