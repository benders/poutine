import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/lib/api", () => ({
  logout: vi.fn(() => Promise.resolve()),
  getMe: vi.fn(),
  clearTokens: vi.fn(),
  getAccessToken: vi.fn(),
}));

import { useAuth } from "./auth";
import { usePlayer } from "./player";
import * as api from "@/lib/api";
import type { SubsonicSong } from "@/lib/subsonic";

const song = (id: string): SubsonicSong =>
  ({ id, title: `t${id}`, durationMs: 1000 } as unknown as SubsonicSong);

describe("auth store logout (#346)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuth.setState({ user: null });
    usePlayer.setState({ queue: [], currentIndex: -1, isPlaying: false });
  });

  it("signing out empties the player", () => {
    useAuth.setState({ user: { id: "u1", username: "alice", isAdmin: false } });
    usePlayer.setState({
      queue: [song("1"), song("2")],
      currentIndex: 0,
      isPlaying: true,
    });

    useAuth.getState().logout();

    expect(useAuth.getState().user).toBeNull();
    expect(usePlayer.getState().queue).toEqual([]);
    expect(usePlayer.getState().isPlaying).toBe(false);
    expect(api.logout).toHaveBeenCalledTimes(1);
  });
});