import { normalizeName } from "./normalize.js";

export interface ArtistRow {
  id: string;
  instance_id: string;
  name: string;
  musicbrainz_id: string | null;
  album_count: number;
  image_url: string | null;
}

export interface SharedMbidGroup {
  /** Rows that make up the artist that owns the MBID. Never empty. */
  primary: ArtistRow[];
  /** Name to show for the primary artist. */
  name: string;
  /** Row to take the image from. */
  imageRow: ArtistRow;
  /** Distinct artists tagged with the same MBID. Treat as if untagged. */
  demoted: ArtistRow[];
}

interface Tally {
  key: string;
  label: string;
  albums: number;
}

// Most albums first, then shortest label, then lexical (never localeCompare:
// the order must not depend on the machine's locale).
function byRank(a: Tally, b: Tally): number {
  if (a.albums !== b.albums) return b.albums - a.albums;
  if (a.label.length !== b.label.length) return a.label.length - b.label.length;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function displayName(rows: ArtistRow[]): string {
  const spellings = new Map<string, Tally>();
  for (const row of rows) {
    const t = spellings.get(row.name) ?? { key: row.name, label: row.name, albums: 0 };
    t.albums += row.album_count;
    spellings.set(row.name, t);
  }
  return [...spellings.values()].sort(byRank)[0].label;
}

/**
 * Decide which of the artist rows sharing one MBID are the same artist (#353).
 *
 * One instance listing several names under an MBID means distinct artists
 * (a collaboration tagged with one member's ID), so they are split. Names
 * that differ only between instances are spelling variants or a peer's bad
 * tag, and stay merged.
 */
export function groupSharedMbid(rows: ArtistRow[]): SharedMbidGroup {
  const byNorm = new Map<string, ArtistRow[]>();
  const normsByInstance = new Map<string, Set<string>>();
  for (const row of rows) {
    const norm = normalizeName(row.name);
    byNorm.set(norm, [...(byNorm.get(norm) ?? []), row]);
    const norms = normsByInstance.get(row.instance_id) ?? new Set<string>();
    norms.add(norm);
    normsByInstance.set(row.instance_id, norms);
  }

  const splitNorms = new Set<string>();
  for (const norms of normsByInstance.values()) {
    if (norms.size > 1) for (const norm of norms) splitNorms.add(norm);
  }

  const ranked = [...byNorm]
    .map(([norm, group]) => ({
      key: norm,
      label: displayName(group),
      albums: group.reduce((sum, row) => sum + row.album_count, 0),
    }))
    .sort(byRank);
  const { key: primaryNorm, label: name } = ranked[0];

  const primary: ArtistRow[] = [];
  const demoted: ArtistRow[] = [];
  for (const [norm, group] of byNorm) {
    (norm !== primaryNorm && splitNorms.has(norm) ? demoted : primary).push(...group);
  }

  const named = byNorm.get(primaryNorm)!;
  const imageRow =
    named.find((row) => row.name === name && row.image_url) ??
    named.find((row) => row.image_url) ??
    primary.find((row) => row.image_url) ??
    named[0];

  return { primary, name, imageRow, demoted };
}
