/**
 * P2 regression: a PAYMENT_RECONCILIATION_PENDING order refusal must store a
 * RecoveryReason CODE in reconciliation state, not the human sentence.
 * Checkout gates PaymentRecoveryPanel on isRecoveryReason(reconciliationReason),
 * so storing `message` hid the panel (and its do-not-pay-again copy).
 * Source-contract style follows checkout.honest-total.test.tsx: the pay flow
 * needs a full render, while the invariant here is the exact value crossing
 * the store boundary plus the sentence staying in the failure copy.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isRecoveryReason } from "@/features/payments/utils/paymentRecovery";

const SRC = readFileSync(resolve(__dirname, "./checkout.tsx"), "utf8");

function reconciliationBlock(): string {
  const start = SRC.indexOf('if (orderRes.error.code === "PAYMENT_RECONCILIATION_PENDING")');
  const end = SRC.indexOf("setValidationError(message);", start);
  if (start < 0 || end < 0) throw new Error("reconciliation block not found");
  return SRC.slice(start, end);
}

describe("checkout PAYMENT_RECONCILIATION_PENDING recovery reason", () => {
  it("stores the PAYMENT_SYNC_PENDING code, not the failure sentence", () => {
    const block = reconciliationBlock();
    expect(block).toContain('setReconciliation(true, "PAYMENT_SYNC_PENDING")');
    expect(block).not.toContain("setReconciliation(true, message)");
    expect(isRecoveryReason("PAYMENT_SYNC_PENDING")).toBe(true);
  });

  it("keeps the human sentence in the failure copy", () => {
    const failure = SRC.slice(
      SRC.indexOf(
        "setPaymentFailure({",
        SRC.indexOf("const message = orderFailureMessage(orderRes.error);"),
      ),
      SRC.indexOf('if (orderRes.error.code === "PAYMENT_RECONCILIATION_PENDING")'),
    );
    expect(failure).toContain("code: orderRes.error.code");
    expect(failure).toContain("message,");
  });
});
