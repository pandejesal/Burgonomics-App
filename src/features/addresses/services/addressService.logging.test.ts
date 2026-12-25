// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authState: { currentUser: { uid: "cust_log_1" } as { uid: string } | null },
  mockCollection: vi.fn((...args: unknown[]) => args),
  mockDoc: vi.fn((...args: unknown[]) => args),
  mockGetDocs: vi.fn(),
  mockSetDoc: vi.fn(),
  mockUpdateDoc: vi.fn(),
  mockDeleteDoc: vi.fn(),
  mockDeleteField: vi.fn(() => "__DELETED__"),
  mockWriteBatch: vi.fn(),
}));

vi.mock("firebase/firestore", () => ({
  collection: mocks.mockCollection,
  doc: mocks.mockDoc,
  getDocs: mocks.mockGetDocs,
  setDoc: mocks.mockSetDoc,
  updateDoc: mocks.mockUpdateDoc,
  deleteDoc: mocks.mockDeleteDoc,
  deleteField: mocks.mockDeleteField,
  writeBatch: mocks.mockWriteBatch,
}));

vi.mock("firebase/app", () => ({
  initializeApp: vi.fn(),
  getApps: vi.fn(() => []),
}));

vi.mock("@/core/config/firebase", () => ({
  auth: mocks.authState,
  db: {},
}));

import { addressService } from "./addressService";

describe("M10 — addressService routes warnings through allowlisted safeLog logger", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authState.currentUser = { uid: "cust_log_1" };
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs writeFailure through logger.warn with allowlisted event ID and strips raw error text", async () => {
    const rawSecret = "SENSITIVE_UID_OR_TOKEN_9876543210";
    mocks.mockSetDoc.mockRejectedValueOnce(
      Object.assign(new Error(`Firestore rejected: ${rawSecret}`), {
        code: "permission-denied",
      }),
    );

    const res = await addressService.create({
      label: "home",
      line1: "42 Park Street",
      city: "Surat",
      pincode: "395007",
      isDefault: false,
    });

    expect(res.success).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [loggedLine] = warnSpy.mock.calls[0];
    expect(typeof loggedLine).toBe("string");
    expect(loggedLine).not.toContain(rawSecret);
    expect(loggedLine).not.toContain("Firestore rejected");
    const parsed = JSON.parse(loggedLine as string) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      v: 1,
      level: "warn",
      event: "addresses.write_failed",
      code: "permission-denied",
      type: "Error",
    });
  });

  it("logs sibling-default best-effort failures through allowlisted event IDs", async () => {
    const rawSecret = "SENSITIVE_SIBLING_CONTEXT";
    mocks.mockSetDoc.mockResolvedValueOnce(undefined);
    mocks.mockGetDocs.mockRejectedValueOnce(
      Object.assign(new Error(`Sibling query failed: ${rawSecret}`), {
        code: "unavailable",
      }),
    );

    const res = await addressService.create({
      label: "home",
      line1: "42 Park Street",
      city: "Surat",
      pincode: "395007",
      isDefault: true,
    });

    expect(res.success).toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [loggedLine] = warnSpy.mock.calls[0];
    expect(typeof loggedLine).toBe("string");
    expect(loggedLine).not.toContain(rawSecret);
    const parsed = JSON.parse(loggedLine as string) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      v: 1,
      level: "warn",
      event: "addresses.sibling_default_clear_failed",
      code: "unavailable",
      type: "Error",
    });
  });
});
