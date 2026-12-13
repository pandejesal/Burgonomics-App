import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const routeTreeSource = readFileSync(
  fileURLToPath(new URL("../routeTree.gen.ts", import.meta.url)),
  "utf8",
);

describe("generated routeTree integrity (TanStackRouterVite)", () => {
  it("includes the coupons route file", () => {
    expect(routeTreeSource).toContain("from './routes/profile.coupons'");
    expect(routeTreeSource).toContain("'/profile/coupons': typeof ProfileCouponsRoute");
    expect(routeTreeSource).toContain("fullPath: '/profile/coupons'");
  });

  it("includes the rate-order route file", () => {
    expect(routeTreeSource).toContain("from './routes/rate-order.$orderId'");
    expect(routeTreeSource).toContain("'/rate-order/$orderId': typeof RateOrderOrderIdRoute");
    expect(routeTreeSource).toContain("fullPath: '/rate-order/$orderId'");
  });

  it("retains pre-existing routes", () => {
    expect(routeTreeSource).toContain("'/profile/addresses'");
    expect(routeTreeSource).toContain("'/orders/$orderId/track'");
  });
});
