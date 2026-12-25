import { describe, it, expect } from "vitest";
import { parseSearch, searchPath } from "./search-url";

const parse = (qs: string) => parseSearch(new URLSearchParams(qs));

describe("search URLs", () => {
  it("omits defaults", () => {
    expect(searchPath("")).toBe("/search");
    expect(searchPath("kid a")).toBe("/search?q=kid+a");
    expect(searchPath("kid a", "albums")).toBe("/search?q=kid+a&type=albums");
  });

  it("round-trips characters that are special in URLs", () => {
    const q = "AC/DC & 100% #1 + björk?";
    expect(parse(searchPath(q, "tracks").split("?")[1])).toEqual({ q, type: "tracks" });
  });

  it("trims the query and falls back to all for an unknown type", () => {
    expect(parse("q=%20kid%20&type=nope")).toEqual({ q: "kid", type: "all" });
    expect(parse("")).toEqual({ q: "", type: "all" });
  });
});
