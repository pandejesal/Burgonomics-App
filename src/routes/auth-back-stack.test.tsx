/** @vitest-environment jsdom */
/**
 * Back-stack regression for Login → OTP → redirectTarget:
 * previously stack was `[prev, /auth/login, /auth/otp]` and OTP success
 * replaced OTP with `target`, leaving `/auth/login` underneath `target`.
 * Pressing Back from `target` hit `/auth/login`, whose `useGuestOnly` guard
 * immediately bounced forward again — swallowing Back (and Android hardware
 * Back exiting the WebView instead).
 *
 * Uses a real TanStack memory router + real Login/Otp screens + real
 * `useGuestOnly` guard so the simulated history sequence is exercised end-to-end.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  type Router,
} from "@tanstack/react-router";
import { validateSupportSearch } from "@/features/support/utils/supportSearch";

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    createFileRoute: (path: string) => (options: Record<string, unknown>) => ({
      ...options,
      id: path,
      path,
      options,
      useSearch: () => actual.useSearch({ strict: false }),
    }),
  };
});

type MockStore = {
  setState: (partial: Record<string, unknown>) => void;
  getState: () => Record<string, unknown>;
};

vi.mock("@/features/auth/state/authStore", async () => {
  const { create } = await import("zustand");
  const useAuthStore = create(() => ({
    isBootstrapped: true,
    status: "guest",
    error: null,
    user: null,
    challenge: null as null | Record<string, unknown>,
  }));
  return {
    useAuthStore,
    currentAuthIntentEpoch: () => 1,
    isAuthIntentEpochCurrent: () => true,
  };
});

vi.mock("@/features/auth/services/authService", () => ({
  authService: { initRecaptcha: vi.fn(), clearRecaptcha: vi.fn() },
}));

vi.mock("@/shared/components/feedback/AppToaster", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));

vi.mock("@/features/auth/components/RecaptchaHost", () => ({
  RecaptchaHost: () => null,
}));

vi.mock("@/features/auth/components/PhoneLoginForm", () => ({
  PhoneLoginForm: ({ onSubmit }: { onSubmit: (phone: string) => void }) => (
    <button type="button" data-testid="submit-phone" onClick={() => void onSubmit("9876543210")}>
      Continue
    </button>
  ),
}));

import { useAuthStore } from "@/features/auth/state/authStore";
import { Route as LoginRoute } from "./auth.login";
import { Route as OtpRoute } from "./auth.otp";

const store = useAuthStore as unknown as MockStore;
const LoginScreen = LoginRoute.options.component as React.ComponentType;
const OtpScreen = OtpRoute.options.component as React.ComponentType;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const REDIRECT = "/support?ticketId=tkt_123";

function makeRouter(initialEntries: string[], initialIndex?: number) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const menuRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/menu",
    component: () => <div>Menu screen</div>,
  });
  const supportRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/support",
    validateSearch: validateSupportSearch,
    component: function SupportProbe() {
      const search = supportRoute.useSearch();
      return <div data-testid="support-ticket">{search.ticketId}</div>;
    },
  });
  const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/auth/login",
    validateSearch: LoginRoute.options.validateSearch,
    component: () => <LoginScreen />,
  });
  const otpRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/auth/otp",
    validateSearch: OtpRoute.options.validateSearch,
    component: () => <OtpScreen />,
  });

  return createRouter({
    routeTree: rootRoute.addChildren([menuRoute, supportRoute, loginRoute, otpRoute]),
    history: createMemoryHistory({ initialEntries, initialIndex }),
  });
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function mountRouter(router: Router<any, any>) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<RouterProvider router={router as never} />));
  await act(async () => {
    await router.load();
  });
}

async function clickTestId(testId: string) {
  const button = host!.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  expect(button, `button ${testId}`).not.toBeNull();
  await act(async () => {
    button!.click();
  });
}

async function completeSignInThroughOtp() {
  // Login → OTP
  await clickTestId("submit-phone");
  await vi.waitFor(() => {
    expect(store.getState().status).toBe("otp_sent");
  });
  await act(async () => {
    await Promise.resolve();
  });

  // Type the 6-digit code (OTPInputGrid auto-submits on completion).
  const inputs = host!.querySelectorAll<HTMLInputElement>("input");
  expect(inputs.length).toBe(6);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      setter.call(inputs[i], String(i + 1));
      inputs[i]!.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
}

beforeEach(() => {
  const challenge = {
    otpToken: "+919876543210",
    phone: "9876543210",
    handle: "handle_test_1",
    requestedAt: Date.now(),
    resendAfterSec: 30,
  };
  store.setState({
    isBootstrapped: true,
    status: "guest",
    error: null,
    user: null,
    challenge: null,
    clearError: vi.fn(),
    adoptChallenge: vi.fn(() => ({ ok: true })),
    changePhone: vi.fn(() => store.setState({ challenge: null, status: "guest" })),
    resendOtp: vi.fn(async () => ({ ok: true })),
    requestOtp: vi.fn(async () => {
      store.setState({ status: "otp_sent", challenge });
      return { ok: true };
    }),
    verifyOtp: vi.fn(async () => {
      store.setState({
        status: "authenticated",
        user: { id: "uid_1", phone: "9876543210" },
      });
      return { ok: true };
    }),
  });
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.restoreAllMocks();
});

describe("Login → OTP → destination back stack", () => {
  it("leaves history as [prev, TARGET] so Back from TARGET goes to prev", async () => {
    const router = makeRouter(["/menu"]);
    await mountRouter(router);

    await act(async () => {
      await router.navigate({
        to: "/auth/login",
        search: { redirect: REDIRECT },
      });
    });
    expect(router.state.location.pathname).toBe("/auth/login");
    expect(router.history.length).toBe(2);

    await completeSignInThroughOtp();

    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/support");
      expect((router.state.location.search as { ticketId?: string }).ticketId).toBe("tkt_123");
    });
    // OTP replaced Login and TARGET replaced OTP: length never grew past 2.
    expect(router.history.length).toBe(2);
    expect(containerSupportTicket()).toBe("tkt_123");

    // Android hardware Back / browser Back from TARGET must land on /menu and stay there.
    await act(async () => {
      router.history.back();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(router.state.location.pathname).toBe("/menu");
    expect(router.state.location.pathname).not.toBe("/auth/login");
  });

  it("keeps a cold-started deep-link sign-in on TARGET with no login entry to bounce back to", async () => {
    const router = makeRouter([`/auth/login?redirect=${encodeURIComponent(REDIRECT)}`]);
    await mountRouter(router);

    await completeSignInThroughOtp();

    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/support");
    });
    expect(router.history.length).toBe(1);
    expect(router.history.canGoBack()).toBe(false);

    await act(async () => {
      router.history.back();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(router.state.location.pathname).toBe("/support");
  });

  it("still returns to Login via Edit Number without trapping Back", async () => {
    const router = makeRouter(["/menu"]);
    await mountRouter(router);
    await act(async () => {
      await router.navigate({ to: "/auth/login", search: { redirect: REDIRECT } });
    });
    await clickTestId("submit-phone");
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/auth/otp");
    });
    expect(router.history.length).toBe(2);

    // Click the real "Edit Number" button next to the masked phone number.
    const editButton = Array.from(host!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Edit Number",
    );
    expect(editButton).toBeDefined();
    await act(async () => {
      editButton!.click();
    });

    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/auth/login");
    });
    expect(router.history.length).toBe(2);
    expect((router.state.location.search as { redirect?: string }).redirect).toBe(REDIRECT);
  });
});

function containerSupportTicket(): string | null {
  return host?.querySelector("[data-testid=support-ticket]")?.textContent ?? null;
}
