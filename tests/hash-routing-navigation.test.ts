/**
 * Hash-routing navigation guard.
 *
 * The native shell boots `createHashHistory`, so a raw pathname anchor
 * (`<a href="/home">`) reloads outside the hash route and lands on the default
 * route (Splash/Home) instead of the intended screen — and on iOS/Android it
 * can leave the router with no history entry to go back to. Internal
 * navigation must go through the router's `Link`/`navigate`.
 *
 * These are source assertions on purpose: the failure mode is "someone adds a
 * plain anchor again", which a component test with a mocked router cannot
 * catch.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (relativePath: string) => readFileSync(resolve(__dirname, relativePath), "utf8");

describe("internal navigation is router-based, never a raw pathname anchor", () => {
  it("the support guest sign-in prompt links through the router", () => {
    const source = read("../src/features/support/components/TicketListAccordion.tsx");

    expect(source).toContain('to="/auth/login"');
    // Redirect carries the live search params (ticketId etc.), not a hardcoded
    // bare `/support` that drops the expanded ticket.
    expect(source).toContain("search={{ redirect }}");
    expect(source).not.toContain('search={{ redirect: "/support" }}');
    expect(source).not.toContain('href="/auth/login');
  });

  it("the error fallback's Home action links through the router", () => {
    const source = read("../src/shared/components/error/GlobalErrorBoundary.tsx");

    expect(source).toContain('to="/home"');
    expect(source).not.toContain('href="/home"');
  });

  it("the compact fallback's actions clear the 44px touch target", () => {
    const source = read("../src/shared/components/error/GlobalErrorBoundary.tsx");

    expect(source).not.toContain("min-h-[36px]");
    expect(source.match(/min-h-11/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });
});
