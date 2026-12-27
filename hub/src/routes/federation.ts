/**
 * Federation routes for peer-to-peer communication.
 * 
 * These routes are called by peer hubs to fetch resources on their behalf.
 */

import crypto from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import http from "node:http";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import { createRequirePeerAuth } from "../federation/peer-auth.js";
import { MIN_FEDERATION_API_VERSION } from "../federation/verify-peer-request.js";
import {
  decodeInvitation,
  verifyInvitationSignature,
  verifyInviteeProof,
} from "../federation/invitations.js";
import { parsePeerPublicKey } from "../federation/signing.js";
import { checkPeerUrlSafe } from "../federation/url-safety.js";
import { peerFetch, readBodyCapped } from "../federation/peer-fetch.js";
import { tombstoneVerdict } from "../federation/tombstones.js";
import { WindowCounter, clientAddress } from "../auth/rate-limit.js";
import {
  ingestGossipEntry,
  type GossipPeerEntry,
} from "../federation/gossip.js";
import { USER_AGENT } from "../version.js";
import { buildStreamParams } from "./stream-params.js";
import { readIncomingEnvelopeError } from "../adapters/upstream-envelope.js";

// ── HTTP agents for upstream requests ────────────────────────────────────────

const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: Infinity,
  maxFreeSockets: 32,
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: Infinity,
  maxFreeSockets: 32,
});

// ── Handshake limits ──────────────────────────────────────────────────────────

export const HANDSHAKE_WINDOW_MS = 10 * 60 * 1000;
/** Handshakes per client address per window, whatever their outcome. */
export const HANDSHAKES_PER_ADDRESS = 20;
/**
 * Handshakes per invitation per window that get as far as an outbound request.
 * A failed health check leaves the invitation usable, so without this its
 * holder could make us send requests for as long as it is valid.
 */
export const HANDSHAKES_PER_INVITATION = 10;
const MAX_HEALTH_BYTES = 64 * 1024;

/** Thrown inside the admission transaction to roll it back with an answer. */
class HandshakeRefused extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

// ── Plugin ────────────────────────────────────────────────────────────────────

