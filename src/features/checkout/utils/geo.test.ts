/**
 * P3-2 (2026-12-21 customer audit): checkout rounded haversine to 0.1 km while
 * the payment preflight compared it unrounded. A pin 7.01–7.04 km from a 7 km
 * outlet therefore read as "7.0" at checkout (passes `dist > radius`) and as
 * > 7 at payment (refused) -- an accepted checkout that could never be paid.
 *
 * The fix is one unrounded implementation shared by both gates. These tests
 * pin the exact boundary where the old rounding disagreed.
 */
import { describe, expect, it } from "vitest";
import { calculateHaversineKm } from "@/features/checkout/utils/geo";
import { isStoreInDeliveryArea } from "@/features/stores/utils/serviceArea";

const STORE = { lat: 21.1518, lng: 72.7758, deliveryRadiusKm: 7 };
// ~7.02 km north of the store: rounds to 7.0 at one decimal but is outside 7.
const PIN_7_02_KM = { lat: STORE.lat + 0.06313, lng: STORE.lng };
// ~6.89 km north: comfortably inside.
const PIN_6_89_KM = { lat: STORE.lat + 0.062, lng: STORE.lng };

describe("calculateHaversineKm stays unrounded at the delivery-radius boundary", () => {
  it("keeps the fraction a 0.1 km rounding would hide", () => {
    const km = calculateHaversineKm(STORE.lat, STORE.lng, PIN_7_02_KM.lat, PIN_7_02_KM.lng);

    expect(km).toBeGreaterThan(7);
    expect(km).toBeLessThan(7.1);
    // The old implementation returned exactly this rounded figure for the pin.
    expect(Math.round(km * 10) / 10).toBe(7);
  });

  it("agrees with the payment preflight's isStoreInDeliveryArea verdict", () => {
    const inArea = isStoreInDeliveryArea(STORE, PIN_7_02_KM.lat, PIN_7_02_KM.lng);
    const km = calculateHaversineKm(STORE.lat, STORE.lng, PIN_7_02_KM.lat, PIN_7_02_KM.lng);

    // Both gates now refuse the same pin: checkout by `km > radius`, payment
    // by isStoreInDeliveryArea. They can no longer disagree.
    expect(inArea).toBe(false);
    expect(km <= (STORE.deliveryRadiusKm ?? 7)).toBe(inArea);
  });

  it("still accepts a pin comfortably inside the radius", () => {
    expect(isStoreInDeliveryArea(STORE, PIN_6_89_KM.lat, PIN_6_89_KM.lng)).toBe(true);
    expect(
      calculateHaversineKm(STORE.lat, STORE.lng, PIN_6_89_KM.lat, PIN_6_89_KM.lng),
    ).toBeLessThanOrEqual(7);
  });
});
