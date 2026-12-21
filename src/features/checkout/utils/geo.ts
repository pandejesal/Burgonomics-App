import { haversineKm } from "@/features/stores/utils/distance";

/**
 * Haversine distance in km between two points — pure. Used for the
 * delivery-zone preflight: addresses outside the store radius must switch to
 * takeaway.
 *
 * UNROUNDED on purpose. Rounding to 0.1 km made a 7.01–7.04 km pin read as
 * "7.0" and pass checkout's `dist > radius` gate, while the payment preflight
 * (PaymentRepository -> isStoreInDeliveryArea) compared the same pin
 * unrounded and refused it: checkout accepted an order payment then could
 * not take. Delegating to the exact haversine the payment preflight uses
 * keeps both gates on one number.
 */
export function calculateHaversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  return haversineKm({ lat: lat1, lng: lng1 }, { lat: lat2, lng: lng2 });
}
