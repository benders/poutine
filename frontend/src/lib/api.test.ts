import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** `logout()` must revoke, which needs an unexpired access token (#315). */
describe("logout", () => {
  const calls: { path: string; auth: string | null }[] = [];

  function stubFetch(refresh: () => Response | Promise<Response>) {
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      calls.push({ path, auth: new Headers(init?.headers).get("Authorization") });
      return path === "/admin/refresh" ? refresh() : new Response(null, { status: 204 });
    });
  }

  beforeEach(() => {
    calls.length = 0;
    vi.resetModules();
    localStorage.setItem("accessToken", "stale");
    localStorage.setItem("subsonicUser", "alice");
    localStorage.setItem("subsonicPass", "pw");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("renews the access token first and logs out with the new one", async () => {
    stubFetch(() => Response.json({ accessToken: "fresh" }));
    const { logout, getAccessToken } = await import("./api");
    await logout();
    expect(calls).toEqual([
      { path: "/admin/refresh", auth: null },
      { path: "/admin/logout", auth: "Bearer fresh" },
    ]);
    expect(getAccessToken()).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it.each([
    ["is refused", () => new Response(null, { status: 401 })],
    ["fails", () => Promise.reject(new Error("offline"))],
  ])("still logs out with the current token when the refresh %s", async (_n, refresh) => {
    stubFetch(refresh);
    const { logout, getAccessToken } = await import("./api");
    await logout();
    expect(calls[1]).toEqual({ path: "/admin/logout", auth: "Bearer stale" });
    expect(getAccessToken()).toBeNull();
    expect(localStorage.length).toBe(0);
  });
});

describe("replaceStoredPassword (#338)", () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.setItem("accessToken", "t");
    localStorage.setItem("subsonicUser", "alice");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("swaps a stored account password for a session secret", async () => {
    localStorage.setItem("subsonicPass", "real-password");
    vi.stubGlobal("fetch", async () =>
      Response.json({
        accessToken: "fresh",
        subsonicCredentials: { username: "alice", password: "pss1.x" },
      }),
    );
    const { replaceStoredPassword, getSubsonicCreds } = await import("./api");
    const done = replaceStoredPassword();
    expect(localStorage.getItem("subsonicPass")).toBeNull(); // before any reply
    await done;
    expect(localStorage.getItem("subsonicPass")).toBe("pss1.x");
    expect(getSubsonicCreds()?.password).toBe("pss1.x");
  });

  it("leaves nothing in storage when the refresh fails", async () => {
    localStorage.setItem("subsonicPass", "real-password");
    vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }));
    const { replaceStoredPassword } = await import("./api");
    await replaceStoredPassword();
    expect(localStorage.getItem("subsonicPass")).toBeNull();
  });

  it("does nothing when a session secret is already stored", async () => {
    localStorage.setItem("subsonicPass", "pss1.x");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { replaceStoredPassword } = await import("./api");
    await replaceStoredPassword();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
