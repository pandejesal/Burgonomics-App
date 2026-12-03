import { describe, expect, it } from "vitest";
import {
  describePinFieldProblem,
  formatPinCoordinate,
  isValidPin,
  nudgePin,
  parsePinCoordinate,
} from "./pinCoordinates";

describe("parsePinCoordinate", () => {
  it("accepts decimal degrees within range", () => {
    expect(parsePinCoordinate("19.076", "lat")).toBe(19.076);
    expect(parsePinCoordinate(" 72.877 ", "lng")).toBe(72.877);
    expect(parsePinCoordinate("-33.8688", "lat")).toBe(-33.8688);
    expect(parsePinCoordinate("90", "lat")).toBe(90);
    expect(parsePinCoordinate("-180", "lng")).toBe(-180);
  });

  it("returns NaN for empty, non-numeric or out-of-range text", () => {
    for (const raw of ["", "   ", "abc", "12,3", "1e2", "0x10", "19.0.1"]) {
      expect(parsePinCoordinate(raw, "lat"), raw).toBeNaN();
    }
    expect(parsePinCoordinate("91", "lat")).toBeNaN();
    expect(parsePinCoordinate("-91", "lat")).toBeNaN();
    expect(parsePinCoordinate("181", "lng")).toBeNaN();
    expect(parsePinCoordinate("-181", "lng")).toBeNaN();
  });
});

describe("isValidPin", () => {
  it("accepts a finite, in-range pair", () => {
    expect(isValidPin({ lat: 19.076, lng: 72.877 })).toBe(true);
  });

  it("rejects NaN, missing axes, out-of-range values and (0, 0)", () => {
    expect(isValidPin({ lat: Number.NaN, lng: 72.877 })).toBe(false);
    expect(isValidPin({ lat: 19.076 })).toBe(false);
    expect(isValidPin(null)).toBe(false);
    expect(isValidPin({ lat: 95, lng: 72.877 })).toBe(false);
    expect(isValidPin({ lat: 19.076, lng: 200 })).toBe(false);
    expect(isValidPin({ lat: 0, lng: 0 })).toBe(false);
    expect(isValidPin({ lat: 0, lng: 72.877 })).toBe(true);
  });
});

describe("describePinFieldProblem", () => {
  it("stays quiet for empty or valid input", () => {
    expect(describePinFieldProblem("", "lat")).toBeNull();
    expect(describePinFieldProblem("19.076", "lat")).toBeNull();
  });

  it("explains non-numeric and out-of-range input", () => {
    expect(describePinFieldProblem("twenty", "lat")).toContain("latitude like");
    expect(describePinFieldProblem("abc", "lng")).toContain("longitude like");
    expect(describePinFieldProblem("91", "lat")).toBe("Latitude must be between -90 and 90");
    expect(describePinFieldProblem("181", "lng")).toBe("Longitude must be between -180 and 180");
  });
});

describe("nudgePin", () => {
  it("moves the pin one step and never leaves the valid range", () => {
    expect(nudgePin({ lat: 19.076, lng: 72.877 }, "north")).toEqual({ lat: 19.077, lng: 72.877 });
    expect(nudgePin({ lat: 19.076, lng: 72.877 }, "south")).toEqual({ lat: 19.075, lng: 72.877 });
    expect(nudgePin({ lat: 19.076, lng: 72.877 }, "east")).toEqual({ lat: 19.076, lng: 72.878 });
    expect(nudgePin({ lat: 19.076, lng: 72.877 }, "west")).toEqual({ lat: 19.076, lng: 72.876 });

    expect(nudgePin({ lat: 90, lng: 180 }, "north")).toEqual({ lat: 90, lng: 180 });
    expect(nudgePin({ lat: -90, lng: -180 }, "west")).toEqual({ lat: -90, lng: -180 });
  });
});

describe("formatPinCoordinate", () => {
  it("keeps typed precision and drops trailing zeros", () => {
    expect(formatPinCoordinate(19.076)).toBe("19.076");
    expect(formatPinCoordinate(72.5)).toBe("72.5");
    expect(formatPinCoordinate(19.0760004)).toBe("19.076");
  });
});
