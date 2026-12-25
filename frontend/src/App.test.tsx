import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Outlet, useLocation } from "react-router-dom";
import { App } from "./App";

const user = { id: "u1", username: "guest", isAdmin: false };
vi.mock("@/stores/auth", () => ({
  useAuth: () => ({ user, loading: false, checkAuth: vi.fn() }),
}));
vi.mock("@/components/layout/AppLayout", () => ({ AppLayout: () => <Outlet /> }));
vi.mock("@/pages/AlbumsPage", () => ({
  AlbumsPage: function Albums() {
    return <p>{useLocation().pathname}</p>;
  },
}));

describe("default page", () => {
  it.each(["/", "/library", "/activity", "/admin/hub"])(
    "%s leads a non-admin to Random",
    (path) => {
      render(
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>,
      );
      expect(screen.getByText("/library/random")).toBeInTheDocument();
    },
  );
});
