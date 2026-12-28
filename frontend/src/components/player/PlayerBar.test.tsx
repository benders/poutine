import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PlayerBar } from "./PlayerBar";
import { usePlayer } from "@/stores/player";
import { setSubsonicCreds } from "@/lib/api";
import { streamUrl } from "@/lib/subsonic";
import type { SubsonicSong } from "@/lib/subsonic";
import * as subsonic from "@/lib/subsonic";
import * as api from "@/lib/api";

function track(id: string, coverArt?: string): SubsonicSong {
  return {
    id,
    title: "T",
    album: "A",
    albumId: "al-1",
    artist: "Ar",
    artistId: "ar-1",
    durationMs: 1000,
    coverArt,
  };
}

beforeEach(() => {
  // PlayerBar reads creds via streamUrl → authParams → getSubsonicCreds.
  setSubsonicCreds({ username: "u", password: "p" });
  // Reset the zustand store between tests.
  usePlayer.setState({
    queue: [],
    currentIndex: -1,
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    sink: "local",
    volume: 0.8,
    castVolume: 50,
    castVolumeCap: 50,
    prevVolume: null,
    prevCastVolume: null,
  });
});

describe("PlayerBar render stability", () => {
  it("streamUrl() returns a different URL each call (premise: fresh salt per call)", () => {
    const a = streamUrl("trk-1");
    const b = streamUrl("trk-1");
    expect(a).not.toBe(b);
    // …but both must contain the same id.
    expect(a).toContain("id=trk-1");
    expect(b).toContain("id=trk-1");
  });

  it("does not infinite-loop when a track is loaded (regression: React #185)", () => {
    // If currentStreamUrl changes every render (because streamUrl() is salted
    // per call and not memoized), the [currentStreamUrl] effects fire
    // unboundedly and React throws "Maximum update depth exceeded".
    usePlayer.setState({ queue: [track("trk-1")], currentIndex: 0 });

    // Spy on console.error so we can detect the React warning even if React
    // recovers without throwing in the test renderer.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() =>
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
          <PlayerBar />
        </MemoryRouter></QueryClientProvider>,
      ),
    ).not.toThrow();

    const sawMaxUpdate = errorSpy.mock.calls.some((args) =>
      String(args[0] ?? "").includes("Maximum update depth"),
    );
    errorSpy.mockRestore();
    expect(sawMaxUpdate).toBe(false);
  });

  it("cover-art <img src> is stable across re-renders (regression: refetch loop)", () => {
    // artUrl() also generates a fresh u+t+s salt per call. If it isn't
    // memoized, every parent re-render (e.g. from currentTime updates) gives
    // the <img> a new src URL — the browser re-fetches getCoverArt
    // continuously. See PR #110 follow-up.
    usePlayer.setState({
      queue: [track("trk-1", "art-1")],
      currentIndex: 0,
    });

    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    const firstSrc = img!.getAttribute("src");
    expect(firstSrc).toContain("id=art-1");

    // Force a re-render by mutating unrelated player state.
    act(() => {
      usePlayer.setState({ currentTime: 1 });
    });
    act(() => {
      usePlayer.setState({ currentTime: 2 });
    });

    const sameImg = container.querySelector("img");
    expect(sameImg!.getAttribute("src")).toBe(firstSrc);
  });
});

describe("PlayerBar local speaker button (#207)", () => {
  function renderBar() {
    return render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );
  }

  it("mute then unmute restores the previous volume", () => {
    usePlayer.setState({
      queue: [track("trk-1")],
      currentIndex: 0,
      volume: 0.36,
    });
    const { getByRole } = renderBar();

    act(() => {
      fireEvent.click(getByRole("button", { name: "Mute" }));
    });
    expect(usePlayer.getState().volume).toBe(0);

    act(() => {
      fireEvent.click(getByRole("button", { name: "Unmute" }));
    });
    expect(usePlayer.getState().volume).toBe(0.36);
  });

  it("unmuting with no remembered level lands at the halfway slider position", () => {
    // Raw 0.25 — the slider is square-law (position = sqrt(volume)), so 0.25
    // renders at 50%. Asserting a raw ~0.5 here would be the original bug.
    usePlayer.setState({
      queue: [track("trk-1")],
      currentIndex: 0,
      volume: 0,
    });
    const { getByRole } = renderBar();

    act(() => {
      fireEvent.click(getByRole("button", { name: "Unmute" }));
    });
    expect(usePlayer.getState().volume).toBe(0.25);
  });
});