export const federationRoutes: FastifyPluginAsync = async (app) => {
  const requirePeerAuth = createRequirePeerAuth(app.verifyPeerRequest);

  // createFederationFetcher sends signed bodies as application/octet-stream.
  // Capture them as raw Buffers so requirePeerAuth can sha256(body) and the
  // handler can JSON.parse the bytes. Scoped to this plugin only.
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );

  const handshakesByAddress = new WindowCounter(HANDSHAKE_WINDOW_MS);
  const handshakesByInvitation = new WindowCounter(HANDSHAKE_WINDOW_MS);

  // POST /federation/handshake — invitee→inviter peer admission (federation v5).
  // Unauthenticated by federation request signing because the invitee is not
  // yet a known peer. Trust is established by:
  //   (1) the inviter's signature on the invitation (verifies against our pub key),
  //   (2) the invitee's signature over the nonce using its claimed public key,
  //   (3) a successful GET on invitee.url + /api/health (reachability + version).
  app.post<{
    Body: {
      invitation?: string;
      invitee?: {
        id?: string;
        url?: string;
        public_key?: string;
        proof_signature?: string;
      };
    };
  }>("/handshake", async (request, reply) => {
    const address = clientAddress(request);
    if (handshakesByAddress.increment(address) > HANDSHAKES_PER_ADDRESS) {
      reply.header("retry-after", handshakesByAddress.retryAfterSeconds(address));
      return reply.code(429).send({ error: "Too many requests" });
    }

    const { invitation, invitee } = request.body ?? {};
    if (typeof invitation !== "string" || !invitee) {
      return reply.code(400).send({ error: "invitation and invitee are required" });
    }
    if (
      typeof invitee.id !== "string" ||
      typeof invitee.url !== "string" ||
      typeof invitee.public_key !== "string" ||
      typeof invitee.proof_signature !== "string"
    ) {
      return reply.code(400).send({
        error: "invitee.{id,url,public_key,proof_signature} are required",
      });
    }

    let signed;
    try {
      signed = decodeInvitation(invitation);
    } catch (err) {
      request.log.warn({ err }, "Handshake: undecodable invitation");
      return reply.code(400).send({ error: "Invalid invitation" });
    }

    // Inviter must be us — invitations are issued and consumed locally.
    if (signed.payload.inviter_id !== app.peerRegistry.instanceId) {
      return reply.code(400).send({
        error: `Invitation inviter_id ${signed.payload.inviter_id} does not match this hub (${app.peerRegistry.instanceId})`,
      });
    }
    if (signed.payload.inviter_public_key !== app.publicKeySpec) {
      return reply.code(400).send({
        error: "Invitation inviter_public_key does not match this hub",
      });
    }

    const verified = verifyInvitationSignature(signed);
    if (!verified.ok) {
      return reply.code(400).send({ error: verified.error });
    }

    // Lookup the nonce — must exist, be unconsumed.
    const inv = app.db
      .prepare(
        "SELECT id, invitee_url, expires_at, consumed_at FROM invitations WHERE nonce = ?",
      )
      .get(signed.payload.nonce) as
      | {
          id: string;
          invitee_url: string | null;
          expires_at: string;
          consumed_at: string | null;
        }
      | undefined;
    if (!inv) {
      return reply.code(404).send({ error: "Unknown invitation nonce" });
    }
    if (inv.consumed_at) {
      return reply.code(409).send({ error: "Invitation already consumed" });
    }
    if (new Date(inv.expires_at).getTime() <= Date.now()) {
      return reply.code(410).send({ error: "Invitation expired" });
    }

    // If targeted, the invitee URL must match.
    const inviteeUrl = invitee.url.replace(/\/+$/, "");
    if (inv.invitee_url && inv.invitee_url !== inviteeUrl) {
      return reply.code(403).send({
        error: `Invitation was bound to ${inv.invitee_url}, not ${inviteeUrl}`,
      });
    }

    // Verify invitee owns the claimed public key.
    try {
      parsePeerPublicKey(invitee.public_key);
    } catch (err) {
      request.log.warn({ err }, "Handshake: invalid invitee.public_key");
      return reply.code(400).send({ error: "Invalid invitee.public_key" });
    }
    if (!verifyInviteeProof(invitee.public_key, signed.payload.nonce, invitee.proof_signature)) {
      return reply.code(401).send({ error: "Invitee proof_signature does not verify" });
    }

    // Defend against id collision.
    if (invitee.id === app.peerRegistry.instanceId) {
      return reply.code(400).send({ error: "Invitee id collides with this hub" });
    }

    // #244 Phase 3 re-admission: a tombstoned instance may only return on an
    // invitation issued after the tombstone. Only a check here: the tombstone
    // is cleared in the admission transaction below.
    if (tombstoneVerdict(app.db, invitee.id, signed.payload.issued_at) === "blocks") {
      return reply.code(403).send({ error: "Instance is tombstoned by this hub" });
    }

    // An id we already hold, under another key, is a different hub. (Same key:
    // a known peer repeating its handshake, which is harmless.)
    const heldUnderAnotherKey = (): boolean => {
      const known = app.db
        .prepare("SELECT public_key, lifecycle FROM instances WHERE id = ?")
        .get(invitee.id) as { public_key: string | null; lifecycle: string } | undefined;
      return (
        known !== undefined &&
        known.lifecycle !== "tombstoned" &&
        known.public_key !== invitee.public_key
      );
    };
    if (heldUnderAnotherKey()) {
      return reply.code(409).send({ error: "Instance id is already in use" });
    }

    if (handshakesByInvitation.increment(inv.id) > HANDSHAKES_PER_INVITATION) {
      reply.header("retry-after", handshakesByInvitation.retryAfterSeconds(inv.id));
      return reply.code(429).send({ error: "Too many attempts for this invitation" });
    }

    // SSRF guard: refuse to fetch /api/health unless the URL is a public
    // http(s) endpoint. Open invites otherwise let any caller probe internal
    // hosts via the inviter (issue #156).
    const safe = await checkPeerUrlSafe(inviteeUrl);
    if (!safe.ok) {
      app.log.warn(
        { inviteeUrl, reason: safe.reason },
        "Rejecting handshake: invitee URL failed SSRF check",
      );
      return reply.code(400).send({ error: "Invitee URL not permitted" });
    }

    // Reachability + version check. Errors are logged but not echoed in the
    // response — the body otherwise leaks probe information to the caller.
    let healthApiVersion: number | null = null;
    let healthAppVersion: string | null = null;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await peerFetch(`${inviteeUrl}/api/health`, {
          signal: controller.signal,
          headers: { "user-agent": USER_AGENT },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = JSON.parse(await readBodyCapped(res, MAX_HEALTH_BYTES)) as {
          apiVersion?: number;
          appVersion?: string;
        };
        healthApiVersion = typeof body.apiVersion === "number" ? body.apiVersion : null;
        healthAppVersion = typeof body.appVersion === "string" ? body.appVersion : null;
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      app.log.warn({ inviteeUrl, err: String(err) }, "Invitee /api/health unreachable");
      return reply.code(502).send({ error: "Invitee /api/health unreachable" });
    }
    if (healthApiVersion === null || healthApiVersion < MIN_FEDERATION_API_VERSION) {
      return reply.code(409).send({
        error: `Invitee apiVersion ${healthApiVersion ?? "unknown"} < required ${MIN_FEDERATION_API_VERSION}`,
      });
    }

    // Insert the peer + provenance, mark invitation consumed.
    const owner = app.db.prepare("SELECT id FROM users LIMIT 1").get() as
      | { id: string }
      | undefined;
    if (!owner) {
      return reply.code(500).send({ error: "No user row for instance ownership" });
    }
    const next = (
      app.db
        .prepare("SELECT COALESCE(MAX(musicfolder_id), 0) + 1 AS next FROM instances")
        .get() as { next: number }
    ).next;

    const tx = app.db.transaction(() => {
      // Decided again: the health check yielded. A tombstone may have been
      // created or gossiped meanwhile, or the id admitted under another key.
      if (heldUnderAnotherKey()) {
        throw new HandshakeRefused(409, "Instance id is already in use");
      }
      const verdict = tombstoneVerdict(app.db, invitee.id!, signed.payload.issued_at);
      if (verdict === "blocks") {
        throw new HandshakeRefused(403, "Instance is tombstoned by this hub");
      }
      if (verdict === "clears") {
        app.db.prepare("DELETE FROM peer_tombstones WHERE instance_id = ?").run(invitee.id);
      }
      // ON CONFLICT only fires for the re-admission path above (a
      // previously tombstoned instance id whose row we kept) — any other
      // conflict (still-active/disabled id) is a genuine collision the
      // caller should see as a 409, so lifecycle is only forced to 'active'
      // here, never touched for a row that wasn't tombstoned.
      app.db
        .prepare(
          `INSERT INTO instances
             (id, name, url, adapter_type, encrypted_credentials, owner_id, status, musicfolder_id, server_version,
              public_key, invitation_payload, invitation_signature, inviter_id, inviter_url, inviter_public_key)
           VALUES (?, ?, ?, 'subsonic', '', ?, 'online', ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             url = excluded.url,
             status = 'online',
             server_version = excluded.server_version,
             public_key = excluded.public_key,
             invitation_payload = excluded.invitation_payload,
             invitation_signature = excluded.invitation_signature,
             inviter_id = excluded.inviter_id,
             inviter_url = excluded.inviter_url,
             inviter_public_key = excluded.inviter_public_key,
             lifecycle = 'active',
             bound_signatures = 0,
             lifecycle_changed_at = datetime('now'),
             updated_at = datetime('now')
           WHERE instances.lifecycle = 'tombstoned'`,
        )
        .run(
          invitee.id,
          invitee.id,
          inviteeUrl,
          owner.id,
          next,
          healthAppVersion,
          invitee.public_key,
          JSON.stringify(signed.payload),
          signed.signature,
          signed.payload.inviter_id,
          signed.payload.inviter_url,
          signed.payload.inviter_public_key,
        );
      // Atomic single-use enforcement: only consume rows that are still
      // unconsumed. Concurrent handshakes on the same nonce will see
      // changes===0 here, abort the txn, and fail with 409.
      const upd = app.db
        .prepare(
          "UPDATE invitations SET consumed_at = datetime('now'), consumed_by_id = ? WHERE id = ? AND consumed_at IS NULL",
        )
        .run(invitee.id, inv.id);
      if (upd.changes === 0) {
        throw new HandshakeRefused(409, "Invitation already consumed");
      }
    });
    try {
      tx();
    } catch (err) {
      if (err instanceof HandshakeRefused) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      request.log.error({ err, inviteeId: invitee.id }, "Handshake: could not store peer");
      return reply.code(409).send({ error: "Could not store peer" });
    }
    app.peerRegistry.reload();

    // Fan-out: tell every existing peer about the new admission so they don't
    // have to wait for the next gossip cycle to learn about it (#163). The
    // announce is best-effort: failures fall back to gossip; old (<v6) peers
    // return 404 and we swallow it. Run detached so the handshake response
    // returns immediately — a slow or dead peer must not delay the invitee.
    const newPeerEntry: GossipPeerEntry = {
      id: invitee.id,
      url: inviteeUrl,
      public_key: invitee.public_key,
      invitation_payload: signed.payload,
      invitation_signature: signed.signature,
      inviter_id: signed.payload.inviter_id,
      inviter_url: signed.payload.inviter_url,
      inviter_public_key: signed.payload.inviter_public_key,
    };
    const announceBody = Buffer.from(
      JSON.stringify({ peer: newPeerEntry }),
      "utf-8",
    );
    const asUser = app.config.poutineOwnerUsername || "auto-sync";
    const targets = Array.from(app.peerRegistry.peers.values()).filter(
      (p) => p.id !== invitee.id,
    );
    void Promise.allSettled(
      targets.map(async (p) => {
        try {
          const res = await app.federatedFetch(p, "/federation/peers/announce", {
            method: "POST",
            body: announceBody,
            asUser,
          });
          if (res.ok) {
            app.log.info(
              { peer: p.id, newPeer: invitee.id },
              "announce: delivered",
            );
          } else {
            app.log.warn(
              { peer: p.id, newPeer: invitee.id, status: res.status },
              "announce: peer rejected (likely older version)",
            );
          }
        } catch (err) {
          app.log.warn(
            { peer: p.id, newPeer: invitee.id, err: String(err) },
            "announce: peer unreachable",
          );
        }
      }),
    ).catch(() => {});

    return reply.send({ ok: true, peerId: invitee.id });
  });

  // GET /federation/peers — gossip endpoint (federation v5, #147).
  // Authenticated via existing peer-auth (Ed25519 request signing). Returns
  // every peer we know about — minus 'local', the calling peer, and any peer
  // without invitation provenance — so receivers can verify each entry.
  app.get("/peers", { preHandler: requirePeerAuth }, async (request) => {
    const callerId = request.peer.id;
    const rows = app.db
      .prepare(
        `SELECT id, url, public_key, invitation_payload, invitation_signature,
                inviter_id, inviter_url, inviter_public_key
         FROM instances
         WHERE id != 'local'
           AND id != ?
           AND public_key IS NOT NULL
           AND invitation_payload IS NOT NULL
           AND invitation_signature IS NOT NULL`,
      )
      .all(callerId) as Array<{
      id: string;
      url: string;
      public_key: string;
      invitation_payload: string;
      invitation_signature: string;
      inviter_id: string;
      inviter_url: string;
      inviter_public_key: string;
    }>;

    const peers = rows.map((r) => ({
      id: r.id,
      url: r.url,
      public_key: r.public_key,
      invitation_payload: JSON.parse(r.invitation_payload),
      invitation_signature: r.invitation_signature,
      inviter_id: r.inviter_id,
      inviter_url: r.inviter_url,
      inviter_public_key: r.inviter_public_key,
    }));

    // #244 Phase 3: sibling field, additive to the v5/v6 contract — an older
    // peer reads only `body.peers` and never notices this. Straight from
    // peer_tombstones; each row already carries its original signature.
    const tombstoneRows = app.db
      .prepare(
        "SELECT instance_id, removed_by, reason, created_at, signature FROM peer_tombstones",
      )
      .all() as Array<{
      instance_id: string;
      removed_by: string;
      reason: string | null;
      created_at: string;
      signature: string;
    }>;
    const tombstones = tombstoneRows.map((r) => ({
      instance_id: r.instance_id,
      removed_by: r.removed_by,
      reason: r.reason,
      created_at: r.created_at,
      signature: r.signature,
    }));

    return { peers, tombstones };
  });

  // POST /federation/peers/announce — immediate-discovery push (issue #163).
  // When a hub admits a new peer C via handshake, it fans this out to every
  // existing peer B so B doesn't have to wait for the next gossip cycle to
  // learn about C. Body is one GossipPeerEntry, sent as application/octet-stream
  // (raw JSON bytes) so the federation request signature covers the payload.
  //
  // Trust model: C is accepted iff its embedded invitation verifies AND the
  // announcer (request.peer) is the hub that issued it — an announce never
  // relays. v5 peers will return 404; callers swallow that.
  app.post("/peers/announce", { preHandler: requirePeerAuth }, async (request, reply) => {
    if (!Buffer.isBuffer(request.body)) {
      return reply.code(400).send({ error: "Expected application/octet-stream body" });
    }
    let parsed: { peer?: GossipPeerEntry };
    try {
      parsed = JSON.parse(request.body.toString("utf-8"));
    } catch {
      return reply.code(400).send({ error: "Invalid JSON body" });
    }
    const entry = parsed?.peer;
    if (!entry || typeof entry !== "object") {
      return reply.code(400).send({ error: "Missing peer entry" });
    }

    const owner = app.db.prepare("SELECT id FROM users LIMIT 1").get() as
      | { id: string }
      | undefined;
    if (!owner) {
      return reply.code(500).send({ error: "No user row for instance ownership" });
    }
    // #244 Phase 3: exclude tombstoned peers from "known" so a postdated
    // re-invitation can clear the tombstone (see gossip.ts knownIds).
    const knownIds = new Set<string>([
      "local",
      app.peerRegistry.instanceId,
      ...Array.from(app.peerRegistry.peers.values())
        .filter((p) => p.lifecycle !== "tombstoned")
        .map((p) => p.id),
    ]);
    const sourceLabel = `announce from ${request.peer.id}`;
    const outcome = await ingestGossipEntry(
      app.db,
      app.peerRegistry,
      entry,
      { sourceLabel, sourcePeerId: request.peer.id, via: "announce", ownerId: owner.id, knownIds },
      {
        info: (m) => app.log.info(m),
        warn: (m) => app.log.warn(m),
      },
    );
    if (outcome === "added") {
      app.peerRegistry.reload();
      return reply.send({ ok: true, added: true });
    }
    if (outcome === "alreadyKnown") {
      return reply.send({ ok: true, added: false });
    }
    return reply.code(400).send({ error: "Entry rejected" });
  });

  // Stream audio from local Navidrome to peer
  app.get("/stream/:id", { preHandler: requirePeerAuth }, async (request, reply) => {
    const config = app.config;
    const { id: trackId } = request.params as { id: string };

    // Build the stream URL for local Navidrome
    const targetBase = config.navidromeUrl.replace(/\/+$/, "");
    const targetUrl = new URL(`${targetBase}/rest/stream`);
    
    // Add Subsonic auth params
    const salt = crypto.randomBytes(8).toString("hex");
    const token = crypto
      .createHash("md5")
      .update(config.navidromePassword + salt)
      .digest("hex");
    
    targetUrl.searchParams.set("u", config.navidromeUsername);
    targetUrl.searchParams.set("t", token);
    targetUrl.searchParams.set("s", salt);
    targetUrl.searchParams.set("v", "1.16.1");
    targetUrl.searchParams.set("c", "poutine-federation");
    targetUrl.searchParams.set("id", trackId);
    
    // Forward Subsonic passthrough params (format, maxBitRate, timeOffset, …)
    // via a single shared helper so the local and peer paths agree.
    const q = request.query as Record<string, string>;
    for (const [key, val] of buildStreamParams(q)) {
      targetUrl.searchParams.set(key, val);
    }

    // Make the upstream request
    const isHttps = targetUrl.protocol === "https:";
    const agent = isHttps ? httpsAgent : httpAgent;

    // Forward Range from peer caller so the upstream can return 206 + bytes
    // (#97). Other headers stay out of the federation passthrough.
    const upstreamHeaders: Record<string, string> = {};
    const incomingRange = request.headers.range;
    if (typeof incomingRange === "string") {
      upstreamHeaders.range = incomingRange;
    }

    const upstreamResponse = await new Promise<http.IncomingMessage>(
      (resolve, reject) => {
        const options: http.RequestOptions = {
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isHttps ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: "GET",
          headers: upstreamHeaders,
          agent,
        };

        const req = (isHttps ? https : http).request(options, resolve);
        req.on("error", reject);
        req.end();
      },
    );

    // Navidrome reports a failed stream (stale track ID, file gone) as HTTP
    // 200 + a Subsonic error envelope. Answer with a real HTTP error instead
    // of relaying it as audio and logging a successful proxy stream (#285).
    const envelopeError = await readIncomingEnvelopeError(upstreamResponse);
    if (envelopeError) {
      request.log.warn(
        { trackId, peerId: request.peer.id, code: envelopeError.code },
        "federation stream: Navidrome returned a Subsonic error envelope",
      );
      return reply
        .code(envelopeError.httpStatus)
        .send({ error: envelopeError.httpStatus === 404 ? "Track not found" : "Stream error" });
    }

    // Forward response
    const responseHeaders: Record<string, string> = {};
    for (const [key, val] of Object.entries(upstreamResponse.headers)) {
      if (key.toLowerCase() !== "set-cookie" && val !== undefined) {
        responseHeaders[key.toLowerCase()] = Array.isArray(val)
          ? val.join(", ")
          : val;
      }
    }

    // ── Stream tracking (issue #121) ──────────────────────────────────────────
    // Record this peer-served stream as kind='proxy'. The track is identified
    // by the Navidrome remote_id we just looked up; resolve to unified track
    // metadata for display.
    let streamOpId: string | undefined;
    let bytesTransferred = 0;
    if (
      (upstreamResponse.statusCode ?? 0) >= 200 &&
      (upstreamResponse.statusCode ?? 0) < 300
    ) {
      const trackRow = app.db
        .prepare(
          `SELECT ut.id AS track_id, ut.title, ua.name AS artist_name,
                  ur.release_group_id AS rg_id,
                  ts.format, ts.bitrate
           FROM instance_tracks it
           JOIN track_sources ts ON ts.instance_track_id = it.id
           JOIN unified_tracks ut ON ut.id = ts.unified_track_id
           JOIN unified_artists ua ON ua.id = ut.artist_id
           JOIN unified_releases ur ON ur.id = ut.release_id
           WHERE it.instance_id = 'local' AND it.remote_id = ?
           LIMIT 1`,
        )
        .get(trackId) as
        | {
            track_id: string;
            title: string;
            artist_name: string;
            rg_id: string;
            format: string | null;
            bitrate: number | null;
          }
        | undefined;
      if (trackRow) {
        // Honor the caller's transcode params so the activity row reflects
        // what was actually streamed, not the original source file.
        const reqFormat = q.format ? String(q.format) : null;
        const reqMaxBitrate = q.maxBitRate ? Number(q.maxBitRate) : NaN;
        const srcBr = trackRow.bitrate ?? 0;
        const capApplies = Number.isFinite(reqMaxBitrate) && srcBr > reqMaxBitrate;
        const transcoded = reqFormat !== null || capApplies;
        const effectiveFormat = reqFormat ?? trackRow.format;
        const effectiveBitrate = capApplies ? reqMaxBitrate : trackRow.bitrate;
        streamOpId = app.streamTracking.start({
          kind: "proxy",
          username: request.peer.userAssertion,
          trackId: trackRow.track_id,
          trackTitle: trackRow.title,
          artistName: trackRow.artist_name,
          albumId: trackRow.rg_id,
          peerId: request.peer.id,
          sourceKind: "local",
          format: effectiveFormat,
          bitrate: effectiveBitrate,
          transcoded,
          maxBitrate: Number.isFinite(reqMaxBitrate) ? reqMaxBitrate : null,
        });
      }
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders);

    if (streamOpId) {
      upstreamResponse.on("data", (chunk: Buffer) => {
        bytesTransferred += chunk.length;
        app.streamTracking.updateBytes(streamOpId!, bytesTransferred);
      });
    }

    try {
      await pipeline(upstreamResponse, raw);
      if (streamOpId) app.streamTracking.finish(streamOpId, bytesTransferred, null);
    } catch (err: unknown) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code !== "ERR_STREAM_PREMATURE_CLOSE") {
        app.log.error(err, "federation stream pipeline error");
      }
      if (streamOpId) {
        app.streamTracking.finish(
          streamOpId,
          bytesTransferred,
          nodeErr.code === "ERR_STREAM_PREMATURE_CLOSE" ? null : (nodeErr.message ?? "pipeline error"),
        );
      }
    }
  });
};
