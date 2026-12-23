/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import {
  CART_STORAGE_KEY,
  readCartOwner,
  readPersistedAuthoringUid,
} from "@/features/cart/state/cartPersistence";

const envelope = (state: Record<string, unknown>) => JSON.stringify({ state, version: 6 });

describe("cartPersistence owner reader", () => {
  it("pins the bare key shared by the store and the erasure sweep", () => {
    expect(CART_STORAGE_KEY).toBe("burg.cart");
  });

  it("reads authoringUid and the legacy aliases", () => {
    expect(readCartOwner(envelope({ authoringUid: "u1" }))).toBe("u1");
    expect(readCartOwner(envelope({ ownerUid: "u1" }))).toBe("u1");
    expect(readCartOwner(envelope({ authorUid: "u1" }))).toBe("u1");
    expect(readCartOwner(envelope({ uid: "u1" }))).toBe("u1");
  });

  it("distinguishes a guest cart (null) from an unowned/legacy one (undefined)", () => {
    expect(readCartOwner(envelope({ authoringUid: null }))).toBeNull();
    expect(readCartOwner(envelope({ lines: [] }))).toBeUndefined();
    expect(readPersistedAuthoringUid({ authoringUid: "" })).toBeUndefined();
  });

  it("treats malformed, non-envelope and non-object state as unattributable", () => {
    expect(readCartOwner(null)).toBeUndefined();
    expect(readCartOwner("{not json")).toBeUndefined();
    expect(readCartOwner(JSON.stringify([]))).toBeUndefined();
    expect(readCartOwner(JSON.stringify({ version: 6 }))).toBeUndefined();
    expect(readCartOwner(JSON.stringify({ state: "nope" }))).toBeUndefined();
    expect(readCartOwner(JSON.stringify({ state: { authoringUid: 42 } }))).toBeUndefined();
  });
});
