/**
 * W8-R1-F6 — the customer integrations barrel must be import-safe.
 *
 * The deleted `core/integrations/petpooja` module created a singleton gateway at
 * module load (`petpoojaGateway = createPetpoojaGateway()`), and that factory
 * threw whenever `VITE_PETPOOJA_ENABLED` was not "true" — the default. Because
 * `core/index.ts` re-exports `integrations`, simply importing `@/core` (which
 * any route or tooling may do) crashed the app on a default build.
 *
 * POS/KOT work is server-owned; the customer client never pushes a KOT
 * (`tests/orders-no-client-pos-push.test.ts`), so the integration had no
 * consumer and no reason to exist.
 */
import { describe, expect, it } from "vitest";

describe("customer integrations barrel", () => {
  it("imports with VITE_PETPOOJA_ENABLED unset without throwing", async () => {
    const integrations = await import("../src/core/integrations");
    expect(typeof integrations).toBe("object");
    expect(integrations.firebase.firebaseAdapter.name).toBe("firebase");
  });

  it("no longer exposes a customer Petpooja gateway", async () => {
    const integrations = (await import("../src/core/integrations")) as Record<string, unknown>;
    expect("petpooja" in integrations).toBe(false);
    expect("petpoojaGateway" in integrations).toBe(false);
  });
});
