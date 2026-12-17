/** @vitest-environment jsdom */
/**
 * Native deep links / push taps must navigate through the TanStack router
 * (hash history). Pre-fix both call sites used
 * `history.pushState({}, "", "/orders")` without the leading `#`, which the
 * hash router never sees — the user landed on Splash/Home.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { navigateToAppPath, registerAppNavigator } from "./androidBackButton";

afterEach(() => {
  registerAppNavigator(null);
  window.history.pushState({}, "", "/");
});

describe("navigateToAppPath router bridge", () => {
  it("uses the registered router navigator when boot.tsx has registered one", () => {
    const navigateTo = vi.fn();
    registerAppNavigator(navigateTo);

    expect(navigateToAppPath("/orders/ord_1/track")).toBe(true);
    expect(navigateTo).toHaveBeenCalledWith("/orders/ord_1/track");
    // No raw pathname pushState happened.
    expect(window.location.pathname).toBe("/");
  });

  it("falls back to a HASH-aware push before the router is registered", () => {
    registerAppNavigator(null);

    navigateToAppPath("/notifications");

    expect(window.location.hash).toBe("#/notifications");
  });

  it("normalises a path missing its leading slash", () => {
    const navigateTo = vi.fn();
    registerAppNavigator(navigateTo);

    navigateToAppPath("menu");

    expect(navigateTo).toHaveBeenCalledWith("/menu");
  });
});
