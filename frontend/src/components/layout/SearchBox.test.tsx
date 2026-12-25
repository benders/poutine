import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { Link, MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { SearchBox } from "./SearchBox";

function Harness() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output>{location.pathname + location.search}</output>
      <button onClick={() => navigate(-1)}>Back</button>
      <Link to="/artists">Artists</Link>
      <Link to="/search?q=kid&type=albums">Albums tab</Link>
      <Link to="/search?q=river">River</Link>
      <input aria-label="Other" />
    </>
  );
}

function renderBox(...initialEntries: string[]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <SearchBox />
      <Harness />
    </MemoryRouter>,
  );
}

const box = () => screen.getByRole<HTMLInputElement>("searchbox", { name: "Search" });
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const settle = (ms = 250) => act(() => vi.advanceTimersByTime(ms));
const url = () => screen.getByRole("status").textContent;
const click = (name: string) => fireEvent.click(screen.getByText(name));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("SearchBox committing", () => {
  it("searches once typing pauses, not per keystroke", () => {
    renderBox("/library/all");
    type("k");
    settle(200);
    type("ki");
    settle(200);
    expect(url()).toBe("/library/all");
    settle(50);
    expect(url()).toBe("/search?q=ki");
  });

  it("adds one history entry however often the query is refined", () => {
    renderBox("/library/all");
    type("kid");
    settle();
    type("kid a");
    settle();
    expect(url()).toBe("/search?q=kid+a");
    click("Back");
    expect(url()).toBe("/library/all");
    expect(box()).toHaveValue("");
  });

  it("searches immediately on Enter, and the pending timer does nothing more", () => {
    renderBox("/library/all");
    type("kid");
    fireEvent.submit(screen.getByRole("search"));
    expect(url()).toBe("/search?q=kid");
    settle();
    click("Back");
    expect(url()).toBe("/library/all");
  });

  it("keeps a trailing space the URL does not carry", () => {
    renderBox("/library/all");
    type("kid ");
    settle();
    expect(url()).toBe("/search?q=kid");
    expect(box()).toHaveValue("kid ");
  });

  it("keeps the result type while refining", () => {
    renderBox("/search?q=kid&type=albums");
    type("kid a");
    settle();
    expect(url()).toBe("/search?q=kid+a&type=albums");
  });

  it("waits for IME composition to finish", () => {
    renderBox("/library/all");
    const input = box();
    fireEvent.compositionStart(input);
    fireEvent(
      input,
      createEvent.input(input, { target: { value: "に" }, isComposing: true }),
    );
    settle(1000);
    expect(url()).toBe("/library/all");
    fireEvent.compositionEnd(input);
    settle();
    expect(url()).toBe(`/search?q=${encodeURIComponent("に")}`);
  });
});

describe("SearchBox following the URL", () => {
  it("shows the query of the URL it opens on", () => {
    renderBox("/search?q=abc");
    expect(box()).toHaveValue("abc");
  });

  it("restores the text on Back from another page", () => {
    renderBox("/search?q=abc");
    click("Artists");
    expect(box()).toHaveValue("");
    click("Back");
    expect(box()).toHaveValue("abc");
  });

  it("drops a pending search when the user navigates away", () => {
    renderBox("/library/all");
    type("kid");
    click("Artists");
    settle(1000);
    expect(url()).toBe("/artists");
    expect(box()).toHaveValue("");
  });

  it("drops a pending refinement when the user leaves the results", () => {
    renderBox("/search?q=kid");
    type("kid a");
    click("Artists");
    settle(1000);
    expect(url()).toBe("/artists");
  });

  it("drops a pending refinement on Back to an earlier search", () => {
    renderBox("/search?q=kid");
    click("River");
    type("rivers");
    click("Back");
    settle(1000);
    expect(url()).toBe("/search?q=kid");
    expect(box()).toHaveValue("kid");
  });

  it("applies a pending refinement to the type tab clicked meanwhile", () => {
    renderBox("/search?q=kid");
    type("kid a");
    click("Albums tab");
    settle();
    expect(url()).toBe("/search?q=kid+a&type=albums");
  });

  it("does not search after it unmounts", () => {
    const { unmount } = renderBox("/library/all");
    type("kid");
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("SearchBox when the address changes before React renders", () => {
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("does not pull the user back from the page being opened", () => {
    renderBox("/library/all");
    type("kid");
    window.history.replaceState(null, "", "/artists");
    settle(1000);
    expect(url()).toBe("/library/all");
  });
});

describe("SearchBox keyboard", () => {
  const Result = () => (
    <a href="/x" data-search-result>
      First
    </a>
  );

  it("moves to the first result on ArrowDown", () => {
    renderBox("/search?q=abc");
    render(<Result />);
    fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(screen.getByText("First")).toHaveFocus();
  });

  it("searches instead of entering results of the previous query on ArrowDown", () => {
    renderBox("/search?q=abc");
    render(<Result />);
    box().focus();
    type("xyz");
    fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(url()).toBe("/search?q=xyz");
    expect(box()).toHaveFocus();
  });

  it("does not enter results that are being replaced", () => {
    renderBox("/search?q=abc");
    render(<div aria-busy="true"><Result /></div>);
    box().focus();
    fireEvent.keyDown(box(), { key: "ArrowDown" });
    expect(box()).toHaveFocus();
  });

  it("focuses on / and selects the text", () => {
    renderBox("/search?q=abc");
    const notPrevented = fireEvent.keyDown(document.body, { key: "/" });
    expect(notPrevented).toBe(false);
    expect(box()).toHaveFocus();
    expect([box().selectionStart, box().selectionEnd]).toEqual([0, 3]);
  });

  it("accepts / typed with Shift, as many layouts require", () => {
    renderBox("/library/all");
    fireEvent.keyDown(document.body, { key: "/", shiftKey: true });
    expect(box()).toHaveFocus();
  });

  it.each([{ ctrlKey: true }, { metaKey: true }, { altKey: true }])("ignores / with %o", (mod) => {
    renderBox("/library/all");
    fireEvent.keyDown(document.body, { key: "/", ...mod });
    expect(box()).not.toHaveFocus();
  });

  it("ignores / typed into another field", () => {
    renderBox("/library/all");
    const other = screen.getByLabelText("Other");
    other.focus();
    expect(fireEvent.keyDown(other, { key: "/" })).toBe(true);
    expect(other).toHaveFocus();
  });

  it("ignores / while a modal is open", () => {
    renderBox("/library/all");
    render(<div role="dialog" aria-modal="true" />);
    fireEvent.keyDown(document.body, { key: "/" });
    expect(box()).not.toHaveFocus();
  });

  it("clears on Escape, then leaves the box", () => {
    renderBox("/search?q=abc");
    box().focus();
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(box()).toHaveValue("");
    expect(url()).toBe("/search");
    expect(box()).toHaveFocus();
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(box()).not.toHaveFocus();
  });

  it("has a clear button that keeps focus in the box", () => {
    renderBox("/search?q=abc");
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(box()).toHaveValue("");
    expect(box()).toHaveFocus();
  });
});
