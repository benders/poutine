/**
 * `/search?q=…&type=…` is the single source of truth for search (#326): the
 * box in the top bar writes it, the results page reads it, and the browser's
 * Back button restores it.
 */
export const SEARCH_TYPES = ["all", "artists", "albums", "tracks"] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];

export function parseSearch(params: URLSearchParams): {
  q: string;
  type: SearchType;
} {
  const type = params.get("type");
  return {
    q: (params.get("q") ?? "").trim(),
    type: SEARCH_TYPES.find((t) => t === type) ?? "all",
  };
}

export function searchPath(q: string, type: SearchType = "all"): string {
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (type !== "all") params.set("type", type);
  const qs = params.toString();
  return qs ? `/search?${qs}` : "/search";
}