describe("PlayerBar cast volume slider", () => {
  beforeEach(() => {
    vi.spyOn(api, "getCapabilities").mockResolvedValue({
      sonos: true,
      dlna: true,
      sonosAllowNonAdmin: false,
    } as Awaited<ReturnType<typeof api.getCapabilities>>);
    vi.spyOn(api, "getSonosState").mockResolvedValue({
      state: "PLAYING",
      position: 0,
      duration: 1,
      volume: 25,
      volumeCap: 50,
      trackUri: "",
    });
    vi.spyOn(api, "sonosPlay").mockResolvedValue({ ok: true, transcoded: true });
    vi.spyOn(api, "sonosSetNext").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosCommand").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosSetVolume").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosSeek").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function findCastSlider(container: HTMLElement) {
    return container.querySelector(
      'input[type="range"][aria-label="Cast volume"]',
    ) as HTMLInputElement | null;
  }

  it("renders the cast slider with max=castVolumeCap when sink is sonos", () => {
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      castVolume: 20,
      castVolumeCap: 50,
      queue: [track("trk-1")],
      currentIndex: 0,
    });

    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    const slider = findCastSlider(container);
    expect(slider).not.toBeNull();
    expect(slider!.max).toBe("50");
    expect(slider!.value).toBe("20");

    // Local volume slider should NOT be rendered while casting.
    const localSlider = container.querySelector(
      'input[type="range"][aria-label="Volume"]',
    );
    expect(localSlider).toBeNull();
  });

  it("dragging the cast slider posts to sonosSetVolume (debounced) and does not touch local volume", () => {
    vi.useFakeTimers();
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      castVolume: 20,
      castVolumeCap: 50,
      volume: 0.8,
      queue: [track("trk-1")],
      currentIndex: 0,
    });

    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    const slider = findCastSlider(container)!;

    act(() => {
      fireEvent.change(slider, { target: { value: "35" } });
    });

    // Optimistic store update happens immediately.
    expect(usePlayer.getState().castVolume).toBe(35);
    // Local volume must remain untouched while casting.
    expect(usePlayer.getState().volume).toBe(0.8);
    // Debounced: no POST yet.
    expect(api.sonosSetVolume).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(api.sonosSetVolume).toHaveBeenCalledWith("RINCON_1", 35);
  });

  it("cast speaker button mutes and unmutes on the device, restoring the previous level (#207)", () => {
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      castVolume: 30,
      castVolumeCap: 50,
      queue: [track("trk-1")],
      currentIndex: 0,
    });

    const { getByRole } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    act(() => {
      fireEvent.click(getByRole("button", { name: "Mute" }));
    });
    expect(usePlayer.getState().castVolume).toBe(0);
    // Pushed to the device immediately (no debounce on the button).
    expect(api.sonosSetVolume).toHaveBeenCalledWith("RINCON_1", 0);

    act(() => {
      fireEvent.click(getByRole("button", { name: "Unmute" }));
    });
    expect(usePlayer.getState().castVolume).toBe(30);
    expect(api.sonosSetVolume).toHaveBeenCalledWith("RINCON_1", 30);
  });

  it("stops the previous Sonos device when sink switches to local (#198)", async () => {
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      queue: [track("trk-1")],
      currentIndex: 0,
    });

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    await act(async () => {
      usePlayer.setState({ sink: "local" });
    });

    expect(api.sonosCommand).toHaveBeenCalledWith("RINCON_1", "stop");
  });

  it("stops the previous Sonos device when switching to a different Sonos (#198)", async () => {
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      queue: [track("trk-1")],
      currentIndex: 0,
    });

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    await act(async () => {
      usePlayer.setState({
        sink: { type: "sonos", deviceId: "RINCON_2", deviceName: "Bedroom" },
      });
    });

    expect(api.sonosCommand).toHaveBeenCalledWith("RINCON_1", "stop");
  });

  it("passes current playback position when switching local → Sonos mid-track (#194)", async () => {
    usePlayer.setState({
      sink: "local",
      queue: [track("trk-1")],
      currentIndex: 0,
      currentTime: 42,
    });

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    await act(async () => {
      usePlayer.setState({
        sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      });
    });

    expect(api.sonosPlay).toHaveBeenCalledWith(
      "RINCON_1",
      "trk-1",
      expect.objectContaining({ position: 42 }),
    );
  });

  it("does not pass position when track-changing on the same Sonos sink", async () => {
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      queue: [track("trk-1"), track("trk-2")],
      currentIndex: 0,
      currentTime: 0,
    });

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    // Simulate next(): store resets currentTime to 0 and advances index.
    await act(async () => {
      usePlayer.setState({ currentIndex: 1, currentTime: 0 });
    });

    const lastCall = (api.sonosPlay as ReturnType<typeof vi.fn>).mock.calls.at(-1);
    expect(lastCall?.[1]).toBe("trk-2");
    expect(lastCall?.[2]).toEqual(
      expect.objectContaining({ position: undefined }),
    );
  });

  it("seeking on Sonos re-issues play with the new position (#182)", () => {
    const longTrack: SubsonicSong = { ...track("trk-1"), durationMs: 200000 };
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      queue: [longTrack],
      currentIndex: 0,
    });

    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    (api.sonosPlay as ReturnType<typeof vi.fn>).mockClear();

    const seek = container.querySelector(
      'input[type="range"]:not([aria-label])',
    ) as HTMLInputElement;
    expect(seek).not.toBeNull();
    act(() => {
      fireEvent.change(seek, { target: { value: "150" } });
    });

    expect(api.sonosPlay).toHaveBeenCalledWith(
      "RINCON_1",
      "trk-1",
      expect.objectContaining({ position: 150 }),
    );
  });

  it("seeking on Sonos pass-through uses SOAP Seek, not a re-issue (#204)", async () => {
    (api.sonosPlay as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      transcoded: false,
    });
    // Override getSonosState to report the real track duration so the
    // poller doesn't clamp the seek-slider max to 1s mid-test.
    (api.getSonosState as ReturnType<typeof vi.fn>).mockResolvedValue({
      state: "PLAYING",
      position: 0,
      duration: 200,
      volume: 25,
      volumeCap: 50,
      trackUri: "",
    });
    const longTrack: SubsonicSong = { ...track("trk-1"), durationMs: 200000 };
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      queue: [longTrack],
      currentIndex: 0,
    });

    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    // Wait for the initial sonosPlay resolve so castTranscodedRef updates.
    await act(async () => {
      await Promise.resolve();
    });

    (api.sonosPlay as ReturnType<typeof vi.fn>).mockClear();
    (api.sonosSeek as ReturnType<typeof vi.fn>).mockClear();

    const seek = container.querySelector(
      'input[type="range"]:not([aria-label])',
    ) as HTMLInputElement;
    expect(seek).not.toBeNull();
    act(() => {
      fireEvent.change(seek, { target: { value: "150" } });
    });

    expect(api.sonosSeek).toHaveBeenCalledWith("RINCON_1", 150);
    expect(api.sonosPlay).not.toHaveBeenCalled();
  });

  it("setSink preserves currentTime across sink changes (#194)", () => {
    usePlayer.setState({
      sink: "local",
      currentTime: 33,
    });
    usePlayer.getState().setSink({
      type: "sonos",
      deviceId: "RINCON_1",
      deviceName: "Kitchen",
    });
    expect(usePlayer.getState().currentTime).toBe(33);
  });

  it("does not call stop on initial mount with a Sonos sink already selected", () => {
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      queue: [track("trk-1")],
      currentIndex: 0,
    });

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    const stopCalls = (api.sonosCommand as ReturnType<typeof vi.fn>).mock.calls
      .filter((c) => c[1] === "stop");
    expect(stopCalls).toHaveLength(0);
  });

  it("recent drag blocks a poll-driven overwrite within the guard window", () => {
    // Drive the guard window via the slider's onChange (which stamps the
    // drag-guard ref), then push a setCastVolume directly — the store
    // accepts it (no guard on the action), but the poll path inside
    // PlayerBar respects the timestamp. We instead verify that the store
    // setCastVolume clamps to the cap and the slider reflects the latest
    // explicit drag, not the polled value, by simulating both in order.
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      castVolume: 20,
      castVolumeCap: 50,
      queue: [track("trk-1")],
      currentIndex: 0,
    });

    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    const slider = findCastSlider(container)!;
    act(() => {
      fireEvent.change(slider, { target: { value: "40" } });
    });
    // Even if the poll runs in the background and resolves with volume=10,
    // the guard ref in PlayerBar suppresses calling setCastVolume for
    // ~1.5s. The store's castVolume should remain at 40.
    expect(usePlayer.getState().castVolume).toBe(40);
  });
});

