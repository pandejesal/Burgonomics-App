import { getPlatform, isNative } from "@/shared/platform/platform";

/**
 * Generates the permanent Google Maps search URL for a store location.
 * Format: https://www.google.com/maps/search/?api=1&query=<lat>,<lng>
 */
export function getPermanentMapUrl(lat: number, lng: number): string {
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
}

/**
 * A coordinate pair is only usable when BOTH values are finite numbers —
 * a missing / NaN / Infinity origin must never reach the URL.
 */
function hasValidOrigin(originLat?: number, originLng?: number): boolean {
  return (
    typeof originLat === "number" &&
    typeof originLng === "number" &&
    Number.isFinite(originLat) &&
    Number.isFinite(originLng)
  );
}

/**
 * Generates the Google Maps directions URL for a route.
 *
 * Format (origin present):
 *   https://www.google.com/maps/dir/?api=1&origin=<oLat>,<oLng>&destination=<dLat>,<dLng>
 * Format (origin omitted or not a valid finite pair):
 *   https://www.google.com/maps/dir/?api=1&destination=<dLat>,<dLng>
 */
export function getDirectionsUrl(
  destLat: number,
  destLng: number,
  originLat?: number,
  originLng?: number,
): string {
  const origin = hasValidOrigin(originLat, originLng) ? `&origin=${originLat},${originLng}` : "";
  return `https://www.google.com/maps/dir/?api=1${origin}&destination=${destLat},${destLng}`;
}

function openInNewTabFallback(url: string): void {
  try {
    window.open(url, "_blank", "noopener,noreferrer");
  } catch (e) {
    console.warn("Failed to open map in a new window:", e);
  }
}

/**
 * Opens an external map URL (Google Maps directions/search or Apple Maps) so
 * the native Maps / browser app handles it instead of trapping the page inside
 * the Android checkout popup WebView.
 *
 * Why main-frame navigation on native (`window.location.assign`):
 * - Neither `@capacitor/browser` nor `@capacitor/app-launcher` is installed.
 * - In this app's Android shell, `window.open(url, "_blank")` and
 *   `target="_blank"` anchors go through `MainActivity.onCreateWindow` into a
 *   popup Dialog WebView. The initial popup load bypasses
 *   `shouldOverrideUrlLoading`, so Maps web loads trapped inside the popup.
 * - A main-frame navigation to an off-origin host is intercepted by Capacitor's
 *   `BridgeWebViewClient.shouldOverrideUrlLoading` → `Bridge.launchIntent` →
 *   `Intent.ACTION_VIEW` on Android, and by `WebViewDelegationHandler` →
 *   `UIApplication.shared.open` on iOS. Both hand the URL to the OS (Google
 *   Maps app via App Links when installed, otherwise the browser) and cancel
 *   the in-WebView navigation, keeping the customer on their order screen.
 * - If the main-frame handoff throws / is unavailable, fall back to
 *   `window.open(url, "_blank", "noopener,noreferrer")` (whose popup
 *   `shouldOverrideUrlLoading` also allowlists Google Maps URLs on Android).
 *
 * On web (non-native) behaviour is unchanged: `window.open` with `_blank` and
 * `noopener,noreferrer`.
 */
export function openGoogleMapsUrl(url: string): void {
  if (typeof url !== "string" || !url.startsWith("https://")) {
    console.warn("Refusing to open non-HTTPS map URL:", url);
    return;
  }

  if (isNative()) {
    try {
      if (typeof window !== "undefined" && typeof window.location?.assign === "function") {
        window.location.assign(url);
        return;
      }
    } catch (e) {
      console.warn("Native map handoff via location.assign failed, falling back:", e);
    }
  }

  openInNewTabFallback(url);
}

/**
 * Handles the "Directions" flow for a store based on platform and availability.
 *
 * Optional `originLat`/`originLng` (the user's delivery address or GPS fix)
 * are appended as the route start when both are finite numbers; otherwise
 * Google Maps starts from the device's current location.
 *
 * • Android (Capacitor native):
 *     https://www.google.com/maps/dir/?api=1&destination=<lat>,<lng>
 *     handed off to the OS via main-frame bridge intent (`Intent.ACTION_VIEW`),
 *     which opens the Google Maps app when installed.
 *
 * • iOS (native or device):
 *     https://maps.apple.com/?daddr=<lat>,<lng> (plus &saddr=<oLat>,<oLng> for a
 *     valid origin), opened externally in Apple Maps.
 *
 * • Browser (including mobile browser or non-native platforms):
 *     https://www.google.com/maps/dir/?api=1&destination=<lat>,<lng>
 *
 * Invalid (NaN / Infinity / non-number) destination coordinates never reach a
 * Maps URL: the call warns and returns without opening anything.
 */
export function openDirections(
  storeName: string,
  lat: number,
  lng: number,
  originLat?: number,
  originLng?: number,
): void {
  if (
    typeof lat !== "number" ||
    typeof lng !== "number" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng)
  ) {
    console.warn(
      `Cannot open directions for ${storeName || "store"}: invalid coordinates`,
      lat,
      lng,
    );
    return;
  }

  const userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const isIosDevice = getPlatform() === "ios" || /Mac|iPad|iPhone|iPod/i.test(userAgent);

  const finalUrl = isIosDevice
    ? `https://maps.apple.com/?daddr=${lat},${lng}${
        hasValidOrigin(originLat, originLng) ? `&saddr=${originLat},${originLng}` : ""
      }`
    : getDirectionsUrl(lat, lng, originLat, originLng);

  openGoogleMapsUrl(finalUrl);
}
