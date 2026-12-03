/**
 * Delivery-pin coordinates.
 *
 * The Leaflet marker is pointer-only (a div icon with no focus target), so a
 * keyboard user with location denied had no way to confirm a delivery pin and
 * therefore no way to save an address or check out for delivery. These pure
 * helpers back a typed latitude/longitude pair plus nudge buttons, and apply
 * the same rules at the field, the nudge control and the submit gate.
 */

export type PinAxis = "lat" | "lng";
export type PinDirection = "north" | "south" | "east" | "west";

export interface LatLng {
  lat: number;
  lng: number;
}

export const LATITUDE_RANGE = { min: -90, max: 90 } as const;
export const LONGITUDE_RANGE = { min: -180, max: 180 } as const;

/** ~111 m of latitude per press: fine enough to land on a building. */
export const PIN_NUDGE_STEP_DEGREES = 0.001;

/** Decimal degrees only: no exponent, no hex, no stray separators. */
const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

const AXIS_LABEL: Record<PinAxis, string> = {
  lat: "Latitude",
  lng: "Longitude",
};

const AXIS_RANGE: Record<PinAxis, { min: number; max: number }> = {
  lat: LATITUDE_RANGE,
  lng: LONGITUDE_RANGE,
};

/** `NaN` for anything that is not a plain decimal number — never a coerced 0. */
export function parsePinCoordinate(raw: string, axis: PinAxis): number {
  const trimmed = raw.trim();
  if (!trimmed || !DECIMAL_PATTERN.test(trimmed)) return Number.NaN;

  const value = Number(trimmed);
  const { min, max } = AXIS_RANGE[axis];
  if (!Number.isFinite(value) || value < min || value > max) return Number.NaN;
  return value;
}

/**
 * A usable delivery pin. (0, 0) is rejected by name: it is Null Island in the
 * Atlantic, never a place a courier can deliver to.
 */
export function isValidPin(pin: Partial<LatLng> | null | undefined): pin is LatLng {
  if (!pin) return false;
  const { lat, lng } = pin;
  if (typeof lat !== "number" || typeof lng !== "number") return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < LATITUDE_RANGE.min || lat > LATITUDE_RANGE.max) return false;
  if (lng < LONGITUDE_RANGE.min || lng > LONGITUDE_RANGE.max) return false;
  return lat !== 0 || lng !== 0;
}

/** Why a non-empty field is not acceptable, or `null` when it is fine/empty. */
export function describePinFieldProblem(raw: string, axis: PinAxis): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const { min, max } = AXIS_RANGE[axis];
  const numeric = DECIMAL_PATTERN.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isFinite(numeric)) {
    return axis === "lat" ? "Enter a latitude like 23.0225" : "Enter a longitude like 72.5714";
  }
  if (numeric < min || numeric > max) {
    return `${AXIS_LABEL[axis]} must be between ${min} and ${max}`;
  }
  return null;
}

/** Six decimals is ~10 cm; trailing zeros are dropped so the field stays short. */
export function formatPinCoordinate(value: number): string {
  return String(Number(value.toFixed(6)));
}

/** Clamped nudge so the pin can never leave the valid coordinate range. */
export function nudgePin(pin: LatLng, direction: PinDirection): LatLng {
  const step = PIN_NUDGE_STEP_DEGREES;
  const lat =
    direction === "north" ? pin.lat + step : direction === "south" ? pin.lat - step : pin.lat;
  const lng =
    direction === "east" ? pin.lng + step : direction === "west" ? pin.lng - step : pin.lng;
  return {
    lat: Math.min(LATITUDE_RANGE.max, Math.max(LATITUDE_RANGE.min, Number(lat.toFixed(6)))),
    lng: Math.min(LONGITUDE_RANGE.max, Math.max(LONGITUDE_RANGE.min, Number(lng.toFixed(6)))),
  };
}