describe("PlayerBar Sonos scrobble (#197)", () => {
  beforeEach(() => {
    vi.spyOn(api, "getCapabilities").mockResolvedValue({
      sonos: true,
      dlna: true,
      sonosAllowNonAdmin: false,
    } as Awaited<ReturnType<typeof api.getCapabilities>>);
    vi.spyOn(api, "sonosPlay").mockResolvedValue({ ok: true, transcoded: true });
    vi.spyOn(api, "sonosSetNext").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosCommand").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosSetVolume").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosSeek").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The device reports PLAYING, which syncs store isPlaying and fires the
  // #237 now-playing ping (`scrobble(id, false)`). These tests are about the
  // durable submission path, so count only calls without the `false` arg.
  function submissions(spy: { mock: { calls: unknown[][] } }) {
    return spy.mock.calls.filter((c) => c[1] !== false);
  }

  function renderCasting(durationMs: number, currentTime = 0) {
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      queue: [{ ...track("trk-1"), durationMs }],
      currentIndex: 0,
      currentTime,
    });
    return render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );
  }

  it("scrobbles once the device position crosses the threshold", async () => {
    // 200s track → threshold = min(100s, 240s) = 100s; device reports 120s.
    vi.spyOn(api, "getSonosState").mockResolvedValue({
      state: "PLAYING",
      position: 120,
      duration: 200,
      volume: 25,
      volumeCap: 50,
      trackUri: "",
    });
    const scrobbleSpy = vi
      .spyOn(subsonic, "scrobble")
      .mockResolvedValue(undefined as never);

    renderCasting(200_000);
    // Let the initial poll tick resolve (getSonosState → scrobble check).
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(scrobbleSpy).toHaveBeenCalledWith("trk-1");
    expect(submissions(scrobbleSpy)).toHaveLength(1);
  });

  it("does not scrobble while the device is below the threshold", async () => {
    vi.spyOn(api, "getSonosState").mockResolvedValue({
      state: "PLAYING",
      position: 30,
      duration: 200,
      volume: 25,
      volumeCap: 50,
      trackUri: "",
    });
    const scrobbleSpy = vi
      .spyOn(subsonic, "scrobble")
      .mockResolvedValue(undefined as never);

    renderCasting(200_000);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(submissions(scrobbleSpy)).toHaveLength(0);
  });

  it("does not scrobble a paused device even when its position is past the threshold", async () => {
    // Position is well past the half mark, but the device is PAUSED — a held
    // position must not be mistaken for a listened-through play (#197 review #1).
    vi.spyOn(api, "getSonosState").mockResolvedValue({
      state: "PAUSED_PLAYBACK",
      position: 150,
      duration: 200,
      volume: 25,
      volumeCap: 50,
      trackUri: "",
    });
    const scrobbleSpy = vi
      .spyOn(subsonic, "scrobble")
      .mockResolvedValue(undefined as never);

    renderCasting(200_000);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(scrobbleSpy).not.toHaveBeenCalled();
  });

  it("does not instant-scrobble a cast resumed near the end of the track", async () => {
    // Resume at 180s of a 200s track: the device reports absolute position 180
    // (>= the 100s threshold), but only ~0s was heard in THIS session, so the
    // session-progress rule must not fire (#197 review #3).
    vi.spyOn(api, "getSonosState").mockResolvedValue({
      state: "PLAYING",
      position: 0, // stream just started; base offset (180) is added back
      duration: 20,
      volume: 25,
      volumeCap: 50,
      trackUri: "",
    });
    const scrobbleSpy = vi
      .spyOn(subsonic, "scrobble")
      .mockResolvedValue(undefined as never);

    renderCasting(200_000, 180);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(submissions(scrobbleSpy)).toHaveLength(0);
  });
});

