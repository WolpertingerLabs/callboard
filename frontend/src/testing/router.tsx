import { MemoryRouter as RouterMemoryRouter, type MemoryRouterProps } from "react-router";

/**
 * react-router's MemoryRouter with the app's navigation timing. App.tsx gives
 * its BrowserRouter `useTransitions={false}`, so location updates apply at once
 * as they did in v6; v7's default would wrap them in a React transition. Tests
 * import this rather than react-router's own MemoryRouter so they exercise the
 * timing the app ships with (enforced by router-imports.test.ts).
 */
export function MemoryRouter(props: MemoryRouterProps) {
  return <RouterMemoryRouter useTransitions={false} {...props} />;
}
