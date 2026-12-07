/**
 * Review lane 5, finding 5 (mock hygiene) — the fake success envelope
 * (`pay_test_simulated` / `simulated_test_sig`) must be reachable only from a
 * DEV bundle. The old `process.env`-derived gate
 * (`isTestRunnerEnv() && !isProductionBuild()`) could simulate a paid order in
 * a misconfigured release; the gate is now strictly `import.meta.env.DEV`,
 * which Vite drops from release bundles at compile time.
 */
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(here, "razorpayAdapter.ts"), "utf8");

describe("razorpayAdapter simulation gate (DEV-only)", () => {
  it("gates the simulated success envelope on import.meta.env.DEV", () => {
    const devGate = src.indexOf("import.meta.env?.DEV === true");
    const simulatedPayment = src.indexOf("pay_test_simulated");
    const simulatedSignature = src.indexOf("simulated_test_sig");
    expect(devGate, "DEV gate exists").toBeGreaterThanOrEqual(0);
    expect(simulatedPayment, "simulated payment id exists").toBeGreaterThanOrEqual(0);
    expect(simulatedSignature, "simulated signature exists").toBeGreaterThanOrEqual(0);
    expect(devGate, "fake envelope only reachable under the DEV gate").toBeLessThan(
      Math.min(simulatedPayment, simulatedSignature),
    );
  });

  it("no longer simulates success behind a process.env-derived gate", () => {
    expect(src).not.toContain("isTestRunnerEnv() && !isProductionBuild()");
  });

  it("dead fake-payment literals are gone", () => {
    expect(src).not.toContain("ZERO_CHARGE_PAYMENT_ID");
    expect(src).not.toContain("ZERO_CHARGE_SIGNATURE");
    expect(src).not.toContain("pay_zero_charge");
    expect(src).not.toContain("zero_charge_sig");
  });
});