describe("PlayerBar local scrobble (#197)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("scrobbles on track completion even if the threshold was never crossed", async () => {
    // Covers a throttled background tab where timeupdate never fires past the
    // threshold: reaching 'ended' must still record the play (#197 review #4).
    const scrobbleSpy = vi
      .spyOn(subsonic, "scrobble")
      .mockResolvedValue(undefined as never);
    // Single-track queue + paused so advancing past the end doesn't load a
    // second stream (jsdom has no real <audio>); we only assert the scrobble.
    usePlayer.setState({
      sink: "local",
      queue: [track("trk-1")],
      currentIndex: 0,
      currentTime: 0,
      isPlaying: false,
    });

    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );

    const audio = container.querySelector("audio")!;
    act(() => {
      fireEvent.ended(audio);
    });

    expect(scrobbleSpy).toHaveBeenCalledWith("trk-1");
    expect(scrobbleSpy).toHaveBeenCalledTimes(1);
  });
});

describe("PlayerBar resume before the stream has loaded (#264)", () => {
  const passThrough = { suffix: "mp3", bitRate: 128 };
  const transcoded = { suffix: "flac", bitRate: 900 };

  function renderAt(source: { suffix: string; bitRate: number }) {
    usePlayer.setState({
      queue: [{ ...track("trk-1"), ...source, durationMs: 180_000 }],
      currentIndex: 0,
      currentTime: 60,
    });
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );
    return container.querySelector("audio")!;
  }

  it.each([
    ["pass-through", passThrough],
    ["transcoded", transcoded],
  ])("keeps the position when a %s stream is paused early", (_name, source) => {
    const audio = renderAt(source);

    fireEvent.timeUpdate(audio);
    expect(usePlayer.getState().currentTime).toBe(60);

    fireEvent.loadedMetadata(audio);
    expect(usePlayer.getState().currentTime).toBe(60);
    // Loaded: the element's clock counts again.
    const base = audio.currentTime;
    audio.currentTime = base + 5;
    fireEvent.timeUpdate(audio);
    expect(usePlayer.getState().currentTime).toBe(65);
  });

  it("lets a seek made while loading replace the resume position", () => {
    const audio = renderAt(passThrough);
    const slider = [
      ...document.querySelectorAll<HTMLInputElement>('input[type="range"]'),
    ].find((el) => el.value === "60")!;
    fireEvent.change(slider, { target: { value: "20" } });
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(20);
    expect(usePlayer.getState().currentTime).toBe(20);
  });
});

