/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FunctionsBaseNotConfiguredError } from "@/core/config/functionsBase";

const mocks = vi.hoisted(() => ({
  currentUser: {
    uid: "cust_1",
    getIdToken: vi.fn(async () => "id_tok_1"),
  } as { uid: string; getIdToken: () => Promise<string> } | null,
  getAppCheckToken: vi.fn(async () => "appcheck_tok_1"),
  defaultFunctionsBase: vi.fn(() => "https://example.invalid/api"),
  identityMismatch: vi.fn(() => false),
  fetchWithTimeout: vi.fn(),
}));

vi.mock("@/core/config/firebase", () => ({
  get auth() {
    return { currentUser: mocks.currentUser };
  },
  getAppCheckToken: mocks.getAppCheckToken,
}));

vi.mock("@/core/config/functionsBase", async () => {
  const actual = await vi.importActual<typeof import("@/core/config/functionsBase")>(
    "@/core/config/functionsBase",
  );
  return {
    ...actual,
    defaultFunctionsBase: mocks.defaultFunctionsBase,
  };
});

vi.mock("@/features/auth/utils/identityFence", () => ({
  IDENTITY_CHANGED_MESSAGE: "Session changed. Please try again.",
  identityMismatch: mocks.identityMismatch,
}));

vi.mock("@/core/network/fetchWithTimeout", () => ({
  fetchWithTimeout: mocks.fetchWithTimeout,
}));

import { resetFranchiseLeadState, submitFranchiseLead } from "./services/franchiseService";
import { FranchiseLeadForm } from "./components/FranchiseLeadForm";

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("submitFranchiseLead", () => {
  beforeEach(() => {
    resetFranchiseLeadState();
    mocks.currentUser = { uid: "cust_1", getIdToken: vi.fn(async () => "id_tok_1") };
    mocks.getAppCheckToken.mockResolvedValue("appcheck_tok_1");
    mocks.defaultFunctionsBase.mockReturnValue("https://example.invalid/api");
    mocks.identityMismatch.mockReturnValue(false);
    mocks.fetchWithTimeout.mockReset();
  });

  it("rejects invalid fields client-side before any network call", async () => {
    const res = await submitFranchiseLead({ name: " ", phone: "123", city: "" });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("INVALID_FRANCHISE_LEAD");
    expect(mocks.fetchWithTimeout).not.toHaveBeenCalled();
  });

  it("fails closed when unauthenticated or when functions base is unconfigured", async () => {
    mocks.currentUser = null;
    const unauth = await submitFranchiseLead({
      name: "Asha",
      phone: "9876543210",
      city: "Ahmedabad",
    });
    expect(unauth.success).toBe(false);
    if (!unauth.success) expect(unauth.error.code).toBe("UNAUTHORIZED");

    mocks.currentUser = { uid: "cust_1", getIdToken: vi.fn(async () => "id_tok_1") };
    mocks.defaultFunctionsBase.mockImplementation(() => {
      throw new FunctionsBaseNotConfiguredError();
    });
    const uncfg = await submitFranchiseLead({
      name: "Asha",
      phone: "9876543210",
      city: "Ahmedabad",
    });
    expect(uncfg.success).toBe(false);
    if (!uncfg.success) expect(uncfg.error.code).toBe("FRANCHISE_NOT_CONFIGURED");
    expect(mocks.fetchWithTimeout).not.toHaveBeenCalled();
  });

  it("fails honestly on non-2xx or unconfirmed 2xx and reuses the idempotency key on retry", async () => {
    mocks.fetchWithTimeout.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "boom" }), { status: 500 }),
    );
    const failed = await submitFranchiseLead({
      name: "Asha",
      phone: "9876543210",
      city: "Surat",
    });
    expect(failed.success).toBe(false);
    if (!failed.success) expect(failed.error.retryable).toBe(true);
    const firstBody = JSON.parse(String(mocks.fetchWithTimeout.mock.calls[0]?.[1]?.body));

    // A 2xx without requestId must never masquerade as success.
    mocks.fetchWithTimeout.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const unconfirmed = await submitFranchiseLead({
      name: "Asha",
      phone: "9876543210",
      city: "Surat",
    });
    expect(unconfirmed.success).toBe(false);
    if (!unconfirmed.success) expect(unconfirmed.error.code).toBe("FRANCHISE_UNCONFIRMED");
    const secondBody = JSON.parse(String(mocks.fetchWithTimeout.mock.calls[1]?.[1]?.body));
    expect(secondBody.idempotencyKey).toBe(firstBody.idempotencyKey);

    mocks.fetchWithTimeout.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "fl_abc123",
          requestId: "fl_abc123",
          status: "new",
        }),
        { status: 201 },
      ),
    );
    const okRes = await submitFranchiseLead({
      name: "Asha",
      phone: "9876543210",
      city: "Surat",
    });
    expect(okRes.success).toBe(true);
    if (okRes.success) {
      expect(okRes.data.requestId).toBe("fl_abc123");
      expect(okRes.data.status).toBe("new");
    }
    const callInit = mocks.fetchWithTimeout.mock.calls[2]?.[1] as RequestInit;
    const headers = callInit.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer id_tok_1");
    expect(headers["X-Firebase-AppCheck"]).toBe("appcheck_tok_1");
    const thirdBody = JSON.parse(String(callInit.body));
    expect(thirdBody.idempotencyKey).toBe(firstBody.idempotencyKey);
    expect(thirdBody.customerId).toBe("cust_1");
  });
});

describe("FranchiseLeadForm", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetFranchiseLeadState();
    mocks.currentUser = { uid: "cust_1", getIdToken: vi.fn(async () => "id_tok_1") };
    mocks.getAppCheckToken.mockResolvedValue("appcheck_tok_1");
    mocks.defaultFunctionsBase.mockReturnValue("https://example.invalid/api");
    mocks.identityMismatch.mockReturnValue(false);
    mocks.fetchWithTimeout.mockReset();

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("shows error without fake receipt on failure and shows server requestId on success", async () => {
    await act(async () => {
      root.render(<FranchiseLeadForm initialName="Asha Patel" initialPhone="9876543210" />);
    });

    const inputs = container.querySelectorAll("input");
    const cityInput = inputs[2]!;
    await act(async () => {
      setInputValue(cityInput, "Ahmedabad");
    });

    mocks.fetchWithTimeout.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }),
    );
    const form = container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("HTTP 503");
    expect(container.textContent).not.toContain("Enquiry received");

    mocks.fetchWithTimeout.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "fl_99887766",
          requestId: "fl_99887766",
          status: "new",
        }),
        { status: 201 },
      ),
    );
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain("Enquiry received");
    expect(container.textContent).toContain("fl_99887766");
  });
});
