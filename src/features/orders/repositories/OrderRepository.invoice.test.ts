/** @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: { calculateTotals: vi.fn() },
}));
vi.mock("@/features/payments/services/onlineDraftService", () => ({
  createOnlineDraftOnServer: vi.fn(),
}));
vi.mock("@/features/orders/services/ordersService", () => ({ ordersService: {} }));
vi.mock("@/features/auth/utils/scopedPersistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/auth/utils/scopedPersistence")>()),
  currentScopedUid: () => "uid_invoice",
}));

import { OrderRepository } from "./OrderRepository";

describe("OrderRepository.downloadInvoice — fail-closed stub", () => {
  it("returns a failure (never an ok with a null url)", async () => {
    const repository = new OrderRepository();
    const result = await repository.downloadInvoice("order-123");
    if (result.success) {
      throw new Error(`expected failure, got ok: ${JSON.stringify(result.data)}`);
    }
    expect(result.error.code).toBe("INVOICE_UNAVAILABLE");
  });
});