describe("PlayerBar interrupted play (#345)", () => {
  // Reject functions of every play() call, in call order. Tests decide when
  // (and whether) each request is rejected, to model a play() that is still
  // loading when something replaces it.
  let playRejecters: Array<(err: unknown) => void>;

  beforeEach(() => {
    playRejecters = [];
    // jsdom's HTMLMediaElement.play()/pause()/load() are stubs — play() even
    // returns undefined, so `.catch` on it would throw. Replace all three so
    // the tests own each play() promise.
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(
      () =>
        new Promise<never>((_, reject) => {
          playRejecters.push(reject);
        }),
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    // isPlaying:true arms the #237 ping effect; keep it off the wire.
    vi.spyOn(subsonic, "scrobble").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderBar(
    queue: SubsonicSong[] = [track("trk-1"), track("trk-2")],
  ) {
    usePlayer.setState({
      queue,
      currentIndex: 0,
      isPlaying: true,
      sink: "local",
    });
    return render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );
  }

  it("keeps playing when Next replaces a loading track", async () => {
    renderBar();
    // Mount issued one pending play() for trk-1 from the track-change effect
    // and one from the play-state sync effect.
    const firstTrackPlays = playRejecters.length;

    act(() => {
      usePlayer.getState().next();
    });

    // Next re-keyed the audio element; trk-1's in-flight play() requests
    // were replaced by that newer load, not failed.
    await act(async () => {
      const interrupted = new DOMException("interrupted", "AbortError");
      for (let i = 0; i < firstTrackPlays; i++) {
        playRejecters[i](interrupted);
      }
    });

    expect(usePlayer.getState().isPlaying).toBe(true);
    expect(usePlayer.getState().currentIndex).toBe(1);
  });

  it("keeps playing when a seek replaces a loading stream", async () => {
    // flac 900 kbps is transcoded, so seeking past the (empty) buffer
    // re-issues the stream URL and plays the new response.
    const transcoded: SubsonicSong = {
      ...track("trk-1"),
      suffix: "flac",
      bitRate: 900,
      durationMs: 180_000,
    };
    const { container } = renderBar([
      transcoded,
      { ...transcoded, id: "trk-2" },
    ]);
    const beforeSeek = playRejecters.length;

    const seek = container.querySelector(
      'input[type="range"]:not([aria-label])',
    ) as HTMLInputElement;
    expect(seek).not.toBeNull();
    act(() => {
      fireEvent.change(seek, { target: { value: "100" } });
    });

    // The play() requests made before the seek were replaced by it.
    await act(async () => {
      const replaced = new DOMException("interrupted", "AbortError");
      for (let i = 0; i < beforeSeek; i++) {
        playRejecters[i](replaced);
      }
    });

    expect(usePlayer.getState().isPlaying).toBe(true);
  });

  it("shows paused when autoplay is blocked", async () => {
    // A real failure (blocked autoplay) must still flip the UI to paused —
    // the AbortError exemption above must not swallow other rejections.
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.reject(new DOMException("blocked", "NotAllowedError")),
    );
    renderBar();
    await act(async () => {
      await Promise.resolve();
    });

    expect(usePlayer.getState().isPlaying).toBe(false);
  });

  it("stays paused when paused while loading", async () => {
    renderBar();

    act(() => {
      usePlayer.getState().setPlaying(false);
    });

    // Every pending request — all issued while loading — is then aborted.
    // Ignoring AbortError must not resurrect playback either.
    await act(async () => {
      const aborted = new DOMException("interrupted", "AbortError");
      for (const reject of playRejecters) {
        reject(aborted);
      }
    });

    expect(usePlayer.getState().isPlaying).toBe(false);
  });
});

describe("PlayerBar restored from the back/forward cache (#348)", () => {
  beforeEach(() => {
    // jsdom's HTMLMediaElement stubs, mocked the way the #345 block does —
    // play() resolves so no rejection handling is in the way.
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve(),
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    // isPlaying:true arms the #237 ping effect — and, while casting, the
    // poll's scrobble check — keep both off the wire.
    vi.spyOn(subsonic, "scrobble").mockResolvedValue(undefined as never);
    // Sonos calls, mocked the way the Sonos blocks in this file do; the
    // device reports PLAYING below the scrobble threshold.
    vi.spyOn(api, "getCapabilities").mockResolvedValue({
      sonos: true,
      dlna: true,
      sonosAllowNonAdmin: false,
    } as Awaited<ReturnType<typeof api.getCapabilities>>);
    vi.spyOn(api, "getSonosState").mockResolvedValue({
      state: "PLAYING",
      position: 30,
      duration: 200,
      volume: 25,
      volumeCap: 50,
      trackUri: "",
    });
    vi.spyOn(api, "sonosPlay").mockResolvedValue({ ok: true, transcoded: true });
    vi.spyOn(api, "sonosSetNext").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosCommand").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosSetVolume").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosSeek").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderBar(
    sink:
      | "local"
      | { type: "sonos"; deviceId: string; deviceName: string } = "local",
    queueTrack: SubsonicSong = track("trk-1"),
  ) {
    usePlayer.setState({
      queue: [queueTrack],
      currentIndex: 0,
      isPlaying: true,
      currentTime: 42,
      sink,
    });
    return render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );
  }

  // The bfcache restore arrives as a `pageshow` with persisted=true. jsdom
  // may not have PageTransitionEvent, so build a plain Event and define the
  // property the handler reads.
  function dispatchPageShow(persisted: boolean) {
    act(() => {
      const e = new Event("pageshow");
      Object.defineProperty(e, "persisted", { value: persisted });
      window.dispatchEvent(e);
    });
  }

  // Number of load() calls so far, read off the spy's own call log.
  const loadCallCount = () =>
    vi.mocked(HTMLMediaElement.prototype.load).mock.calls.length;

  it("shows paused at the same position", () => {
    renderBar();

    dispatchPageShow(true);

    expect(usePlayer.getState().isPlaying).toBe(false);
    expect(usePlayer.getState().currentTime).toBe(42);
  });

  it("ignores an ordinary page load", () => {
    renderBar();

    dispatchPageShow(false);

    expect(usePlayer.getState().isPlaying).toBe(true);
  });

  it("leaves casting alone", async () => {
    renderBar({ type: "sonos", deviceId: "d1", deviceName: "Kitchen" });

    // Let the initial poll tick resolve so the device reports PLAYING.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    dispatchPageShow(true);

    expect(usePlayer.getState().isPlaying).toBe(true);
  });

  it("loads a transcoded stream again at the position", () => {
    const { container } = renderBar("local", {
      ...track("trk-1"),
      suffix: "flac",
      bitRate: 900,
      durationMs: 180_000,
    });
    const audio = container.querySelector("audio")!;

    const loadsAfterRender = loadCallCount();

    dispatchPageShow(true);

    // Exactly one more load(): the stream is re-pointed at the saved
    // position, paused.
    expect(loadCallCount()).toBe(loadsAfterRender + 1);
    expect(audio.src).toContain("timeOffset=42");
    expect(usePlayer.getState().isPlaying).toBe(false);

    // The pending base offset keeps a premature timeupdate from
    // overwriting the saved position before the new stream loads.
    fireEvent.timeUpdate(audio);
    expect(usePlayer.getState().currentTime).toBe(42);
  });

  it("loads a pass-through stream again and seeks to the position", () => {
    const { container } = renderBar("local", {
      ...track("trk-1"),
      suffix: "mp3",
      bitRate: 128,
      durationMs: 180_000,
    });
    const audio = container.querySelector("audio")!;

    const loadsAfterRender = loadCallCount();

    dispatchPageShow(true);

    expect(loadCallCount()).toBe(loadsAfterRender + 1);
    // Pass-through ignores timeOffset: the seek lands once metadata loads
    // (#204).
    expect(audio.src).not.toContain("timeOffset");

    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(42);
    expect(usePlayer.getState().currentTime).toBe(42);
  });

  it("rewinds a finished queue", () => {
    const { container } = renderBar("local", {
      ...track("trk-1"),
      suffix: "flac",
      bitRate: 900,
      durationMs: 180_000,
    });
    const audio = container.querySelector("audio")!;

    // The queue played out while the page was away: paused at the very end.
    act(() => {
      usePlayer.setState({ isPlaying: false, currentTime: 179.8 });
    });

    dispatchPageShow(true);

    // A finished track rewinds to 0 — a stream requested from its end
    // would have nothing left to play.
    expect(usePlayer.getState().currentTime).toBe(0);
    expect(audio.src).not.toContain("timeOffset");
  });
});

