/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { AddressFormModal } from "./AddressFormModal";

vi.mock("@/features/addresses/repositories/AddressRepository", () => ({
  addressRepository: { update: vi.fn(async () => ({ success: true })), create: vi.fn() },
}));
vi.mock("@/features/stores/hooks/useLocationPermission", () => ({
  useLocationPermission: () => ({
    request: vi.fn(),
    coords: null,
    status: "unavailable",
    isLoading: false,
  }),
}));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TileLayer: () => null,
  Marker: React.forwardRef(() => null),
  useMap: () => ({ flyTo: vi.fn(), getZoom: () => 16 }),
  useMapEvents: vi.fn(),
}));

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.body.innerHTML = "";
});

function buildRouter() {
  const rootRoute = createRootRoute({
    component: () => (
      <div>
        <Link to="/target">Go to target</Link>
        <Outlet />
      </div>
    ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <AddressFormModal isOpen onClose={() => {}} />,
  });
  const targetRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/target",
    component: () => <div>Target page</div>,
  });
  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute, targetRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

async function mountRouter(router: ReturnType<typeof buildRouter>) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<RouterProvider router={router} />);
  });
  await act(async () => {
    await router.load();
  });
}

async function flushNav() {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

/** React-controlled input: set via the native setter, notify via input event. */
function typeInto(input: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value");
  desc?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function discardDialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="alertdialog"]');
}

it("dirty form + in-app navigation -> discard confirm shows and navigation waits", async () => {
  const router = buildRouter();
  await mountRouter(router);

  const line1 = document.getElementById("address-modal-line1") as HTMLInputElement | null;
  expect(line1).not.toBeNull();
  await act(async () => {
    typeInto(line1!, "Flat 402, Sunshine Heights");
  });

  const link = document.querySelector<HTMLAnchorElement>('a[href="/target"]');
  expect(link).not.toBeNull();
  await act(async () => {
    link!.click();
  });
  await flushNav();

  // Navigation must be held: still on the form route with the discard confirm.
  expect(router.state.location.pathname).toBe("/");
  expect(discardDialog()).not.toBeNull();

  // Confirming discards and lets the held navigation proceed.
  const buttons = Array.from(discardDialog()!.querySelectorAll("button"));
  const discard = buttons.find((b) => b.textContent === "Discard");
  expect(discard).toBeDefined();
  await act(async () => {
    discard!.click();
  });
  await flushNav();
  expect(router.state.location.pathname).toBe("/target");
});

it("clean form + in-app navigation -> proceeds with no confirm", async () => {
  const router = buildRouter();
  await mountRouter(router);

  const link = document.querySelector<HTMLAnchorElement>('a[href="/target"]');
  expect(link).not.toBeNull();
  await act(async () => {
    link!.click();
  });
  await flushNav();

  expect(router.state.location.pathname).toBe("/target");
  expect(discardDialog()).toBeNull();
});
