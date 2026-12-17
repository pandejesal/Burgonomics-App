/** @vitest-environment jsdom */
/**
 * `returnTo` on /addresses/create is attacker-controllable (deep link): the
 * route must run it through `sanitizeRedirectUrl` and must never navigate
 * back onto itself (save/cancel would loop onto the just-completed form).
 * Hostile values land on the safe default — /checkout for this screen.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const nav = vi.hoisted(() => ({
  navigate: vi.fn(),
  search: { editId: undefined as string | undefined, returnTo: undefined as string | undefined },
  select: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => nav.navigate,
    useSearch: () => nav.search,
    createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
      ...opts,
      options: opts,
      _$path: path,
    }),
  };
});

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children, backTo }: { children: React.ReactNode; backTo?: string }) => (
    <div data-testid="app-shell" data-back-to={backTo}>
      {children}
    </div>
  ),
}));

vi.mock("@/features/addresses/components/AddressForm", () => ({
  AddressForm: (props: {
    onSaved: (saved: { id: string }) => void;
    onCancel: () => void;
  }) => (
    <div>
      <button type="button" data-testid="save" onClick={() => props.onSaved({ id: "addr_1" })}>
        Save
      </button>
      <button type="button" data-testid="cancel" onClick={() => props.onCancel()}>
        Cancel
      </button>
    </div>
  ),
}));

vi.mock("@/features/addresses/state/addressStore", () => ({
  selectAddresses: (s: { items: unknown }) => s.items,
  useAddressStore: (selector: (s: unknown) => unknown) =>
    selector({ items: [], select: nav.select }),
}));

import { Route } from "./addresses.create";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  nav.search = { editId: undefined, returnTo: undefined };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function mount(returnTo: string | undefined) {
  nav.search = { editId: undefined, returnTo };
  await act(async () => root.render(<Page />));
  return {
    backTo: container.querySelector("[data-testid=app-shell]")?.getAttribute("data-back-to"),
  };
}

async function press(testId: "save" | "cancel") {
  const button = container.querySelector<HTMLElement>(`[data-testid=${testId}]`);
  await act(async () => button?.click());
}

describe("addresses.create returnTo hardening", () => {
  it.each([
    ["//evil.com/phish", "protocol-relative"],
    ["/%2fevil.com/phish", "encoded separator"],
    ["/orders/../admin", "dot segment"],
    ["/checkout\\..\\admin", "backslash"],
    ["/auth/login", "auth self-redirect"],
    ["/auth/otp?redirect=/home", "otp self-redirect"],
  ])("falls back to /checkout for hostile returnTo (%s: %s)", async (hostile) => {
    const { backTo } = await mount(hostile);
    expect(backTo).toBe("/checkout");
    await press("save");
    expect(nav.navigate).toHaveBeenCalledWith({ to: "/checkout" });
  });

  it("never navigates back onto /addresses/create itself", async () => {
    for (const selfRef of ["/addresses/create", "/addresses/create?editId=addr_1"]) {
      await act(async () => root.unmount());
      root = createRoot(container);
      const { backTo } = await mount(selfRef);
      expect(backTo).toBe("/checkout");
      await press("cancel");
      expect(nav.navigate).toHaveBeenCalledWith({ to: "/checkout" });
      nav.navigate.mockClear();
    }
  });

  it("preserves a legitimate in-app returnTo", async () => {
    const { backTo } = await mount("/checkout?step=2");
    expect(backTo).toBe("/checkout?step=2");
    await press("save");
    expect(nav.navigate).toHaveBeenCalledWith({ to: "/checkout?step=2" });
    expect(nav.select).toHaveBeenCalledWith("addr_1");
  });

  it("defaults to /checkout when returnTo is absent", async () => {
    const { backTo } = await mount(undefined);
    expect(backTo).toBe("/checkout");
  });
});
