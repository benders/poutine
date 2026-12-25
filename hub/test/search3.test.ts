import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/server.js";
import { setPassword } from "../src/auth/passwords.js";
import { normalizeName } from "../src/library/normalize.js";

// search3 matching, ranking and paging (#326). ID, MBID and share-ID lookups
// are covered in subsonic-routes.test.ts.

let app: FastifyInstance;
let seq = 0;

function artist(name: string): string {
  const id = `artist-${++seq}`;
  app.db
    .prepare("INSERT INTO unified_artists (id, name, name_normalized) VALUES (?, ?, ?)")
    .run(id, name, normalizeName(name));
  return id;
}

function album(artistId: string, name: string, tracks: string[] = []): string {
  const id = `album-${++seq}`;
  app.db
    .prepare(
      "INSERT INTO unified_release_groups (id, name, name_normalized, artist_id) VALUES (?, ?, ?, ?)",
    )
    .run(id, name, normalizeName(name), artistId);
  app.db
    .prepare("INSERT INTO unified_releases (id, release_group_id, name) VALUES (?, ?, ?)")
    .run(`release-${id}`, id, name);
  for (const title of tracks) {
    app.db
      .prepare(
        "INSERT INTO unified_tracks (id, title, title_normalized, release_id, artist_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(`track-${++seq}`, title, normalizeName(title), `release-${id}`, artistId);
  }
  return id;
}

interface Named {
  id: string;
  name: string;
  title: string;
  albumCount: number;
  songCount: number;
}

async function search(query: string, extra: Record<string, string> = {}) {
  const res = await app.inject({
    method: "GET",
    url: "/rest/search3",
    query: { u: "tester", p: "secret", f: "json", query, ...extra },
  });
  const body = res.json()["subsonic-response"];
  expect(body.status).toBe("ok");
  const r = body.searchResult3 as Record<"artist" | "album" | "song", Named[] | undefined>;
  return {
    raw: { artists: r.artist ?? [], albums: r.album ?? [], songs: r.song ?? [] },
    artists: (r.artist ?? []).map((a) => a.name),
    albums: (r.album ?? []).map((a) => a.name),
    songs: (r.song ?? []).map((s) => s.title),
  };
}

beforeEach(async () => {
  app = await buildApp({ databasePath: ":memory:", jwtSecret: "test-secret" });
  await app.ready();
  app.db
    .prepare("INSERT INTO users (id, username, password_enc, is_admin) VALUES (?, ?, ?, 1)")
    .run("user-1", "tester", setPassword("secret", app.passwordKey));
});

afterEach(async () => {
  await app.close();
});

describe("search3 matching", () => {
  beforeEach(() => {
    album(artist("Radiohead"), "Kid A", ["Idioteque", "The National Anthem"]);
    album(artist("The Beatles"), "Abbey Road", ["Something"]);
    album(artist("!!!"), "Louden Up Now", ["Pardon My Freedom"]);
  });

  it("combines words from the name and the artist, in any order", async () => {
    expect((await search("radiohead kid a")).albums).toEqual(["Kid A"]);
    expect((await search("kid radiohead")).albums).toEqual(["Kid A"]);
  });

  it("matches songs by artist and album words", async () => {
    expect((await search("idioteque radiohead")).songs).toEqual(["Idioteque"]);
    expect((await search("kid a anthem")).songs).toEqual(["The National Anthem"]);
  });

  it("requires every word", async () => {
    const r = await search("radiohead kid zzz");
    expect([...r.artists, ...r.albums, ...r.songs]).toEqual([]);
  });

  it("ignores an interior 'the', which stored names have stripped", async () => {
    expect((await search("abbey road the beatles")).albums).toEqual(["Abbey Road"]);
  });

  it("does not match everything for a query that normalizes to nothing", async () => {
    const r = await search("!!!");
    expect(r.artists).toEqual(["!!!"]);
    expect(r.albums).toEqual([]);
    expect(r.songs).toEqual([]);
    expect((await search("the")).artists).toEqual(["The Beatles"]);
  });

  it("treats % and _ as ordinary characters", async () => {
    expect((await search("%")).artists).toEqual([]);
    expect((await search("_")).artists).toEqual([]);
  });

  it.each(["", '""', "*"])("lists the whole library for the query %j", async (query) => {
    const r = await search(query);
    expect(r.artists).toHaveLength(3);
    expect(r.albums).toEqual(["Abbey Road", "Kid A", "Louden Up Now"]);
    expect(r.songs).toHaveLength(4);
  });

  it("reports album and song counts", async () => {
    const r = await search("radiohead");
    expect(r.raw.artists[0].albumCount).toBe(1);
    expect(r.raw.albums[0].songCount).toBe(2);
  });

  it("survives a very long query", async () => {
    const r = await search(Array.from({ length: 300 }, (_, i) => `word${i}`).join(" "));
    expect(r.albums).toEqual([]);
  });
});

describe("search3 ranking and paging", () => {
  it("ranks exact, prefix, word start, infix, scattered words, then artist matches", async () => {
    const a = artist("Someone");
    for (const name of ["Moonblue Era", "Aqua Blue Era", "Blue Era Two", "Blue Era", "A Blue Old Era"]) {
      album(a, name);
    }
    album(artist("Blue Era Band"), "Aaa");
    expect((await search("blue era")).albums).toEqual([
      "Blue Era",
      "Blue Era Two",
      "Aqua Blue Era",
      "Moonblue Era",
      "A Blue Old Era",
      "Aaa",
    ]);
  });

  it("ranks an exact match first even when a page is smaller than the matches", async () => {
    for (let i = 0; i < 30; i++) artist(`Air ${i}`);
    artist("Air");
    expect((await search("air", { artistCount: "1" })).artists).toEqual(["Air"]);
  });

  it("pages through equal names without repeats or gaps", async () => {
    const a = artist("Various");
    const ids = Array.from({ length: 7 }, () => `al${album(a, "Greatest Hits")}`);
    const seen: string[] = [];
    for (let offset = 0; offset < 9; offset += 3) {
      const r = await search("hits", { albumCount: "3", albumOffset: String(offset) });
      seen.push(...r.raw.albums.map((x) => x.id));
    }
    expect(seen.toSorted()).toEqual(ids.toSorted());
  });

  it("returns nothing for a type whose count is 0", async () => {
    album(artist("Air"), "Air", ["Air"]);
    const r = await search("air", { artistCount: "0", songCount: "0" });
    expect(r.artists).toEqual([]);
    expect(r.albums).toEqual(["Air"]);
    expect(r.songs).toEqual([]);
  });
});
