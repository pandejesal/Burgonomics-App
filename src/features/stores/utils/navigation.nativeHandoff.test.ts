import { afterEach, describe, expect, it, vi } from "vitest";
import { getDirectionsUrl, openDirections, openGoogleMapsUrl } from "./navigation";

/**
 * Native handoff regression: after placing an order, Google Maps links must
 * open the OS Maps/browser app (via Capacitor bridge main-frame intent on
 * native), never a trapped `_blank` popup WebView or a `destination=NaN` URL.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubWindow(opts: {
  native: boolean;
  platform?: string;
  userAgent?: string;
  locationAssignThrows?: boolean;
  withLocation?: boolean;
}) {
  const open = vi.fn();
  const assign = vi.fn(() => {
    if (opts.locationAssignThrows) throw new Error("location.assign blocked");
  });
  vi.stubGlobal("window", {
    open,
    Capacitor: {
      isNativePlatform: () => opts.native,
      getPlatform: () => opts.platform ?? (opts.native ? "android" : "web"),
    },
    ...(opts.withLocation === false ? {} : { location: { assign } }),
  });
  vi.stubGlobal("navigator", {
    userAgent: opts.userAgent ?? "Mozilla/5.0 (Linux; Android 14)",
  });
  return { open, assign };
}

describe("openDirections — web (non-native)", () => {
  it("calls window.open with the destination-only Maps URL, _blank and noopener", () => {
    const { open, assign } = stubWindow({ native: false });

    openDirections("Burgonomics Bandra", 23.0131, 72.5085);

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(
      "https://www.google.com/maps/dir/?api=1&destination=23.0131,72.5085",
      "_blank",
      "noopener,noreferrer",
    );
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("openDirections / openGoogleMapsUrl — native Capacitor shell", () => {
  it("hands the Google Maps directions URL to the bridge via location.assign on Android native", () => {
    const { open, assign } = stubWindow({ native: true, platform: "android" });

    openDirections("Burgonomics Bandra", 23.0131, 72.5085);

    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(
      "https://www.google.com/maps/dir/?api=1&destination=23.0131,72.5085",
    );
    expect(open).not.toHaveBeenCalled();
  });

  it("hands an explicit Google Maps URL through location.assign via openGoogleMapsUrl", () => {
    const { open, assign } = stubWindow({ native: true, platform: "android" });
    const url = getDirectionsUrl(23.0131, 72.5085, 19.076, 72.8777);

    openGoogleMapsUrl(url);

    expect(assign).toHaveBeenCalledWith(
      "https://www.google.com/maps/dir/?api=1&origin=19.076,72.8777&destination=23.0131,72.5085",
    );
    expect(open).not.toHaveBeenCalled();
  });

  it("routes iOS native through Apple Maps via location.assign", () => {
    const { open, assign } = stubWindow({
      native: true,
      platform: "ios",
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
    });

    openDirections("Burgonomics Bandra", 23.0131, 72.5085);

    expect(assign).toHaveBeenCalledWith("https://maps.apple.com/?daddr=23.0131,72.5085");
    expect(open).not.toHaveBeenCalled();
  });

  it("falls back to window.open(_blank, noopener,noreferrer) if native location.assign throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { open } = stubWindow({ native: true, locationAssignThrows: true });
    const url = getDirectionsUrl(23.0131, 72.5085);

    expect(() => openGoogleMapsUrl(url)).not.toThrow();
    expect(open).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer");
    expect(warn).toHaveBeenCalled();
  });

  it("falls back to window.open when window.location is absent on native", () => {
    const { open } = stubWindow({ native: true, withLocation: false });
    const url = getDirectionsUrl(23.0131, 72.5085);

    openGoogleMapsUrl(url);

    expect(open).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer");
  });
});

describe("map openers — invalid inputs never open broken URLs", () => {
  it.each([
    [Number.NaN, 72.5085],
    [23.0131, Number.NaN],
    [Number.POSITIVE_INFINITY, 72.5085],
    [23.0131, Number.NEGATIVE_INFINITY],
  ])("never opens Maps for non-finite destination (%s, %s)", (lat, lng) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { open, assign } = stubWindow({ native: true });

    openDirections("Burgonomics Bandra", lat, lng);

    expect(open).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it("refuses non-HTTPS map URLs without calling window.open or location.assign", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { open, assign } = stubWindow({ native: false });

    openGoogleMapsUrl("javascript:alert(1)");
    openGoogleMapsUrl("http://www.google.com/maps/dir/?api=1&destination=1,2");
    openGoogleMapsUrl("");

    expect(open).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(3);
  });
});
