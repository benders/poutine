import { describe, it, expect } from "vitest";
import { groupSharedMbid, type ArtistRow } from "../src/library/artist-grouping.js";

function row(
  id: string,
  instanceId: string,
  name: string,
  albumCount: number,
  mbid: string | null = "m1",
  imageUrl: string | null = null,
): ArtistRow {
  return {
    id,
    instance_id: instanceId,
    name,
    musicbrainz_id: mbid,
    album_count: albumCount,
    image_url: imageUrl,
  };
}

describe("groupSharedMbid (#353)", () => {
  it("splits two names listed under one MBID by one instance, shortest wins on a tie", () => {
    const coldcut = row("r1", "i1", "Coldcut", 1);
    const collab = row("r2", "i1", "Coldcut & DJ Food vs. DJ Krush", 1);

    for (const rows of [[coldcut, collab], [collab, coldcut]] as ArtistRow[][]) {
      const group = groupSharedMbid(rows);
      // Tie on albums (1 vs 1) -> shortest display name wins.
      expect(group.name).toBe("Coldcut");
      expect(group.demoted.map((r) => r.id)).toEqual(["r2"]);
      expect(group.primary.map((r) => r.id)).toEqual(["r1"]);
    }
  });

  it("ranks by most albums, not shortest name", () => {
    const group = groupSharedMbid([
      row("r1", "i1", "Verdi", 1),
      row("r2", "i1", "Giuseppe Verdi", 2),
    ]);
    expect(group.name).toBe("Giuseppe Verdi");
    expect(group.demoted.map((r) => r.id)).toEqual(["r1"]);
  });

  it("keeps names that differ only between instances merged", () => {
    const group = groupSharedMbid([
      row("r1", "iA", "Verdi", 1),
      row("r2", "iB", "Giuseppe Verdi", 5),
    ]);
    // Each instance lists a single norm under the MBID: spelling variant,
    // not distinct artists.
    expect(group.demoted).toEqual([]);
    expect(group.name).toBe("Giuseppe Verdi");
    expect(group.primary.map((r) => r.id)).toEqual(["r1", "r2"]);
  });

  it("keeps a peer's bad tag merged with the well-attested name", () => {
    const local = row("r1", "iLocal", "Various Artists", 50);
    const peer = row("r2", "iPeer", "Foo", 1);

    for (const rows of [[local, peer], [peer, local]] as ArtistRow[][]) {
      const group = groupSharedMbid(rows);
      expect(group.name).toBe("Various Artists");
      expect(group.demoted).toEqual([]);
      expect(group.primary).toHaveLength(2);
    }
  });

  it("demotes a split name listed by another instance too", () => {
    const group = groupSharedMbid([
      row("r1", "iA", "Coldcut", 3),
      row("r2", "iA", "Coldcut & DJ Food", 1),
      row("r3", "iB", "Coldcut & DJ Food", 1),
    ]);
    // The collaboration is a split norm in iA, so its row in iB follows it.
    expect(group.demoted.map((r) => r.id).sort()).toEqual(["r2", "r3"]);
    expect(group.primary.map((r) => r.id)).toEqual(["r1"]);
    expect(group.name).toBe("Coldcut");
  });

  it("keeps a third spelling from another instance with the primary", () => {
    const group = groupSharedMbid([
      row("r1", "iA", "Coldcut", 3),
      row("r2", "iA", "Coldcut & DJ Food", 1),
      row("r3", "iB", "Cold Cut", 1),
    ]);
    // "Cold Cut" normalizes to its own norm, listed by a single-norm
    // instance: a spelling variant, not a split norm.
    expect(group.demoted.map((r) => r.id)).toEqual(["r2"]);
    expect(group.primary.map((r) => r.id).sort()).toEqual(["r1", "r3"]);
    expect(group.name).toBe("Coldcut");
  });

  it("never splits spellings with the same normalized form", () => {
    const group = groupSharedMbid([
      row("r1", "i1", "The Beatles", 2),
      row("r2", "i1", "Beatles", 1),
    ]);
    // Both normalize to "beatles": one norm in one instance -> no split.
    expect(group.demoted).toEqual([]);
    expect(group.name).toBe("The Beatles");
    expect(group.primary).toHaveLength(2);
  });

  it("takes the image from a row that has one when the display-name row has none", () => {
    const group = groupSharedMbid([
      row("r1", "i1", "The Beatles", 3, null, null),
      row("r2", "i1", "BEATLES ", 1, null, "img-2"),
    ]);
    expect(group.name).toBe("The Beatles");
    expect(group.imageRow.id).toBe("r2");
    expect(group.imageRow.image_url).toBe("img-2");
  });
});