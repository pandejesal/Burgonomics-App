/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { searchPlacesNominatim } from "./nominatimSearch";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("searchPlacesNominatim", () => {
  it("returns empty without fetching for blank queries", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const outcome = await searchPlacesNominatim("   ");
    expect(outcome).toEqual({ status: "ok", results: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("maps valid Nominatim results and filters out invalid / Null Island coordinates", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => [
          {
            place_id: 101,
            display_name: "Unicus Shyamal, Shyamal Cross Road, Satellite, Ahmedabad, 380015",
            lat: "23.0265",
            lon: "72.5230",
            name: "Unicus Shyamal",
            address: {
              road: "Shyamal Cross Road",
              suburb: "Satellite",
              city: "Ahmedabad",
              state: "Gujarat",
              postcode: "380015",
            },
          },
          {
            place_id: 102,
            display_name: "Null Island",
            lat: "0",
            lon: "0",
          },
        ],
      })),
    );

    const outcome = await searchPlacesNominatim("Shyamal Cross Road Ahmedabad");
    expect(outcome).toEqual({
      status: "ok",
      results: [
        {
          placeId: "101",
          displayName: "Unicus Shyamal, Shyamal Cross Road, Satellite, Ahmedabad, 380015",
          lat: 23.0265,
          lng: 72.523,
          line1: "Shyamal Cross Road",
          city: "Ahmedabad",
          state: "Gujarat",
          pincode: "380015",
        },
      ],
    });
  });

  it("returns honest error outcome on non-ok response and aborted outcome on AbortError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 503 })),
    );
    const failed = await searchPlacesNominatim("Satellite Ahmedabad");
    expect(failed.status).toBe("error");

    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw abortErr;
      }),
    );
    const aborted = await searchPlacesNominatim("Satellite Ahmedabad");
    expect(aborted).toEqual({ status: "aborted" });
  });
});
