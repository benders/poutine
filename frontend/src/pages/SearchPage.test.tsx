import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { SearchPage } from "./SearchPage";
import { SubsonicError } from "@/lib/subsonic";
import type {
  SubsonicAlbum,
  SubsonicArtist,
  SubsonicSearchResults,
  SubsonicSong,
} from "@/lib/subsonic";

vi.mock("@/lib/subsonic", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/subsonic")>("@/lib/subsonic");
  return {
    ...actual,
    search3: vi.fn(),
    artUrl: (id: string, size?: number) =>
      `/art/${id}${size ? `?size=${size}` : ""}`,
  };
});

import { search3 } from "@/lib/subsonic";

function BackButton() {
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>Back</button>;
}

function renderAt(url: string) {
  const qc = new QueryClient({
    // As in main.tsx: Back inside the stale window must not refetch.
    defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/search" element={<SearchPage />} />
          <Route path="*" element={<BackButton />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function album(overrides: Partial<SubsonicAlbum> = {}): SubsonicAlbum {
  return { id: "al1", name: "Kid A", artist: "Radiohead", artistId: "ar1", songCount: 11, ...overrides };
}

function artist(overrides: Partial<SubsonicArtist> = {}): SubsonicArtist {
  return { id: "ar1", name: "Radiohead", albumCount: 9, ...overrides };
}

function song(overrides: Partial<SubsonicSong> = {}): SubsonicSong {
  return {
    id: "t1",
    title: "Idioteque",
    album: "Kid A",
    albumId: "al1",
    artist: "Radiohead",
    artistId: "ar1",
    durationMs: 309_000,
    ...overrides,
  };
}

const albums = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => album({ id: `al${from + i}`, name: `Album ${from + i}` }));

const EMPTY: SubsonicSearchResults = { artists: [], albums: [], songs: [] };

beforeEach(() => {
  vi.mocked(search3).mockReset();
});

describe("SearchPage cover art (#211)", () => {
  it("renders thumbnails for albums and artists that have one", async () => {
    vi.mocked(search3).mockResolvedValue({
      ...EMPTY,
      albums: [album({ coverArt: "al1" })],
      artists: [artist({ coverArt: "ar1" })],
    });
    renderAt("/search?q=kid");

    expect(await screen.findByRole("img", { name: "Kid A" })).toHaveAttribute("src", "/art/al1?size=80");
    expect(screen.getByRole("img", { name: "Radiohead" })).toHaveAttribute("src", "/art/ar1?size=80");
  });

  it("falls back to placeholders without cover art", async () => {
    vi.mocked(search3).mockResolvedValue({ ...EMPTY, albums: [album()], artists: [artist()] });
    renderAt("/search?q=kid");

    expect(await screen.findByText("Kid A")).toBeInTheDocument();
    expect(screen.queryByRole("img")).toBeNull();
  });
});

describe("SearchPage results (#326)", () => {
  it("does not search without a query", () => {
    renderAt("/search");
    expect(screen.getByRole("heading", { name: "Search" })).toBeInTheDocument();
    expect(search3).not.toHaveBeenCalled();
  });

  it("searches for the URL's query and links every result to its page", async () => {
    vi.mocked(search3).mockResolvedValue({ artists: [artist()], albums: [album()], songs: [song()] });
    renderAt("/search?q=radiohead");

    expect(await screen.findByRole("link", { name: /9 albums/ })).toHaveAttribute("href", "/artists/ar1");
    expect(vi.mocked(search3).mock.calls[0][0]).toBe("radiohead");
    expect(screen.getByRole("link", { name: "Kid A Radiohead" })).toHaveAttribute("href", "/albums/al1");
    expect(screen.getByRole("link", { name: "Idioteque" })).toHaveAttribute("href", "/albums/al1");
    expect(screen.getByRole("button", { name: "Play Idioteque" })).toBeInTheDocument();
  });

  it("offers 'Show all' only for a type with more than the overview shows", async () => {
    vi.mocked(search3).mockResolvedValue({ ...EMPTY, albums: albums(11), songs: [song()] });
    renderAt("/search?q=al");

    expect(await screen.findByRole("link", { name: "Show all albums" })).toHaveAttribute(
      "href",
      "/search?q=al&type=albums",
    );
    expect(screen.queryByText("Album 10")).toBeNull();
    expect(screen.queryByRole("link", { name: "Show all tracks" })).toBeNull();
  });

  it("marks the current type and keeps the query in the others", async () => {
    vi.mocked(search3).mockResolvedValue({ ...EMPTY, albums: [album()] });
    renderAt("/search?q=kid&type=albums");

    const tabs = within(screen.getByRole("navigation", { name: "Result type" }));
    expect(tabs.getByRole("link", { name: "Albums" })).toHaveAttribute("aria-current", "page");
    expect(tabs.getByRole("link", { name: "All" })).toHaveAttribute("href", "/search?q=kid");
    expect(await screen.findByText("Kid A")).toBeInTheDocument();
  });

  it("appends the next page and stops offering more at the end", async () => {
    vi.mocked(search3)
      .mockResolvedValueOnce({ ...EMPTY, albums: albums(51) })
      .mockResolvedValueOnce({ ...EMPTY, albums: albums(3, 50) });
    renderAt("/search?q=al&type=albums");

    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Album 52")).toBeInTheDocument();
    expect(screen.getAllByText(/^Album \d+$/)).toHaveLength(53);
    expect(vi.mocked(search3).mock.calls[1][1]).toEqual({ albums: { count: 51, offset: 50 } });
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("shows the listing again on Back, without refetching", async () => {
    vi.mocked(search3).mockResolvedValue({ ...EMPTY, albums: [album()] });
    renderAt("/search?q=kid");

    fireEvent.click(await screen.findByText("Kid A"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("Kid A")).toBeInTheDocument();
    expect(search3).toHaveBeenCalledTimes(1);
  });

  it("moves between results with the arrow keys", async () => {
    vi.mocked(search3).mockResolvedValue({ ...EMPTY, albums: albums(2) });
    renderAt("/search?q=al");
    const first = await screen.findByRole("link", { name: /Album 0/ });
    const second = screen.getByRole("link", { name: /Album 1/ });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(second).toHaveFocus();
    fireEvent.keyDown(second, { key: "ArrowUp" });
    expect(first).toHaveFocus();
  });

  it("keeps the results and offers a retry when a later page fails", async () => {
    vi.mocked(search3)
      .mockResolvedValueOnce({ ...EMPTY, albums: albums(51) })
      .mockRejectedValueOnce(new SubsonicError("Offline", 0))
      .mockResolvedValueOnce({ ...EMPTY, albums: albums(1, 50) });
    renderAt("/search?q=al&type=albums");
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Offline");
    expect(screen.getByText("Album 0")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Album 50")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("can retry a failed search", async () => {
    vi.mocked(search3)
      .mockRejectedValueOnce(new SubsonicError("Offline", 0))
      .mockResolvedValueOnce({ ...EMPTY, albums: [album()] });
    renderAt("/search?q=kid");
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Kid A")).toBeInTheDocument();
  });

  it("announces when nothing matches", async () => {
    vi.mocked(search3).mockResolvedValue(EMPTY);
    renderAt("/search?q=zzz");

    expect(await screen.findByText("No results for “zzz”.")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("No results for “zzz”");
  });

  it("surfaces an error instead of 'no results'", async () => {
    vi.mocked(search3).mockRejectedValue(new SubsonicError("Database is locked", 0));
    renderAt("/search?q=kid");

    expect(await screen.findByRole("alert")).toHaveTextContent("Database is locked");
    expect(screen.queryByText(/No results/)).toBeNull();
  });
});
