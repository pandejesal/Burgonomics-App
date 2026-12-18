/**
 * Regression — address failure codes, verified default switch, and the
 * account-switch-during-delete tombstone.
 *
 * Defects pinned here:
 *  1. Real Firestore error codes are service-prefixed
 *     (`firestore/not-found`); the bare-string comparison missed them and
 *     misreported NOT_FOUND as a retryable WRITE_FAILED (and
 *     `unauthenticated` never became AUTH_REQUIRED).
 *  2. A stale sibling deleted between the switch snapshot and the batch
 *     commit aborted the whole verified switch instead of re-reading and
 *     converging on the next attempt.
 *  3. Mutations read `auth.currentUser` without waiting for persisted-
 *     session restore (only `list()` waited), so a cold-load save failed
 *     AUTH_REQUIRED for a signed-in customer.
 *  4. A delete that committed for account A while the session switched to
 *     B left no tombstone, so A's next hydrate() resurrected the deleted
 *     row from local-only preservation.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

interface Row {
  id: string;
  isDefault: boolean;
  [key: string]: unknown;
}

const h = vi.hoisted(() => {
  const state = {
    uid: "uid_a" as string | null,
    signedInUid: "uid_a" as string | null,
    rows: new Map<string, { id: string; isDefault: boolean; [key: string]: unknown }>(),
    auth: null as unknown as {
      currentUser: { uid: string } | null;
      authStateReady: () => Promise<void>;
    },
  };
  state.auth = {
    currentUser: null,
    // Persisted-session restore: user lands only once auth is ready.
    authStateReady: async () => {
      state.auth.currentUser = state.signedInUid ? { uid: state.signedInUid } : null;
    },
  };
  return state;
});

vi.mock("firebase/firestore", () => ({
  collection: vi.fn(() => ({})),
  doc: vi.fn((_db: unknown, _path: unknown, id: unknown) => ({ id })),
  getDocs: vi.fn(),
  writeBatch: vi.fn(),
  setDoc: vi.fn(async () => undefined),
  updateDoc: vi.fn(async () => undefined),
  deleteDoc: vi.fn(async () => undefined),
  deleteField: vi.fn(() => "__DELETE_FIELD__"),
}));

vi.mock("@/core/config/firebase", () => ({ auth: h.auth, db: {} }));

vi.mock("@/features/auth/utils/scopedPersistence", () => ({
  currentScopedUid: () => h.uid,
}));

// Minimal in-memory stand-in for the persisted store (mirrors the checkout
// addresses test): the real repository logic runs against it.
vi.mock("@/features/addresses/state/addressStore", async () => {
  const { create } = await import("zustand");
  const store = create<{
    addresses: unknown[];
    selectedId: string | null;
    upsert: (a: unknown) => void;
    update: (id: string, patch: unknown) => void;
    remove: (id: string) => void;
    setDefault: (id: string) => void;
    select: (id: string | null) => void;
    clear: () => void;
  }>()(() => ({
    addresses: [],
    selectedId: null,
    upsert: () => {},
    update: () => {},
    remove: () => {},
    setDefault: () => {},
    select: () => {},
    clear: () => {},
  }));
  return {
    useAddressStore: store,
    selectAddresses: (s: { addresses: unknown[] }) => s.addresses,
    selectSelectedAddress: () => null,
  };
});

import { deleteDoc, getDocs, updateDoc, writeBatch } from "firebase/firestore";
import { addressService } from "@/features/addresses/services/addressService";
import { AddressRepository } from "@/features/addresses/repositories/AddressRepository";
import { useAddressStore } from "@/features/addresses/state/addressStore";

function seedRow(id: string, isDefault: boolean): void {
  h.rows.set(id, {
    id,
    label: "home",
    line1: "1 Test Street",
    city: "Surat",
    pincode: "395007",
    isDefault,
  });
}

function installFirestoreDefaults(): void {
  vi.mocked(getDocs).mockImplementation(async () => {
    const docs = [...h.rows.values()].map((row) => ({
      id: row.id,
      ref: { id: row.id },
      data: () => ({ ...row }),
    }));
    return {
      docs,
      forEach: (cb: (doc: unknown) => void) => docs.forEach(cb),
    } as never;
  });
  vi.mocked(writeBatch).mockImplementation(
    () =>
      ({
        update: vi.fn((ref: { id: string }, patch: Record<string, unknown>) => {
          const row = h.rows.get(ref.id);
          if (row) Object.assign(row, patch);
        }),
        commit: vi.fn(async () => undefined),
      }) as never,
  );
  vi.mocked(updateDoc).mockResolvedValue(undefined as never);
  vi.mocked(deleteDoc).mockResolvedValue(undefined as never);
}

function firestoreError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  h.uid = "uid_a";
  h.signedInUid = "uid_a";
  h.auth.currentUser = null;
  h.rows.clear();
  installFirestoreDefaults();
  useAddressStore.setState({ addresses: [], selectedId: null } as never);
});

describe("persistence failure codes", () => {
  it("maps a service-prefixed firestore/not-found to NOT_FOUND, non-retryable", async () => {
    vi.mocked(updateDoc).mockRejectedValue(firestoreError("firestore/not-found"));

    const res = await addressService.update("addr_missing", { line1: "1 Test Street" });

    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("NOT_FOUND");
      expect(res.error.retryable).toBe(false);
    }
  });

  it("maps firestore/unauthenticated to AUTH_REQUIRED, non-retryable", async () => {
    vi.mocked(deleteDoc).mockRejectedValue(firestoreError("firestore/unauthenticated"));

    const res = await addressService.remove("addr_x");

    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("AUTH_REQUIRED");
      expect(res.error.retryable).toBe(false);
    }
  });

  it("still fails AUTH_REQUIRED before any write when genuinely signed out", async () => {
    h.signedInUid = null;

    const res = await addressService.remove("addr_x");

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("AUTH_REQUIRED");
    expect(deleteDoc).not.toHaveBeenCalled();
  });
});

describe("list row identity", () => {
  const fakeSnapshot = (id: string, data: Record<string, unknown>) =>
    ({
      docs: [],
      forEach: (cb: (doc: unknown) => void) => cb({ id, ref: { id }, data: () => data }),
    }) as never;

  it("attaches the document ref id to a row whose body carries none", async () => {
    // Console-created / migrated rows have no `id` field in the body, and the
    // repository drops id-less rows. The document id is the canonical id.
    vi.mocked(getDocs).mockResolvedValueOnce(
      fakeSnapshot("addr_console", { isDefault: false, line1: "2 Migrated Lane" }),
    );

    const res = await addressService.list();

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data).toHaveLength(1);
      expect(res.data[0]).toMatchObject({ id: "addr_console", line1: "2 Migrated Lane" });
    }
  });

  it("keeps the document ref id authoritative over a disagreeing body id", async () => {
    vi.mocked(getDocs).mockResolvedValueOnce(fakeSnapshot("addr_doc", { id: "addr_body" }));

    const res = await addressService.list();

    expect(res.success).toBe(true);
    if (res.success) expect(res.data[0].id).toBe("addr_doc");
  });
});

describe("verified default switch", () => {
  it("waits for auth restore, then converges: target is the sole default", async () => {
    seedRow("addr_a1", true);
    seedRow("addr_b1", false);
    // Cold load: no currentUser until authStateReady resolves.
    h.auth.currentUser = null;

    const res = await addressService.setDefault("addr_b1");

    expect(res.success).toBe(true);
    expect(h.rows.get("addr_b1")?.isDefault).toBe(true);
    expect(h.rows.get("addr_a1")?.isDefault).toBe(false);
  });

  it("re-reads and converges when a stale sibling vanishes mid-batch", async () => {
    seedRow("addr_a2", true);
    seedRow("addr_b2", false);
    seedRow("addr_c2", true);

    let commits = 0;
    vi.mocked(writeBatch).mockImplementation(() => {
      const pending: Array<{ id: string; patch: Record<string, unknown> }> = [];
      return {
        update: vi.fn((ref: { id: string }, patch: Record<string, unknown>) => {
          pending.push({ id: ref.id, patch });
        }),
        commit: vi.fn(async () => {
          commits += 1;
          if (commits === 1) {
            // addr_c2 was deleted between the snapshot read and the commit:
            // the atomic batch commits nothing.
            h.rows.delete("addr_c2");
            throw firestoreError("firestore/not-found");
          }
          for (const u of pending) {
            const row = h.rows.get(u.id);
            if (row) Object.assign(row, u.patch);
          }
        }),
      } as never;
    });

    const res = await addressService.setDefault("addr_b2");

    expect(res.success).toBe(true);
    expect(commits).toBeGreaterThanOrEqual(2);
    expect(h.rows.get("addr_b2")?.isDefault).toBe(true);
    expect(h.rows.get("addr_a2")?.isDefault).toBe(false);
  });

  it("returns NOT_FOUND and clears nothing when the target is gone", async () => {
    seedRow("addr_a3", true);

    const res = await addressService.setDefault("addr_gone");

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("NOT_FOUND");
    expect(h.rows.get("addr_a3")?.isDefault).toBe(true);
  });
});

describe("account switch during delete", () => {
  it("tombstones the committed delete so A's next hydrate cannot resurrect it", async () => {
    const deleted = {
      id: "addr_del_switch",
      label: "home",
      line1: "1 Test Street",
      city: "Surat",
      pincode: "395007",
      isDefault: true,
    };
    const kept = { ...deleted, id: "addr_keep_switch", isDefault: false };
    useAddressStore.setState({
      addresses: [deleted, kept],
      selectedId: deleted.id,
    } as never);
    seedRow(deleted.id, true);
    seedRow(kept.id, false);

    // The remote delete commits for A, but the session switches to B while
    // the await is in flight.
    vi.mocked(deleteDoc).mockImplementation(async () => {
      h.rows.delete(deleted.id);
      h.uid = "uid_b";
      return undefined as never;
    });

    const repository = new AddressRepository();
    const res = await repository.remove(deleted.id);

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("AUTH_CHANGED");
    // B's store was not mutated by A's result.
    expect(
      (useAddressStore.getState().addresses as Array<{ id: string }>).map((a) => a.id),
    ).toEqual([deleted.id, kept.id]);

    // Switch back to A: hydrate must not resurrect the deleted row from the
    // persisted/local list even though the server no longer returns it.
    h.uid = "uid_a";
    const hydrated = await repository.hydrate();

    expect(hydrated.success).toBe(true);
    expect(
      (useAddressStore.getState().addresses as Array<{ id: string }>).map((a) => a.id),
    ).toEqual([kept.id]);
  });
});
