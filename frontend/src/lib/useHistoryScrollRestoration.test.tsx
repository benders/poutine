import { describe, it, expect, beforeEach } from "vitest";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { useHistoryScrollRestoration } from "./useScrollRestoration";

function Page() {
  useHistoryScrollRestoration(true);
  return null;
}

function load(url: string, scrollTop: number): HTMLElement {
  document.body.innerHTML = "";
  const main = document.body.appendChild(document.createElement("main"));
  main.scrollTop = scrollTop;
  render(
    <MemoryRouter initialEntries={[{ pathname: url, key: "default" }]}>
      <Page />
    </MemoryRouter>,
    { container: main.appendChild(document.createElement("div")) },
  );
  return main;
}

describe("useHistoryScrollRestoration", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("scroll:default:/a", "300");
  });

  it("restores the position saved for this entry", () => {
    expect(load("/a", 0).scrollTop).toBe(300);
  });

  it("opens another URL at the top, even under the same history key", () => {
    expect(load("/b", 120).scrollTop).toBe(0);
  });
});
