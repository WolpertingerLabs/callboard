/**
 * react-router 7.18 tightened URL normalization and validation for client-side
 * navigation (mixed slashes, backslashes, tabs). The app navigates to
 * `/chat/new?folder=<encodeURIComponent(path)>` with whatever folder the user
 * picked, and to `/chat/<id>`. These pin that such navigations land where
 * they were sent and that the folder reads back unchanged.
 */
import { afterEach, describe, expect, it } from "vitest";
import { useEffect } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { Route, Routes, useLocation, useNavigate, useParams, useSearchParams, type NavigateFunction } from "react-router";
import { MemoryRouter } from "./testing/router";

const probe: { navigate?: NavigateFunction; seen?: { pathname: string; folder: string | null; id: string | undefined } } = {};

function Probe() {
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const { id } = useParams();
  useEffect(() => {
    probe.navigate = navigate;
    probe.seen = { pathname: location.pathname, folder: params.get("folder"), id };
  });
  return null;
}

const navigate = (to: string) => probe.navigate!(to);
const seen = () => probe.seen!;

function renderRouter() {
  render(
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route path="/" element={<Probe />} />
        <Route path="/chat/new" element={<Probe />} />
        <Route path="/chat/:id" element={<Probe />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(cleanup);

const FOLDERS = [
  "/home/user/my project",
  "/srv/repo #2",
  "/tmp/50% done",
  "/home/ü/日本語/café",
  "C:\\Users\\me\\repo",
  "\\\\server\\share\\repo",
  "/home/user/back\\slash",
  "//double/leading",
  "/tab\there",
  "/q?x=1&y=2",
];

describe("navigation URLs under react-router 7", () => {
  it.each(FOLDERS)("round-trips folder %j through /chat/new?folder=", (folder) => {
    renderRouter();
    act(() => navigate(`/chat/new?folder=${encodeURIComponent(folder)}`));
    expect(seen().pathname).toBe("/chat/new");
    expect(seen().folder).toBe(folder);
  });

  it.each(["0f6a2b1e-6c7d-4a39-9d43-1f0e5c2b7a10", "019a7c3e-1234-7abc-8def-0123456789ab", "codex-thread_ABC.123"])("reaches /chat/%s", (id) => {
    renderRouter();
    act(() => navigate(`/chat/${id}`));
    expect(seen().pathname).toBe(`/chat/${id}`);
    expect(seen().id).toBe(id);
  });

  // The open-redirect advisory fixed by 7.18: browsers read `/\host` as `//host`.
  it("refuses a backslash-led path instead of leaving the origin", () => {
    renderRouter();
    expect(() => act(() => navigate("/\\evil.example/x"))).toThrow(/External navigation is not allowed/);
    expect(seen().pathname).toBe("/");
  });
});
