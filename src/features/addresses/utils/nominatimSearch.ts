/**
 * OpenStreetMap Nominatim place search helper for delivery pin placement.
 * Works offline from Google Maps keys (no client Maps API key required) using
 * the CSP-allowed `https://nominatim.openstreetmap.org/search` endpoint.
 */
import { fetchWithTimeout } from "@/core/network/fetchWithTimeout";
import { isValidPin } from "@/features/addresses/utils/pinCoordinates";

export interface NominatimSearchResult {
  placeId: string;
  displayName: string;
  lat: number;
  lng: number;
  line1?: string;
  city?: string;
  state?: string;
  pincode?: string;
}

export type PlaceSearchOutcome =
  | { status: "ok"; results: NominatimSearchResult[] }
  | { status: "error"; message: string }
  | { status: "aborted" };

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function extractPincode(rawPostcode: unknown): string | undefined {
  if (typeof rawPostcode !== "string" && typeof rawPostcode !== "number") return undefined;
  const digits = String(rawPostcode).replace(/\D/g, "").slice(0, 6);
  return digits.length === 6 ? digits : undefined;
}

function extractStreetLine(
  addr: Record<string, unknown>,
  name: unknown,
  displayName: string,
): string | undefined {
  const houseNumber = nonEmptyString(addr.house_number);
  const road = nonEmptyString(addr.road);
  if (houseNumber && road) return `${houseNumber} ${road}`;
  if (road) return road;
  return (
    nonEmptyString(addr.neighbourhood) ??
    nonEmptyString(addr.suburb) ??
    nonEmptyString(name) ??
    nonEmptyString(displayName.split(",")[0])
  );
}

export async function searchPlacesNominatim(
  query: string,
  signal?: AbortSignal,
): Promise<PlaceSearchOutcome> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { status: "ok", results: [] };
  }
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&countrycodes=in&limit=5&q=${encodeURIComponent(trimmed)}`;
  try {
    const response = await fetchWithTimeout(url, {}, { signal, timeoutMs: 8_000 });
    if (response && typeof response === "object" && "ok" in response && response.ok === false) {
      return {
        status: "error",
        message:
          "Couldn't search places right now. You can tap the map or enter coordinates below.",
      };
    }
    const raw = (await response.json()) as unknown;
    if (!Array.isArray(raw)) {
      return { status: "ok", results: [] };
    }
    const results: NominatimSearchResult[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const lat = Number(item.lat);
      const lng = Number(item.lon);
      if (!isValidPin({ lat, lng })) continue;
      const displayName = nonEmptyString(item.display_name);
      if (!displayName) continue;
      const addr =
        item.address && typeof item.address === "object" && !Array.isArray(item.address)
          ? (item.address as Record<string, unknown>)
          : {};
      const city =
        nonEmptyString(addr.city) ??
        nonEmptyString(addr.town) ??
        nonEmptyString(addr.village) ??
        nonEmptyString(addr.city_district) ??
        nonEmptyString(addr.state_district);
      const state = nonEmptyString(addr.state);
      const pincode = extractPincode(addr.postcode);
      const line1 = extractStreetLine(addr, item.name, displayName);
      results.push({
        placeId: String(item.place_id ?? `${lat},${lng}`),
        displayName,
        lat,
        lng,
        ...(line1 ? { line1 } : {}),
        ...(city ? { city } : {}),
        ...(state ? { state } : {}),
        ...(pincode ? { pincode } : {}),
      });
    }
    return { status: "ok", results };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { status: "aborted" };
    }
    return {
      status: "error",
      message: "Couldn't search places right now. You can tap the map or enter coordinates below.",
    };
  }
}
