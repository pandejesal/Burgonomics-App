/**
 * Regression tests for support hardening:
 * - cache truth: server snapshot wins over stale cache (category, priority,
 *   photos, manager response, SLA, timestamps); only locally-created rows
 *   survive an absent snapshot — a future-dated cache entry does not.
 * - photo gate: resolveTicketPhotoUrls + uploadEvidence reject over-capacity,
 *   non-image, oversize, and anonymous uploads before any Storage call.
 * - PII: legacy global cache key never renders; service errors never echo
 *   server bodies/messages; ticket reads bind to the rendered account uid.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TicketReadRow } from "@/features/support/services/ticketReads";

const mocks = vi.hoisted(() => ({
  firebaseUser: null as { uid: string; getIdToken: () => Promise<string> } | null,
  uploadBytes: vi.fn(async () => ({ ref: {} })),
  getDownloadURL: vi.fn(async () => "https://firebasestorage.googleapis.com/v0/b/x/o/evidence.jpg"),
  getStorage: vi.fn(() => ({})),
  ref: vi.fn(() => ({})),
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return mocks.firebaseUser;
    },
  },
  db: { __fake: true },
  getAppCheckToken: async () => null,
}));

vi.mock("firebase/storage", () => ({
  getStorage: mocks.getStorage,
  ref: mocks.ref,
  uploadBytes: mocks.uploadBytes,
  getDownloadURL: mocks.getDownloadURL,
}));

import {
  mergeServerTickets,
  readCachedTickets,
  resolveTicketPhotoUrls,
  ticketsKeyFor,
  ticketCreateIntentKey,
  type CustomerTicket,
} from "./useCustomerTickets";
import { supportService } from "@/features/support/services/supportService";

const env = import.meta.env as Record<string, string | undefined>;
const BASE_VARS = ["VITE_PETPOOJA_PROXY_URL", "VITE_FUNCTIONS_API_URL", "VITE_FIREBASE_PROJECT_ID"];
const savedEnv: Record<string, string | undefined> = {};
const fetchMock = vi.fn();

const photo = (name: string, size = 10, type = "image/jpeg") =>
  ({ name, type, size }) as unknown as File;

const signedIn = (uid: string) => {
  mocks.firebaseUser = { uid, getIdToken: async () => "tok" };
};

function cachedTicket(overrides: Partial<CustomerTicket> = {}): CustomerTicket {
  return {
    id: "t1",
    ticketNumber: "TKT-1",
    category: "FOOD_QUALITY",
    categoryLabel: "Food Quality (Cold/Soggy)",
    description: "cached description text",
    photos: ["https://cdn.example/stale.jpg"],
    status: "OPEN",
    priority: "urgent",
    escalationLevel: 2,
    managerResponse: "stale cached response",
    createdAt: "2999-01-01T00:00:00.000Z",
    slaMinutes: 15,
    ...overrides,
  };
}

const row = (overrides: Partial<TicketReadRow> = {}): TicketReadRow => ({
  id: "t1",
  ticketNumber: "TKT-1",
  subject: "Help",
  description: "server description text",
  status: "OPEN",
  category: "late_delivery",
  priority: "normal",
  attachments: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

class FakeStorage {
  data = new Map<string, string>();
  getItem = (k: string) => this.data.get(k) ?? null;
  setItem = (k: string, v: string) => void this.data.set(k, v);
  removeItem = (k: string) => void this.data.delete(k);
  clear = () => this.data.clear();
}

beforeEach(() => {
  for (const key of BASE_VARS) {
    savedEnv[key] = env[key];
    delete env[key];
  }
  env.VITE_FUNCTIONS_API_URL = "https://functions.example";
  mocks.firebaseUser = null;
  mocks.uploadBytes.mockClear();
  mocks.getDownloadURL.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("localStorage", new FakeStorage());
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const key of BASE_VARS) env[key] = savedEnv[key];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("mergeServerTickets cache truth", () => {
  it("server fields win over stale cache; empty server attachments do not resurrect cached photos; the cached SLA survives because the read carries none", () => {
    const merged = mergeServerTickets([cachedTicket()], [row()], new Map(), Date.now());
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      category: "LATE_DELIVERY",
      categoryLabel: "Delayed Delivery",
      priority: "normal",
      photos: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      // TicketReadRow has no SLA field: the backend-provided cached value is
      // not contradicted by the snapshot and must not be dropped to null.
      slaMinutes: 15,
    });
    expect(merged[0].managerResponse).toBeUndefined();
  });

  it("reports no SLA when neither the snapshot nor the cache carries one", () => {
    const merged = mergeServerTickets(
      [cachedTicket({ slaMinutes: null })],
      [row()],
      new Map(),
      Date.now(),
    );
    expect(merged[0].slaMinutes).toBeNull();
  });

  it("drops a future-dated cached row absent from the snapshot, but retains a locally-created one", () => {
    const readStartedAt = Date.now();
    const ghost = cachedTicket({ id: "ghost" });
    const justCreated = cachedTicket({
      id: "new1",
      createdAt: new Date(readStartedAt).toISOString(),
    });
    const merged = mergeServerTickets(
      [ghost, justCreated],
      [],
      new Map([["new1", readStartedAt]]),
      readStartedAt,
    );
    expect(merged.map((t) => t.id)).toEqual(["new1"]);
  });
});

describe("legacy global cache key (shared-device PII)", () => {
  it("never reads the pre-scoping global key, but still reads uid-scoped cache", () => {
    const storage = localStorage as unknown as FakeStorage;
    const valid = cachedTicket({
      createdAt: "2026-01-01T00:00:00.000Z",
      photos: [],
      slaMinutes: null,
    });
    storage.setItem(ticketsKeyFor(null), JSON.stringify([valid]));
    storage.setItem(ticketsKeyFor("uid_a"), JSON.stringify([valid]));

    expect(readCachedTickets(ticketsKeyFor(null))).toEqual([]);
    expect(readCachedTickets(ticketsKeyFor("uid_a"))).toHaveLength(1);
  });
});

describe("photo upload gate", () => {
  it("fails typed without uploading when files exceed remaining slots alongside existing photos", async () => {
    signedIn("uid_a");
    const res = await resolveTicketPhotoUrls({
      existingPhotos: ["https://cdn.example/old.jpg"],
      photoFiles: [photo("a.jpg"), photo("b.jpg"), photo("c.jpg")],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("PHOTO_UPLOAD_FAILED");
    expect(mocks.uploadBytes).not.toHaveBeenCalled();
  });

  it("fails typed without uploading non-image or oversize files", async () => {
    signedIn("uid_a");
    for (const bad of [
      photo("evil.pdf", 10, "application/pdf"),
      photo("evil.svg", 10, "image/svg+xml"),
      photo("evil-upper.SVG", 10, "IMAGE/SVG+XML"),
      photo("disguised.svg", 10, "image/png"),
      photo("disguised-upper.SVG", 10, "image/jpeg"),
      photo("big.jpg", 6 * 1024 * 1024),
    ]) {
      const res = await resolveTicketPhotoUrls({ photoFiles: [bad] });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("PHOTO_UPLOAD_FAILED");
      // Direct service callers get the same local refusal, never a Storage call.
      const direct = await supportService.uploadEvidence([bad], "ref_svg");
      expect(direct.success).toBe(false);
    }
    expect(mocks.uploadBytes).not.toHaveBeenCalled();
  });

  it("uploadEvidence refuses anonymous uploads before touching Storage", async () => {
    mocks.firebaseUser = null;
    const res = await supportService.uploadEvidence([photo("a.jpg")], "ref1");
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("EVIDENCE_UPLOAD_FAILED");
      expect(res.error.message).toBe("Photo upload failed. Please try again.");
    }
    expect(mocks.uploadBytes).not.toHaveBeenCalled();
  });

  it("uploads a valid signed-in image and returns the storage URL", async () => {
    signedIn("uid_a");
    const res = await resolveTicketPhotoUrls({ photoFiles: [photo("a.jpg")] });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.photoUrls).toEqual([
        "https://firebasestorage.googleapis.com/v0/b/x/o/evidence.jpg",
      ]);
    }
    expect(mocks.uploadBytes).toHaveBeenCalledTimes(1);
  });
});

describe("service PII / account binding", () => {
  it("ticket submit errors carry HTTP status only — never the server body", async () => {
    signedIn("uid_a");
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => "bad phone +919800000000 description secret-details",
    });
    const res = await supportService.submitTicketToLiveBackend({
      customerName: "Test Customer",
      customerPhone: "+919800000000",
      branchId: "branch_1",
      category: "general_inquiry",
      subject: "Help",
      description: "secret-details here please",
    });
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.message).toContain("HTTP 400");
      expect(res.error.message).not.toContain("9800000000");
      expect(res.error.message).not.toContain("secret-details");
    }
  });

  it("listTickets fails closed when the rendered uid differs from the Firebase uid", async () => {
    signedIn("uid_b");
    const res = await supportService.listTickets("uid_a");
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("TICKETS_LOAD_FAILED");
      expect(res.error.message).toBe("Sign in to see your support tickets.");
      expect(res.error.retryable).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("ticket create dedupe is account-scoped", () => {
  it("never shares an in-flight creation result across accounts with identical intent", () => {
    const params = {
      category: "GENERAL",
      orderId: null,
      description: "  Same text  ",
    };
    const a = ticketCreateIntentKey(ticketsKeyFor("uid_a"), params);
    const b = ticketCreateIntentKey(ticketsKeyFor("uid_b"), params);
    expect(a).not.toBe(b);
    expect(a).toContain("uid_a");
    expect(b).toContain("uid_b");
    expect(
      ticketCreateIntentKey(ticketsKeyFor("uid_a"), { ...params, description: "Same text" }),
    ).toBe(a);
  });
});
