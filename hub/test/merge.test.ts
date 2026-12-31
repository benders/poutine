import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDatabase } from "../src/db/client.js";
import { mergeLibraries } from "../src/library/merge.js";
import { normalizeName } from "../src/library/normalize.js";
import {
  generateArtistId,
  generateReleaseGroupId,
  generateReleaseId,
  generateTrackId,
  generateTrackSourceId,
} from "../src/library/id-generator.js";

describe("mergeLibraries", () => {
  let db: Database.Database;
  let ownerId: string;
  const inst1 = "instance-1";
  const inst2 = "instance-2";

  beforeEach(() => {
    db = createDatabase(":memory:");

    // Create a user
    ownerId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO users (id, username, password_enc, is_admin) VALUES (?, ?, ?, ?)",
    ).run(ownerId, "admin", "fakehash", 1);

    // Create two instances
    db.prepare(
      "INSERT INTO instances (id, name, url, adapter_type, encrypted_credentials, owner_id, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(inst1, "Instance 1", "https://music1.example.com", "subsonic", "encrypted", ownerId, "online");
    db.prepare(
      "INSERT INTO instances (id, name, url, adapter_type, encrypted_credentials, owner_id, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(inst2, "Instance 2", "https://music2.example.com", "subsonic", "encrypted", ownerId, "online");
  });

  afterEach(() => {
    db.close();
  });

  function insertArtist(instanceId: string, remoteId: string, name: string, mbid?: string, albumCount = 1) {
    const id = `${instanceId}:${remoteId}`;
    db.prepare(
      "INSERT INTO instance_artists (id, instance_id, remote_id, name, musicbrainz_id, album_count) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(id, instanceId, remoteId, name, mbid ?? null, albumCount);
    return id;
  }

  function insertAlbum(
    instanceId: string,
    remoteId: string,
    name: string,
    artistId: string,
    opts: { mbid?: string; rgMbid?: string; trackCount?: number; year?: number; createdAt?: string } = {},
  ) {
    const id = `${instanceId}:${remoteId}`;
    db.prepare(
      `INSERT INTO instance_albums (id, instance_id, remote_id, name, artist_id, artist_name, year, musicbrainz_id, release_group_mbid, track_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, instanceId, remoteId, name, artistId, "Artist",
      opts.year ?? 2000, opts.mbid ?? null, opts.rgMbid ?? null, opts.trackCount ?? 10,
      opts.createdAt ?? null,
    );
    return id;
  }

  function insertTrack(
    instanceId: string,
    remoteId: string,
    albumId: string,
    title: string,
    opts: { mbid?: string; trackNumber?: number; durationMs?: number; format?: string; bitrate?: number; artistName?: string } = {},
  ) {
    const id = `${instanceId}:${remoteId}`;
    // Default track artist_name to the album's instance_artist name so tests
    // that don't care about per-track artist still produce one unified artist.
    let artistName = opts.artistName;
    if (artistName === undefined) {
      const row = db.prepare(`
        SELECT ia.name FROM instance_albums ial
        JOIN instance_artists ia ON ia.id = ial.artist_id
        WHERE ial.id = ?
      `).get(albumId) as { name: string } | undefined;
      artistName = row?.name ?? "Artist";
    }
    db.prepare(
      `INSERT INTO instance_tracks (id, instance_id, remote_id, album_id, title, artist_name, track_number, disc_number, duration_ms, format, bitrate, musicbrainz_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, instanceId, remoteId, albumId, title, artistName,
      opts.trackNumber ?? 1, 1, opts.durationMs ?? 240000,
      opts.format ?? "flac", opts.bitrate ?? null, opts.mbid ?? null,
    );
    return id;
  }

  it("should merge artists with same MusicBrainz ID", () => {
    const mbid = "artist-mbid-1";
    insertArtist(inst1, "a1", "Radiohead", mbid);
    insertArtist(inst2, "a1", "Radiohead", mbid);

    // Need albums and tracks so the merge pipeline has data to work with
    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, { trackCount: 1 });
    const album2 = insertAlbum(inst2, "al1", "OK Computer", `${inst2}:a1`, { trackCount: 1 });
    insertTrack(inst1, "t1", album1, "Paranoid Android", { trackNumber: 1 });
    insertTrack(inst2, "t1", album2, "Paranoid Android", { trackNumber: 1 });

    mergeLibraries(db);

    const artists = db.prepare("SELECT * FROM unified_artists").all() as Array<Record<string, unknown>>;
    expect(artists).toHaveLength(1);
    expect(artists[0].musicbrainz_id).toBe(mbid);

    const sources = db.prepare("SELECT * FROM unified_artist_sources").all();
    expect(sources).toHaveLength(2);
  });

  it("should merge artists with same normalized name (no MBID)", () => {
    insertArtist(inst1, "a1", "The Beatles");
    insertArtist(inst2, "a1", "Beatles");

    const album1 = insertAlbum(inst1, "al1", "Abbey Road", `${inst1}:a1`, { trackCount: 1 });
    const album2 = insertAlbum(inst2, "al1", "Abbey Road", `${inst2}:a1`, { trackCount: 1 });
    insertTrack(inst1, "t1", album1, "Come Together", { trackNumber: 1 });
    insertTrack(inst2, "t1", album2, "Come Together", { trackNumber: 1 });

    mergeLibraries(db);

    const artists = db.prepare("SELECT * FROM unified_artists").all() as Array<Record<string, unknown>>;
    expect(artists).toHaveLength(1);
    expect(artists[0].name_normalized).toBe("beatles");

    const sources = db.prepare("SELECT * FROM unified_artist_sources").all();
    expect(sources).toHaveLength(2);
  });

  it("should group albums with same release group MBID", () => {
    const artistMbid = "artist-mbid-1";
    insertArtist(inst1, "a1", "Radiohead", artistMbid);
    insertArtist(inst2, "a1", "Radiohead", artistMbid);

    const rgMbid = "rg-mbid-1";
    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, {
      rgMbid,
      trackCount: 12,
    });
    const album2 = insertAlbum(inst2, "al1", "OK Computer", `${inst2}:a1`, {
      rgMbid,
      trackCount: 12,
    });
    insertTrack(inst1, "t1", album1, "Airbag", { trackNumber: 1 });
    insertTrack(inst2, "t1", album2, "Airbag", { trackNumber: 1 });

    mergeLibraries(db);

    const releaseGroups = db.prepare("SELECT * FROM unified_release_groups").all() as Array<Record<string, unknown>>;
    expect(releaseGroups).toHaveLength(1);
    expect(releaseGroups[0].musicbrainz_id).toBe(rgMbid);
  });

  it("should create one unified track with 2 track_sources for same recording MBID", () => {
    const artistMbid = "artist-mbid-1";
    insertArtist(inst1, "a1", "Radiohead", artistMbid);
    insertArtist(inst2, "a1", "Radiohead", artistMbid);

    const rgMbid = "rg-mbid-1";
    const releaseMbid = "release-mbid-1";
    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, {
      mbid: releaseMbid,
      rgMbid,
      trackCount: 1,
    });
    const album2 = insertAlbum(inst2, "al1", "OK Computer", `${inst2}:a1`, {
      mbid: releaseMbid,
      rgMbid,
      trackCount: 1,
    });

    const recordingMbid = "recording-mbid-1";
    insertTrack(inst1, "t1", album1, "Paranoid Android", {
      mbid: recordingMbid,
      trackNumber: 1,
      durationMs: 384000,
      format: "flac",
    });
    insertTrack(inst2, "t1", album2, "Paranoid Android", {
      mbid: recordingMbid,
      trackNumber: 1,
      durationMs: 384000,
      format: "mp3",
    });

    mergeLibraries(db);

    const tracks = db.prepare("SELECT * FROM unified_tracks").all() as Array<Record<string, unknown>>;
    expect(tracks).toHaveLength(1);
    expect(tracks[0].musicbrainz_id).toBe(recordingMbid);

    const sources = db.prepare("SELECT * FROM track_sources").all() as Array<Record<string, unknown>>;
    expect(sources).toHaveLength(2);

    // Verify sources reference different instances
    const instanceIds = sources.map((s) => s.instance_id);
    expect(instanceIds).toContain(inst1);
    expect(instanceIds).toContain(inst2);
  });

  it("should match tracks without MBIDs by normalized title + track number + duration", () => {
    insertArtist(inst1, "a1", "Pink Floyd");
    insertArtist(inst2, "a1", "Pink Floyd");

    const album1 = insertAlbum(inst1, "al1", "The Wall", `${inst1}:a1`, { trackCount: 1 });
    const album2 = insertAlbum(inst2, "al1", "The Wall", `${inst2}:a1`, { trackCount: 1 });

    // Same track, slightly different duration (within 3s tolerance)
    insertTrack(inst1, "t1", album1, "Comfortably Numb", {
      trackNumber: 1,
      durationMs: 382000,
    });
    insertTrack(inst2, "t1", album2, "Comfortably Numb", {
      trackNumber: 1,
      durationMs: 384000, // 2 seconds difference, within 3s tolerance
    });

    mergeLibraries(db);

    const tracks = db.prepare("SELECT * FROM unified_tracks").all() as Array<Record<string, unknown>>;
    expect(tracks).toHaveLength(1);

    const sources = db.prepare("SELECT * FROM track_sources").all() as Array<Record<string, unknown>>;
    expect(sources).toHaveLength(2);
  });

  it("should NOT merge tracks with duration outside tolerance", () => {
    insertArtist(inst1, "a1", "Pink Floyd");
    insertArtist(inst2, "a1", "Pink Floyd");

    const album1 = insertAlbum(inst1, "al1", "The Wall", `${inst1}:a1`, { trackCount: 2 });
    const album2 = insertAlbum(inst2, "al1", "The Wall", `${inst2}:a1`, { trackCount: 2 });

    // Same title but very different duration -> should NOT merge
    insertTrack(inst1, "t1", album1, "Comfortably Numb", {
      trackNumber: 1,
      durationMs: 382000,
    });
    insertTrack(inst2, "t1", album2, "Comfortably Numb", {
      trackNumber: 1,
      durationMs: 500000, // way outside 3s tolerance
    });

    mergeLibraries(db);

    const tracks = db.prepare("SELECT * FROM unified_tracks").all() as Array<Record<string, unknown>>;
    expect(tracks).toHaveLength(2);
  });

  it("should keep different artists as separate unified artists", () => {
    insertArtist(inst1, "a1", "Radiohead");
    insertArtist(inst1, "a2", "Pink Floyd");

    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, { trackCount: 1 });
    const album2 = insertAlbum(inst1, "al2", "The Wall", `${inst1}:a2`, { trackCount: 1 });
    insertTrack(inst1, "t1", album1, "Airbag", { trackNumber: 1 });
    insertTrack(inst1, "t2", album2, "Another Brick", { trackNumber: 1 });

    mergeLibraries(db);

    const artists = db.prepare("SELECT * FROM unified_artists").all();
    expect(artists).toHaveLength(2);
  });

  it("propagates instance_albums.created_at (latest across sources) to unified_release_groups", () => {
    const artistMbid = "artist-mbid-1";
    insertArtist(inst1, "a1", "Radiohead", artistMbid);
    insertArtist(inst2, "a1", "Radiohead", artistMbid);

    const earlier = "2026-01-01T00:00:00.000Z";
    const later   = "2026-05-01T12:34:56.789Z";
    const rgMbid = "rg-mbid-1";

    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, { rgMbid, trackCount: 1, createdAt: earlier });
    const album2 = insertAlbum(inst2, "al1", "OK Computer", `${inst2}:a1`, { rgMbid, trackCount: 1, createdAt: later });
    insertTrack(inst1, "t1", album1, "Paranoid Android", { trackNumber: 1 });
    insertTrack(inst2, "t1", album2, "Paranoid Android", { trackNumber: 1 });

    mergeLibraries(db);

    const rgs = db.prepare("SELECT created_at FROM unified_release_groups").all() as Array<{ created_at: string }>;
    expect(rgs).toHaveLength(1);
    expect(rgs[0].created_at).toBe(later);
  });

  it("falls back to current time when no instance_albums.created_at is set", () => {
    insertArtist(inst1, "a1", "Radiohead", "artist-mbid-1");
    const album = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, { trackCount: 1 });
    insertTrack(inst1, "t1", album, "Paranoid Android", { trackNumber: 1 });

    mergeLibraries(db);

    const rg = db.prepare("SELECT created_at FROM unified_release_groups").get() as { created_at: string };
    expect(rg.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it("should handle empty database without errors", () => {
    mergeLibraries(db);

    const artists = db.prepare("SELECT * FROM unified_artists").all();
    expect(artists).toHaveLength(0);
  });

  it("marks exactly one preferred source per unified track, favoring higher-quality format", () => {
    const artistMbid = "artist-mbid-1";
    insertArtist(inst1, "a1", "Radiohead", artistMbid);
    insertArtist(inst2, "a1", "Radiohead", artistMbid);

    const releaseMbid = "release-mbid-1";
    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, { mbid: releaseMbid, trackCount: 1 });
    const album2 = insertAlbum(inst2, "al1", "OK Computer", `${inst2}:a1`, { mbid: releaseMbid, trackCount: 1 });

    const recordingMbid = "recording-mbid-1";
    // inst1 has MP3 320, inst2 has FLAC 1000. FLAC wins regardless of instance.
    insertTrack(inst1, "t1", album1, "Paranoid Android", { mbid: recordingMbid, format: "mp3", bitrate: 320 });
    insertTrack(inst2, "t1", album2, "Paranoid Android", { mbid: recordingMbid, format: "flac", bitrate: 1000 });

    mergeLibraries(db);

    const preferred = db
      .prepare("SELECT instance_id, format FROM track_sources WHERE preferred = 1")
      .all() as Array<{ instance_id: string; format: string }>;
    expect(preferred).toHaveLength(1);
    expect(preferred[0].instance_id).toBe(inst2);
    expect(preferred[0].format).toBe("flac");
  });

  it("breaks format/bitrate ties in favor of the local instance", () => {
    // Create a "local" instance alongside the peer.
    db.prepare(
      "INSERT INTO instances (id, name, url, adapter_type, encrypted_credentials, owner_id, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("local", "Local", "https://local.example.com", "subsonic", "encrypted", ownerId, "online");

    const artistMbid = "artist-mbid-1";
    insertArtist("local", "a1", "Radiohead", artistMbid);
    insertArtist(inst2, "a1", "Radiohead", artistMbid);

    const releaseMbid = "release-mbid-1";
    const albumLocal = insertAlbum("local", "al1", "OK Computer", "local:a1", { mbid: releaseMbid, trackCount: 1 });
    const albumPeer = insertAlbum(inst2, "al1", "OK Computer", `${inst2}:a1`, { mbid: releaseMbid, trackCount: 1 });

    const recordingMbid = "recording-mbid-1";
    insertTrack("local", "t1", albumLocal, "Paranoid Android", { mbid: recordingMbid, format: "flac", bitrate: 1000 });
    insertTrack(inst2, "t1", albumPeer, "Paranoid Android", { mbid: recordingMbid, format: "flac", bitrate: 1000 });

    mergeLibraries(db);

    const preferred = db
      .prepare("SELECT instance_id FROM track_sources WHERE preferred = 1")
      .all() as Array<{ instance_id: string }>;
    expect(preferred).toHaveLength(1);
    expect(preferred[0].instance_id).toBe("local");
  });

  it("should not collide on PK when one source splits an album into multiple instance_albums sharing name+artist+RG but with different track counts (no MBIDs)", () => {
    // Reproduces the Leonard Cohen "Old Ideas" failure: a single physical album
    // gets split by Navidrome into N instance_albums (because of inconsistent
    // per-track date tags) — same name, same artist, no MBID. They land in the
    // same release group, then in different byTrackCount buckets, and used to
    // hash to the same unified_releases.id.
    insertArtist(inst1, "lc", "Leonard Cohen");
    const aBig = insertAlbum(inst1, "ol-big", "Old Ideas", `${inst1}:lc`, { trackCount: 8 });
    const aSmallA = insertAlbum(inst1, "ol-a", "Old Ideas", `${inst1}:lc`, { trackCount: 1 });
    const aSmallB = insertAlbum(inst1, "ol-b", "Old Ideas", `${inst1}:lc`, { trackCount: 1 });
    insertTrack(inst1, "t-big-1", aBig, "Going Home", { trackNumber: 1 });
    insertTrack(inst1, "t-a-1", aSmallA, "Show Me the Place", { trackNumber: 3 });
    insertTrack(inst1, "t-b-1", aSmallB, "Darkness", { trackNumber: 4 });

    expect(() => mergeLibraries(db)).not.toThrow();

    // The two trackCount=1 splits collapse together (same RG, same name, same
    // count); the trackCount=8 split stays separate. Two unified releases, both
    // named "Old Ideas", with distinct ids.
    const releases = db.prepare("SELECT id, name, track_count FROM unified_releases ORDER BY track_count").all() as Array<Record<string, unknown>>;
    expect(releases).toHaveLength(2);
    const ids = new Set(releases.map(r => r.id as string));
    expect(ids.size).toBe(2);
    expect(releases.every(r => r.name === "Old Ideas")).toBe(true);
    expect(releases.map(r => r.track_count)).toEqual([1, 8]);
  });

  it("should not collide on PK when the same recording MBID appears on two different releases", () => {
    // Reproduces the Chemical Brothers "Setting Sun" failure: the same recording
    // MBID exists on a single (322s) and on the album (329s). Two distinct
    // releases → must produce two unified_tracks rather than colliding.
    const recordingMbid = "7a7d7fb7-075b-4fdc-8c5e-9b5e03ee00b3";
    insertArtist(inst1, "cb", "The Chemical Brothers");
    const single = insertAlbum(inst1, "ss-single", "Setting Sun", `${inst1}:cb`, { trackCount: 1, mbid: "release-mbid-single" });
    const album = insertAlbum(inst1, "dig-your-own-hole", "Dig Your Own Hole", `${inst1}:cb`, { trackCount: 11, mbid: "release-mbid-album" });
    insertTrack(inst1, "t-single", single, "Setting Sun (full length version)", { mbid: recordingMbid, trackNumber: 1, durationMs: 322000 });
    insertTrack(inst1, "t-album", album, "Setting Sun", { mbid: recordingMbid, trackNumber: 5, durationMs: 329000 });

    expect(() => mergeLibraries(db)).not.toThrow();

    const tracks = db.prepare("SELECT id, title, release_id, musicbrainz_id, duration_ms FROM unified_tracks ORDER BY duration_ms").all() as Array<Record<string, unknown>>;
    expect(tracks).toHaveLength(2);
    expect(new Set(tracks.map(t => t.id))).toHaveProperty("size", 2);
    expect(tracks.every(t => t.musicbrainz_id === recordingMbid)).toBe(true);
    expect(new Set(tracks.map(t => t.release_id)).size).toBe(2);
  });

  it("should not collide on track_sources.id when one instance holds two files sharing recording MBID + release", () => {
    // Reproduces "Flamenco Sketches (alternate take)" failure: a single
    // instance has two files (e.g. main take and alternate take on the same
    // compilation) that share both recording MBID and release. They merge
    // into one unified_track and produce two source rows that must have
    // distinct ids — which requires instance_track_id in the source-id hash.
    const recordingMbid = "250b3f1d-7620-42a9-87b3-5d1a166e0f2f";
    insertArtist(inst1, "md", "Miles Davis");
    const album = insertAlbum(inst1, "kob-legacy", "Kind of Blue Legacy", `${inst1}:md`, { trackCount: 10, mbid: "release-kob" });
    insertTrack(inst1, "t-main", album, "Flamenco Sketches", { mbid: recordingMbid, trackNumber: 5, durationMs: 568000 });
    insertTrack(inst1, "t-alt", album, "Flamenco Sketches (alternate take)", { mbid: recordingMbid, trackNumber: 7, durationMs: 572000 });

    expect(() => mergeLibraries(db)).not.toThrow();

    const tracks = db.prepare("SELECT id FROM unified_tracks WHERE musicbrainz_id = ?").all(recordingMbid) as Array<{ id: string }>;
    expect(tracks).toHaveLength(1);
    const sources = db.prepare("SELECT id, instance_track_id FROM track_sources WHERE unified_track_id = ?").all(tracks[0].id) as Array<Record<string, unknown>>;
    expect(sources).toHaveLength(2);
    expect(new Set(sources.map(s => s.id)).size).toBe(2);
    expect(new Set(sources.map(s => s.instance_track_id)).size).toBe(2);
  });

  it("should clear and rebuild on re-merge", () => {
    insertArtist(inst1, "a1", "Radiohead");
    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, { trackCount: 1 });
    insertTrack(inst1, "t1", album1, "Airbag", { trackNumber: 1 });

    mergeLibraries(db);
    let artists = db.prepare("SELECT * FROM unified_artists").all();
    expect(artists).toHaveLength(1);

    // Merge again - should still have exactly 1
    mergeLibraries(db);
    artists = db.prepare("SELECT * FROM unified_artists").all();
    expect(artists).toHaveLength(1);
  });

  it("should generate deterministic artist IDs based on MBID", () => {
    const mbid = "artist-mbid-deterministic-test";
    insertArtist(inst1, "a1", "Radiohead", mbid);
    insertArtist(inst2, "a1", "Radiohead", mbid);

    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, { trackCount: 1 });
    const album2 = insertAlbum(inst2, "al1", "OK Computer", `${inst2}:a1`, { trackCount: 1 });
    insertTrack(inst1, "t1", album1, "Paranoid Android", { trackNumber: 1 });
    insertTrack(inst2, "t1", album2, "Paranoid Android", { trackNumber: 1 });

    mergeLibraries(db);

    const artists = db.prepare("SELECT * FROM unified_artists")
      .all() as Array<Record<string, unknown>>;
    expect(artists).toHaveLength(1);

    // Verify ID matches expected deterministic generation
    const expectedId = generateArtistId("Radiohead", mbid);
    expect(artists[0].id).toBe(expectedId);
  });

  it("should generate deterministic artist IDs based on name when no MBID", () => {
    insertArtist(inst1, "a1", "The Beatles");
    insertArtist(inst2, "a1", "Beatles");

    const album1 = insertAlbum(inst1, "al1", "Abbey Road", `${inst1}:a1`, { trackCount: 1 });
    const album2 = insertAlbum(inst2, "al1", "Abbey Road", `${inst2}:a1`, { trackCount: 1 });
    insertTrack(inst1, "t1", album1, "Come Together", { trackNumber: 1 });
    insertTrack(inst2, "t1", album2, "Come Together", { trackNumber: 1 });

    mergeLibraries(db);

    const artists = db.prepare("SELECT * FROM unified_artists")
      .all() as Array<Record<string, unknown>>;
    expect(artists).toHaveLength(1);

    // ID should be generated from the normalized name
    const expectedId = generateArtistId("beatles", null);
    expect(artists[0].id).toBe(expectedId);
  });

  it("should generate deterministic release group IDs based on MBID", () => {
    const artistMbid = "artist-mbid-1";
    insertArtist(inst1, "a1", "Radiohead", artistMbid);
    insertArtist(inst2, "a1", "Radiohead", artistMbid);

    const rgMbid = "rg-mbid-deterministic-test";
    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, {
      rgMbid,
      trackCount: 12,
    });
    const album2 = insertAlbum(inst2, "al1", "OK Computer", `${inst2}:a1`, {
      rgMbid,
      trackCount: 12,
    });
    insertTrack(inst1, "t1", album1, "Airbag", { trackNumber: 1 });
    insertTrack(inst2, "t1", album2, "Airbag", { trackNumber: 1 });

    mergeLibraries(db);

    const releaseGroups = db.prepare("SELECT * FROM unified_release_groups")
      .all() as Array<Record<string, unknown>>;
    expect(releaseGroups).toHaveLength(1);

    // Get the unified artist ID first
    const artists = db.prepare("SELECT id FROM unified_artists WHERE musicbrainz_id = ?")
      .get(artistMbid) as { id: string };
    const expectedId = generateReleaseGroupId("ok computer", artists.id, rgMbid);
    expect(releaseGroups[0].id).toBe(expectedId);
  });

  it("should generate deterministic track IDs based on recording MBID", () => {
    const artistMbid = "artist-mbid-1";
    insertArtist(inst1, "a1", "Radiohead", artistMbid);
    insertArtist(inst2, "a1", "Radiohead", artistMbid);

    const rgMbid = "rg-mbid-1";
    const releaseMbid = "release-mbid-1";
    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, {
      mbid: releaseMbid,
      rgMbid,
      trackCount: 1,
    });
    const album2 = insertAlbum(inst2, "al1", "OK Computer", `${inst2}:a1`, {
      mbid: releaseMbid,
      rgMbid,
      trackCount: 1,
    });

    const recordingMbid = "recording-mbid-deterministic-test";
    insertTrack(inst1, "t1", album1, "Paranoid Android", {
      mbid: recordingMbid,
      trackNumber: 1,
      durationMs: 384000,
      format: "flac",
    });
    insertTrack(inst2, "t1", album2, "Paranoid Android", {
      mbid: recordingMbid,
      trackNumber: 1,
      durationMs: 384000,
      format: "mp3",
    });

    mergeLibraries(db);

    const tracks = db.prepare("SELECT * FROM unified_tracks")
      .all() as Array<Record<string, unknown>>;
    expect(tracks).toHaveLength(1);

    // Get artist and release IDs to compute expected track ID
    const artists = db.prepare("SELECT id FROM unified_artists WHERE musicbrainz_id = ?")
      .get(artistMbid) as { id: string };
    const releases = db.prepare("SELECT id FROM unified_releases WHERE musicbrainz_id = ?")
      .get(releaseMbid) as { id: string };
    const expectedId = generateTrackId("paranoid android", artists.id, releases.id, recordingMbid, 1, 1, 384000);
    expect(tracks[0].id).toBe(expectedId);
  });

  it("should generate deterministic track IDs based on metadata when no MBID", () => {
    insertArtist(inst1, "a1", "Pink Floyd");
    insertArtist(inst2, "a1", "Pink Floyd");

    const album1 = insertAlbum(inst1, "al1", "The Wall", `${inst1}:a1`, { trackCount: 1 });
    const album2 = insertAlbum(inst2, "al1", "The Wall", `${inst2}:a1`, { trackCount: 1 });

    insertTrack(inst1, "t1", album1, "Comfortably Numb", {
      trackNumber: 1,
      durationMs: 382000,
    });
    insertTrack(inst2, "t1", album2, "Comfortably Numb", {
      trackNumber: 1,
      durationMs: 384000,
    });

    mergeLibraries(db);

    const tracks = db.prepare("SELECT * FROM unified_tracks")
      .all() as Array<Record<string, unknown>>;
    expect(tracks).toHaveLength(1);

    // Get artist and release IDs to compute expected track ID
    const artists = db.prepare("SELECT id FROM unified_artists WHERE name_normalized = ?")
      .get("pink floyd") as { id: string };
    const releases = db.prepare("SELECT id FROM unified_releases")
      .get() as { id: string };
    const expectedId = generateTrackId("comfortably numb", artists.id, releases.id, null, 1, 1, 382000);
    expect(tracks[0].id).toBe(expectedId);
  });

  it("should generate deterministic track source IDs", () => {
    const artistMbid = "artist-mbid-1";
    insertArtist(inst1, "a1", "Radiohead", artistMbid);
    insertArtist(inst2, "a1", "Radiohead", artistMbid);

    const releaseMbid = "release-mbid-1";
    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, { mbid: releaseMbid, trackCount: 1 });
    const album2 = insertAlbum(inst2, "al1", "OK Computer", `${inst2}:a1`, { mbid: releaseMbid, trackCount: 1 });

    const recordingMbid = "recording-mbid-1";
    insertTrack(inst1, "t1", album1, "Paranoid Android", { mbid: recordingMbid, format: "flac" });
    insertTrack(inst2, "t1", album2, "Paranoid Android", { mbid: recordingMbid, format: "mp3" });

    mergeLibraries(db);

    const sources = db.prepare("SELECT * FROM track_sources")
      .all() as Array<Record<string, unknown>>;
    expect(sources).toHaveLength(2);

    // Get the unified track ID
    const tracks = db.prepare("SELECT id FROM unified_tracks WHERE musicbrainz_id = ?")
      .all(recordingMbid) as Array<{ id: string }>;
    const trackId = tracks[0].id;

    // Verify each source has deterministic ID
    const source1Expected = generateTrackSourceId(trackId, inst1, `${inst1}:t1`);
    const source2Expected = generateTrackSourceId(trackId, inst2, `${inst2}:t1`);

    const sourceIds = sources.map((s) => s.id).sort();
    expect(sourceIds).toContain(source1Expected);
    expect(sourceIds).toContain(source2Expected);
  });

  it("should produce identical IDs on repeated merges (stability across rebuilds)", () => {
    insertArtist(inst1, "a1", "Radiohead", "artist-mbid-stable");
    const album1 = insertAlbum(inst1, "al1", "OK Computer", `${inst1}:a1`, { trackCount: 1 });
    insertTrack(inst1, "t1", album1, "Airbag", { trackNumber: 1, mbid: "track-mbid-stable" });

    mergeLibraries(db);
    const firstArtists = db.prepare("SELECT id FROM unified_artists").all() as Array<{ id: string }>;
    const firstTracks = db.prepare("SELECT id FROM unified_tracks").all() as Array<{ id: string }>;

    // Merge again
    mergeLibraries(db);
    const secondArtists = db.prepare("SELECT id FROM unified_artists").all() as Array<{ id: string }>;
    const secondTracks = db.prepare("SELECT id FROM unified_tracks").all() as Array<{ id: string }>;

    // IDs should be identical across merges
    expect(firstArtists[0].id).toBe(secondArtists[0].id);
    expect(firstTracks[0].id).toBe(secondTracks[0].id);
  });

  describe("per-track artist resolution (#142)", () => {
    function insertTrackWithArtist(
      instanceId: string,
      remoteId: string,
      albumId: string,
      title: string,
      artistName: string,
      opts: { trackNumber?: number; durationMs?: number } = {},
    ) {
      const id = `${instanceId}:${remoteId}`;
      db.prepare(
        `INSERT INTO instance_tracks (id, instance_id, remote_id, album_id, title, artist_name, track_number, disc_number, duration_ms, format)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, instanceId, remoteId, albumId, title, artistName,
        opts.trackNumber ?? 1, 1, opts.durationMs ?? 240000, "flac",
      );
      return id;
    }

    it("resolves track artist from instance_tracks.artist_name, not the album artist", () => {
      // Album artist: "The Chemical Brothers". Track 3's artist is a
      // collaboration string that should produce a distinct unified artist.
      insertArtist(inst1, "a1", "The Chemical Brothers");
      const album = insertAlbum(inst1, "al1", "Get A Mix", `${inst1}:a1`, { trackCount: 2 });
      insertTrackWithArtist(inst1, "t1", album, "Block Rockin' Beats", "The Chemical Brothers", { trackNumber: 1 });
      insertTrackWithArtist(inst1, "t2", album, "Life Is Daft Punk", "The Chemical Brothers & Daft Punk", { trackNumber: 2 });

      mergeLibraries(db);

      const albumRgArtist = db.prepare(`
        SELECT ua.name FROM unified_release_groups urg
        JOIN unified_artists ua ON ua.id = urg.artist_id
      `).get() as { name: string };
      expect(albumRgArtist.name).toBe("The Chemical Brothers");

      const tracks = db.prepare(`
        SELECT ut.title, ua.name AS artist_name FROM unified_tracks ut
        JOIN unified_artists ua ON ua.id = ut.artist_id
        ORDER BY ut.track_number
      `).all() as Array<{ title: string; artist_name: string }>;

      expect(tracks).toHaveLength(2);
      expect(tracks[0].artist_name).toBe("The Chemical Brothers");
      expect(tracks[1].artist_name).toBe("The Chemical Brothers & Daft Punk");
    });

    it("creates new unified_artists for compilation tracks whose artist isn't in instance_artists", () => {
      // "Various Artists" album with per-track artists that have no
      // corresponding instance_artists row (Navidrome doesn't surface them).
      insertArtist(inst1, "va", "Various Artists");
      const album = insertAlbum(inst1, "al1", "Wipeout XL", `${inst1}:va`, { trackCount: 3 });
      insertTrackWithArtist(inst1, "t1", album, "We Have Explosive", "The Future Sound of London", { trackNumber: 1 });
      insertTrackWithArtist(inst1, "t2", album, "Atom Bomb", "Fluke", { trackNumber: 2 });
      insertTrackWithArtist(inst1, "t3", album, "Tin There", "Underworld", { trackNumber: 3 });

      mergeLibraries(db);

      const names = db.prepare(`
        SELECT ua.name FROM unified_tracks ut
        JOIN unified_artists ua ON ua.id = ut.artist_id
        ORDER BY ut.track_number
      `).all() as Array<{ name: string }>;

      expect(names.map((n) => n.name)).toEqual([
        "The Future Sound of London",
        "Fluke",
        "Underworld",
      ]);

      // None of the per-track artists should equal the album artist.
      const albumArtist = db.prepare(`
        SELECT ua.name FROM unified_release_groups urg
        JOIN unified_artists ua ON ua.id = urg.artist_id
      `).get() as { name: string };
      for (const n of names) expect(n.name).not.toBe(albumArtist.name);
    });

    it("falls back to album artist when track has no artist_name", () => {
      insertArtist(inst1, "a1", "Lone Artist");
      const album = insertAlbum(inst1, "al1", "Solo", `${inst1}:a1`, { trackCount: 1 });
      insertTrackWithArtist(inst1, "t1", album, "Untitled", "", { trackNumber: 1 });

      mergeLibraries(db);

      const row = db.prepare(`
        SELECT ua.name FROM unified_tracks ut
        JOIN unified_artists ua ON ua.id = ut.artist_id
      `).get() as { name: string };
      expect(row.name).toBe("Lone Artist");
    });
  });

  describe("distinct artists sharing an MBID (#353)", () => {
    function albumArtists() {
      return db.prepare(`
        SELECT urg.name AS album, ua.name AS artist, ua.id AS artist_id, ua.musicbrainz_id
        FROM unified_release_groups urg
        JOIN unified_artists ua ON ua.id = urg.artist_id
        ORDER BY urg.name
      `).all() as Array<{ album: string; artist: string; artist_id: string; musicbrainz_id: string | null }>;
    }

    it("splits a collaboration tagged with one member's MBID", () => {
      // One instance, one MBID, two distinct artists. Tie on albums (1 vs
      // 1) -> the shortest display name keeps the MBID.
      const coldcut = insertArtist(inst1, "a1", "Coldcut", "m1");
      const collab = insertArtist(inst1, "a2", "Coldcut & DJ Food vs. DJ Krush", "m1");

      const album1 = insertAlbum(inst1, "al1", "Let Us Play!", coldcut, { trackCount: 1 });
      const album2 = insertAlbum(inst1, "al2", "Cold Krush Cuts", collab, { trackCount: 1 });
      insertTrack(inst1, "t1", album1, "Let Us Play!", { trackNumber: 1 });
      insertTrack(inst1, "t2", album2, "Cold Krush Cuts", { trackNumber: 1 });

      mergeLibraries(db);

      const byAlbum = new Map(albumArtists().map((r) => [r.album, r]));
      expect(byAlbum.size).toBe(2);

      const primary = byAlbum.get("Let Us Play!")!;
      expect(primary.artist).toBe("Coldcut");
      expect(primary.artist_id).toBe(generateArtistId("coldcut", "m1"));
      expect(primary.musicbrainz_id).toBe("m1");

      const demoted = byAlbum.get("Cold Krush Cuts")!;
      expect(demoted.artist).toBe("Coldcut & DJ Food vs. DJ Krush");
      expect(demoted.artist_id).toBe(
        generateArtistId(normalizeName("Coldcut & DJ Food vs. DJ Krush"), null),
      );
      expect(demoted.musicbrainz_id).toBeNull();
    });

    function expectSingleDjFood() {
      const djFood = db.prepare(
        "SELECT id, name, musicbrainz_id FROM unified_artists WHERE name = 'DJ Food'",
      ).all() as Array<{ id: string; name: string; musicbrainz_id: string | null }>;
      expect(djFood).toHaveLength(1);
      expect(djFood[0].musicbrainz_id).toBe("m2");

      const sources = db.prepare(
        "SELECT COUNT(*) AS n FROM unified_artist_sources WHERE unified_artist_id = ?",
      ).get(djFood[0].id) as { n: number };
      expect(sources.n).toBe(2);
    }

    it("absorbs a demoted row into the artist that really has that name", () => {
      // inst1 tags both artists with m1; "DJ Food" really has m2 on inst2.
      insertArtist(inst1, "a1", "Coldcut", "m1", 3);
      insertArtist(inst1, "a2", "DJ Food", "m1", 1);
      insertArtist(inst2, "b1", "DJ Food", "m2", 2);

      mergeLibraries(db);

      expectSingleDjFood();
    });

    it("absorbs a demoted row regardless of insert order", () => {
      // Same data, inst2's row inserted first: the demoted-name pass must
      // finish for ALL MBIDs before any artist is inserted.
      insertArtist(inst2, "b1", "DJ Food", "m2", 2);
      insertArtist(inst1, "a1", "Coldcut", "m1", 3);
      insertArtist(inst1, "a2", "DJ Food", "m1", 1);

      mergeLibraries(db);

      expectSingleDjFood();
    });

    it("keeps a peer's bad tag merged under the well-attested name", () => {
      // Roles swapped vs. the original test: the bad tag ("Foo", 1 album) is
      // on instance-1, so it is the row the merge query returns FIRST — the
      // old code named the artist after the first row and would have called
      // it "Foo". The album-count ranking must win instead.
      insertArtist(inst1, "b1", "Foo", "va", 1);
      insertArtist(inst2, "a1", "Various Artists", "va", 50);

      // The merge query (and this plain read) must hand back "Foo" first —
      // otherwise the test would pass on the old code too.
      const order = db
        .prepare("SELECT ia.* FROM instance_artists ia")
        .all() as Array<{ name: string }>;
      expect(order[0].name).toBe("Foo");

      mergeLibraries(db);

      const artists = db.prepare(
        "SELECT name, musicbrainz_id FROM unified_artists WHERE musicbrainz_id = 'va'",
      ).all() as Array<{ name: string; musicbrainz_id: string }>;
      expect(artists).toHaveLength(1);
      expect(artists[0].name).toBe("Various Artists");
    });

    function releasesFor(mbid: string) {
      return db
        .prepare("SELECT id FROM unified_releases WHERE musicbrainz_id = ?")
        .all(mbid) as Array<{ id: string }>;
    }

    function releaseSourceCount(releaseId: string) {
      return (
        db
          .prepare("SELECT COUNT(*) AS n FROM unified_release_sources WHERE unified_release_id = ?")
          .get(releaseId) as { n: number }
      ).n;
    }

    it("keeps one release for a release MBID whose artist copies split (#353)", () => {
      // The Requiem case: inst1 tags "Verdi" (3 albums) and "Giuseppe Verdi"
      // (1) with the same artist MBID M; the split demotes inst2's copy to a
      // different artist, so the two "Requiem" copies (release MBID REL, no
      // release-group MBID) land under different artists. Without the fix the
      // second unified_releases insert fails on the musicbrainz_id UNIQUE
      // constraint and blocks every sync.
      const setup = (peerFirst: boolean) => {
        db.exec(
          "DELETE FROM instance_tracks; DELETE FROM instance_albums; DELETE FROM instance_artists;",
        );
        if (peerFirst) {
          insertArtist(inst2, "gv2", "Giuseppe Verdi", "M", 1);
          insertArtist(inst1, "v", "Verdi", "M", 3);
          insertArtist(inst1, "gv", "Giuseppe Verdi", "M", 1);
        } else {
          insertArtist(inst1, "v", "Verdi", "M", 3);
          insertArtist(inst1, "gv", "Giuseppe Verdi", "M", 1);
          insertArtist(inst2, "gv2", "Giuseppe Verdi", "M", 1);
        }
        insertAlbum(inst1, "al1", "Requiem", `${inst1}:v`, { mbid: "REL", trackCount: 1 });
        insertAlbum(inst2, "al2", "Requiem", `${inst2}:gv2`, { mbid: "REL", trackCount: 1 });
      };

      setup(false);
      expect(() => mergeLibraries(db)).not.toThrow();
      const first = releasesFor("REL");
      expect(first).toHaveLength(1);
      expect(releaseSourceCount(first[0].id)).toBe(2);

      setup(true);
      expect(() => mergeLibraries(db)).not.toThrow();
      const second = releasesFor("REL");
      expect(second).toHaveLength(1);
      expect(releaseSourceCount(second[0].id)).toBe(2);
      // Same release in both orders.
      expect(second[0].id).toBe(first[0].id);
    });

    it("keeps one release group when a copy has a release-group MBID and the other does not", () => {
      // Same release MBID; one copy carries release_group_mbid, the other
      // doesn't, and the artists differ and are untagged. The release-group
      // MBID wins the group choice, so both copies share one group — with
      // that MBID.
      insertArtist(inst1, "v", "Verdi");
      insertArtist(inst2, "g", "Giuseppe Verdi");
      insertAlbum(inst1, "al1", "Requiem", `${inst1}:v`, { mbid: "REL", rgMbid: "RGM", trackCount: 1 });
      insertAlbum(inst2, "al2", "Requiem", `${inst2}:g`, { mbid: "REL", trackCount: 1 });

      mergeLibraries(db);

      const rgs = db
        .prepare("SELECT id FROM unified_release_groups WHERE musicbrainz_id = 'RGM'")
        .all() as Array<{ id: string }>;
      expect(rgs).toHaveLength(1);
      const rgReleases = db
        .prepare("SELECT id FROM unified_releases WHERE release_group_id = ?")
        .all(rgs[0].id) as Array<{ id: string }>;
      expect(rgReleases).toHaveLength(1);
      expect(releaseSourceCount(rgReleases[0].id)).toBe(2);
      expect(releasesFor("REL")).toHaveLength(1);
    });

    it("keeps one release when the same release MBID has different album names", () => {
      // Same artist, two differently-named copies of one release MBID: the
      // name-keyed groups differ, but REL must still be one release.
      insertArtist(inst1, "v", "Verdi");
      insertAlbum(inst1, "al1", "Requiem", `${inst1}:v`, { mbid: "REL", trackCount: 1 });
      insertAlbum(inst1, "al2", "Requiem (1990)", `${inst1}:v`, { mbid: "REL", trackCount: 1 });

      expect(() => mergeLibraries(db)).not.toThrow();

      expect(releasesFor("REL")).toHaveLength(1);
    });

    it("does not show the MBID owner's photo on a demoted artist", () => {
      // Both rows carry the owner's Last.fm image — images are fetched by
      // MBID, so the demoted row can have it. The demoted artist must not
      // show the owner's photo.
      const ownerImg = "https://img/x.jpg";
      const coldcut = insertArtist(inst1, "a1", "Coldcut", "m1", 3);
      const collab = insertArtist(inst1, "a2", "Coldcut & DJ Food", "m1", 1);
      db.prepare("UPDATE instance_artists SET image_url = ? WHERE id IN (?, ?)").run(
        ownerImg,
        coldcut,
        collab,
      );

      mergeLibraries(db);

      const artists = db
        .prepare("SELECT name, image_url FROM unified_artists")
        .all() as Array<{ name: string; image_url: string | null }>;
      const primary = artists.find((a) => a.name === "Coldcut")!;
      const demoted = artists.find((a) => a.name === "Coldcut & DJ Food")!;
      expect(demoted.image_url).toBeNull();
      expect(primary.image_url).toBe(ownerImg);
    });

    it("keeps a demoted row's own different image", () => {
      const ownerImg = "https://img/owner.jpg";
      const ownImg = "https://img/collab.jpg";
      const coldcut = insertArtist(inst1, "a1", "Coldcut", "m1", 3);
      const collab = insertArtist(inst1, "a2", "Coldcut & DJ Food", "m1", 1);
      db.prepare("UPDATE instance_artists SET image_url = ? WHERE id = ?").run(ownerImg, coldcut);
      db.prepare("UPDATE instance_artists SET image_url = ? WHERE id = ?").run(ownImg, collab);

      mergeLibraries(db);

      const demoted = db
        .prepare("SELECT image_url FROM unified_artists WHERE name = 'Coldcut & DJ Food'")
        .get() as { image_url: string | null };
      expect(demoted.image_url).toBe(ownImg);
    });
  });
});