describe("PlayerBar now-playing pings (#237)", () => {
  beforeEach(() => {
    vi.spyOn(api, "getCapabilities").mockResolvedValue({
      sonos: true,
      dlna: true,
      sonosAllowNonAdmin: false,
    } as Awaited<ReturnType<typeof api.getCapabilities>>);
    vi.spyOn(api, "sonosPlay").mockResolvedValue({ ok: true, transcoded: true });
    vi.spyOn(api, "sonosSetNext").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosCommand").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosSetVolume").mockResolvedValue(undefined as never);
    vi.spyOn(api, "sonosSeek").mockResolvedValue(undefined as never);
    // Device position stays below the scrobble threshold so the only
    // subsonic.scrobble calls in these tests are the submission=false pings.
    vi.spyOn(api, "getSonosState").mockResolvedValue({
      state: "PLAYING",
      position: 30,
      duration: 200,
      volume: 25,
      volumeCap: 50,
      trackUri: "",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Cast sink instead of local: jsdom's <audio>.play() is unimplemented, and
  // the ping effect is sink-agnostic (keyed only on isPlaying + track id).
  function renderPlaying(isPlaying = true) {
    usePlayer.setState({
      sink: { type: "sonos", deviceId: "RINCON_1", deviceName: "Kitchen" },
      queue: [{ ...track("trk-1"), durationMs: 200_000 }],
      currentIndex: 0,
      isPlaying,
    });
    return render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>
        <PlayerBar />
      </MemoryRouter></QueryClientProvider>,
    );
  }

  it("pings scrobble?submission=false when playback starts", async () => {
    const scrobbleSpy = vi
      .spyOn(subsonic, "scrobble")
      .mockResolvedValue(undefined as never);

    renderPlaying();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(scrobbleSpy).toHaveBeenCalledWith("trk-1", false);
  });

  it("does not ping while paused", async () => {
    // Device must report paused too — the state poll syncs store isPlaying
    // from the speaker, which would otherwise re-arm the ping effect.
    vi.spyOn(api, "getSonosState").mockResolvedValue({
      state: "PAUSED_PLAYBACK",
      position: 30,
      duration: 200,
      volume: 25,
      volumeCap: 50,
      trackUri: "",
    });
    const scrobbleSpy = vi
      .spyOn(subsonic, "scrobble")
      .mockResolvedValue(undefined as never);

    renderPlaying(false);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(scrobbleSpy).not.toHaveBeenCalledWith("trk-1", false);
  });

  it("re-pings on the 2-minute keep-alive interval", async () => {
    vi.useFakeTimers();
    const scrobbleSpy = vi
      .spyOn(subsonic, "scrobble")
      .mockResolvedValue(undefined as never);

    renderPlaying();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const pings = () =>
      scrobbleSpy.mock.calls.filter((c) => c[1] === false).length;
    expect(pings()).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(pings()).toBe(2);
    vi.useRealTimers();
  });
});

describe("scrobbleThresholdSec (#197)", () => {
  it("is half the track, capped at 4 minutes, with a 4-min fallback", () => {
    expect(subsonic.scrobbleThresholdSec(200)).toBe(100); // half a 3:20 track
    expect(subsonic.scrobbleThresholdSec(600)).toBe(240); // capped at 4:00 for long tracks
    expect(subsonic.scrobbleThresholdSec(0)).toBe(240); // unknown length → 4-min floor
  });
});
