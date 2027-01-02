/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AddressForm } from "./AddressForm";
import { addressRepository } from "@/features/addresses/repositories/AddressRepository";
import { toast } from "sonner";
import type { Address } from "@/features/addresses/models";

// React act() needs this flag outside of Jest.
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// Map spies + captured leaflet event handlers, hoisted so the module-mock
// factory can reach them. Nothing here touches a real map or network.
const map = vi.hoisted(() => ({
  flyTo: vi.fn(),
  setView: vi.fn(),
  events: null as null | {
    click: (e: { latlng: { lat: number; lng: number } }) => void;
  },
}));

// Mutable location & identity state: tests pick status/coords/phones safely.
const identityMocks = vi.hoisted(() => ({
  profile: { fullName: "Synthetic Tester", phone: "98765 43210" } as Record<string, unknown> | null,
  authUser: null as Record<string, unknown> | null,
}));

const loc = vi.hoisted(() => ({
  current: {
    request: vi.fn(async () => ({ status: "unavailable" as const })),
    coords: null as { lat: number; lng: number } | null,
    status: "unavailable" as string,
    isLoading: false,
  } as {
    request: () => Promise<{ status: string }>;
    coords: { lat: number; lng: number } | null;
    status: string;
    isLoading: boolean;
  },
}));

vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TileLayer: () => null,
  Marker: React.forwardRef(() => null),
  useMap: () => ({ flyTo: map.flyTo, setView: map.setView, getZoom: () => 16 }),
  useMapEvents: (events: NonNullable<typeof map.events>) => {
    map.events = events;
  },
}));
vi.mock("@/features/stores/hooks/useLocationPermission", () => ({
  useLocationPermission: () => loc.current,
}));
vi.mock("@/features/profile/state/profileStore", () => ({
  useProfileStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ profile: identityMocks.profile }),
}));
vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ user: identityMocks.authUser }),
}));
vi.mock("@/features/addresses/repositories/AddressRepository", () => ({
  addressRepository: { create: vi.fn(), update: vi.fn() },
}));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn(), notification: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@capacitor/keyboard", () => ({ Keyboard: { hide: vi.fn(async () => {}) } }));

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Type into a React-controlled input without firing focus (jsdom-safe). */
function typeInto(input: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value");
  desc?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function geocodeReply(parts: Record<string, unknown>): Response {
  return { json: async () => ({ address: { ...parts } }) } as unknown as Response;
}

async function mount(ui: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(ui));
  return {
    root,
    cleanup: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

function field(id: string) {
  return document.querySelector<HTMLInputElement>(`[id="${id}"]`)!;
}

async function submitForm() {
  const form = document.getElementById("address-entry-form") as HTMLFormElement;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  map.flyTo.mockClear();
  map.setView.mockClear();
  map.events = null;
  identityMocks.profile = { fullName: "Synthetic Tester", phone: "98765 43210" };
  identityMocks.authUser = null;
  // Block every non-local request by default; tests that need a geocode
  // reply override this with a controlled deferred stub.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ json: async () => ({}) }) as unknown as Response),
  );
  loc.current = {
    request: vi.fn(async () => ({ status: "unavailable" as const })),
    coords: null,
    status: "unavailable",
    isLoading: false,
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  Reflect.deleteProperty(window, "matchMedia");
});

it("exposes stable field ids with associated labels", async () => {
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={vi.fn()} />);
  for (const id of [
    "address-line1",
    "address-line2",
    "address-landmark",
    "address-city",
    "address-state",
    "address-pincode",
    "address-latitude",
    "address-longitude",
  ]) {
    expect(field(id), id).not.toBeNull();
    const label = document.querySelector<HTMLElement>(`label[for="${id}"]`);
    expect(label, `label for ${id}`).not.toBeNull();
    expect(label!.textContent?.trim().length).toBeGreaterThan(0);
  }
  await cleanup();
});

it("requires a city before saving — no fabricated default is submitted", async () => {
  const onSaved = vi.fn();
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={onSaved} />);
  expect(field("address-city").value).toBe("");

  await act(async () => {
    typeInto(field("address-line1"), "B-42, Sunshine Heights");
    typeInto(field("address-pincode"), "380001");
  });
  await submitForm();

  expect(document.querySelector("[role=alert]")?.textContent).toContain("Please enter your city.");
  expect(toast.error).toHaveBeenCalledWith("Please enter your city.");
  expect(addressRepository.create).not.toHaveBeenCalled();
  expect(onSaved).not.toHaveBeenCalled();

  await cleanup();
});

it("keeps the confirmed-pin requirement for new addresses", async () => {
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={vi.fn()} />);
  await act(async () => {
    typeInto(field("address-line1"), "B-42, Sunshine Heights");
    typeInto(field("address-city"), "Ahmedabad");
    typeInto(field("address-pincode"), "380001");
  });
  await submitForm();

  expect(document.querySelector("[role=alert]")?.textContent).toContain(
    "confirm your delivery pin location",
  );
  expect(addressRepository.create).not.toHaveBeenCalled();

  await cleanup();
});

it("fills untouched fields from a pin tap geocode and saves the trimmed values", async () => {
  const pending = deferred<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => pending.promise),
  );
  vi.mocked(addressRepository.create).mockResolvedValue({
    success: true,
    data: { id: "addr_new_1" },
  } as never);
  const onSaved = vi.fn();
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={onSaved} />);

  act(() => map.events?.click({ latlng: { lat: 19.076, lng: 72.877 } }));
  await act(async () =>
    pending.resolve(
      geocodeReply({
        city: "Mumbai",
        town: "Mumbai",
        postcode: "400050",
        state: "Maharashtra",
        house_number: "12",
        road: "MG Road",
      }),
    ),
  );

  expect(field("address-city").value).toBe("Mumbai");
  expect(field("address-pincode").value).toBe("400050");
  expect(field("address-state").value).toBe("Maharashtra");
  expect(field("address-line1").value).toBe("12 MG Road");

  await act(async () => {
    typeInto(field("address-line1"), "  Flat 9, Sea View Apartments  ");
  });
  await submitForm();

  expect(addressRepository.create).toHaveBeenCalledWith(
    expect.objectContaining({
      line1: "Flat 9, Sea View Apartments",
      city: "Mumbai",
      state: "Maharashtra",
      pincode: "400050",
      lat: 19.076,
      lng: 72.877,
      contactName: "Synthetic Tester",
    }),
  );
  expect(onSaved).toHaveBeenCalledWith({ id: "addr_new_1" });

  await cleanup();
});

it("never overwrites loaded fields of an edited address when a pin geocode resolves", async () => {
  const pending = deferred<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => pending.promise),
  );
  const initial: Address = {
    id: "addr_edit_1",
    label: "home",
    line1: "B-42, Sunshine Heights",
    city: "Ahmedabad",
    state: "Gujarat",
    pincode: "380001",
    lat: 23.0225,
    lng: 72.5714,
    isDefault: false,
  };
  const { cleanup } = await mount(
    <AddressForm initial={initial} onCancel={vi.fn()} onSaved={vi.fn()} />,
  );

  // The saved address has coords, so GPS is not requested; a manual pin tap
  // geocodes — and must not clobber what the customer already saved.
  expect(loc.current.request).not.toHaveBeenCalled();
  act(() => map.events?.click({ latlng: { lat: 19.076, lng: 72.877 } }));
  await act(async () =>
    pending.resolve(
      geocodeReply({
        city: "Surat",
        postcode: "395001",
        state: "Gujarat",
        house_number: "12",
        road: "MG Road",
      }),
    ),
  );

  expect(field("address-line1").value).toBe("B-42, Sunshine Heights");
  expect(field("address-city").value).toBe("Ahmedabad");
  expect(field("address-pincode").value).toBe("380001");
  expect(field("address-state").value).toBe("Gujarat");

  await cleanup();
});

it("fills untouched fields from an auto GPS fix but protects a typed city", async () => {
  const pending = deferred<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => pending.promise),
  );
  loc.current = {
    request: vi.fn(async () => ({ status: "granted" as const })),
    coords: { lat: 19.076, lng: 72.877 },
    status: "granted",
    isLoading: false,
  };
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={vi.fn()} />);
  expect(vi.mocked(fetch)).toHaveBeenCalled(); // auto-fix requested a geocode

  await act(async () => typeInto(field("address-city"), "Mumbai"));
  await act(async () =>
    pending.resolve(
      geocodeReply({
        city: "Surat",
        postcode: "395001",
        state: "Gujarat",
        house_number: "12",
        road: "MG Road",
      }),
    ),
  );

  expect(field("address-city").value).toBe("Mumbai");
  expect(field("address-pincode").value).toBe("395001");
  expect(field("address-line1").value).toBe("12 MG Road");

  await cleanup();
});

it("keeps the form, the typed values and the route on a failed create", async () => {
  vi.mocked(addressRepository.create).mockResolvedValue({
    success: false,
    error: {
      code: "WRITE_FAILED",
      message: "We couldn't save your address. Please try again.",
      retryable: true,
    },
  } as never);
  const onSaved = vi.fn();
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={onSaved} />);

  // A confirmed pin is required before submit can reach the repository.
  act(() => map.events?.click({ latlng: { lat: 19.076, lng: 72.877 } }));
  await act(async () => {
    typeInto(field("address-line1"), "Flat 9, Sea View Apartments");
    typeInto(field("address-city"), "Mumbai");
    typeInto(field("address-state"), "Maharashtra");
    typeInto(field("address-pincode"), "400050");
  });
  await submitForm();

  // Accessible, persistent error with the curated message.
  expect(document.querySelector("[role=alert]")?.textContent).toContain(
    "We couldn't save your address. Please try again.",
  );
  expect(toast.error).toHaveBeenCalledWith("We couldn't save your address. Please try again.");
  // No success claim and no navigation (the route navigates only onSaved).
  expect(toast.success).not.toHaveBeenCalled();
  expect(onSaved).not.toHaveBeenCalled();
  // Nothing the customer typed is thrown away.
  expect(field("address-line1").value).toBe("Flat 9, Sea View Apartments");
  expect(field("address-city").value).toBe("Mumbai");
  expect(field("address-state").value).toBe("Maharashtra");
  expect(field("address-pincode").value).toBe("400050");

  await cleanup();
});

it("jumps the map instantly under prefers-reduced-motion instead of flying", async () => {
  Object.defineProperty(window, "matchMedia", {
    value: vi.fn(() => ({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
    configurable: true,
    writable: true,
  });
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={vi.fn()} />);
  expect(map.setView).toHaveBeenCalled();
  expect(map.flyTo).not.toHaveBeenCalled();
  await cleanup();

  // Without the preference the animated flyTo stays the behavior.
  Reflect.deleteProperty(window, "matchMedia");
  const animated = await mount(<AddressForm onCancel={vi.fn()} onSaved={vi.fn()} />);
  expect(map.flyTo).toHaveBeenCalled();
  // Unmount: a leaked form keeps the same `address-entry-form` id and would
  // steal getElementById() from later tests' submissions.
  await animated.cleanup();
});

// --- Keyboard-operable delivery pin ----------------------------------------
// The Leaflet marker is a div icon: no focus target, no keyboard gesture. With
// geolocation denied there was no way to confirm a pin, so no address could be
// saved and delivery checkout refused. These tests drive the typed-coordinate
// path with zero map interaction.

async function typeAddressFields() {
  await act(async () => typeInto(field("address-line1"), "B-42, Sunshine Heights"));
  await act(async () => typeInto(field("address-city"), "Ahmedabad"));
  await act(async () => typeInto(field("address-state"), "Gujarat"));
  await act(async () => typeInto(field("address-pincode"), "380001"));
}

it("saves from typed coordinates with geolocation denied and no map interaction", async () => {
  loc.current = {
    request: vi.fn(async () => ({ status: "denied" as const })),
    coords: null,
    status: "denied",
    isLoading: false,
  };
  vi.mocked(addressRepository.create).mockResolvedValue({
    success: true,
    data: { id: "addr_keyboard_1" },
  } as never);
  const onSaved = vi.fn();
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={onSaved} />);

  await typeAddressFields();
  // Separate events: exactly how a person types, one field at a time.
  await act(async () => typeInto(field("address-latitude"), "19.076"));
  await act(async () => typeInto(field("address-longitude"), "72.877"));

  await submitForm();

  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: "addr_keyboard_1" }), {
    timeout: 5000,
  });
  expect(addressRepository.create).toHaveBeenCalledWith(
    expect.objectContaining({ lat: 19.076, lng: 72.877, city: "Ahmedabad" }),
  );
  expect(document.querySelector("[role=alert]")).toBeNull();

  await cleanup();
});

it("refuses a non-numeric coordinate pair", async () => {
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={vi.fn()} />);
  await typeAddressFields();
  await act(async () => typeInto(field("address-latitude"), "twenty"));
  await act(async () => typeInto(field("address-longitude"), "72.877"));

  await submitForm();

  await vi.waitFor(
    () =>
      expect(document.querySelector("[role=alert]")?.textContent).toContain(
        "confirm your delivery pin location",
      ),
    { timeout: 5000 },
  );
  expect(addressRepository.create).not.toHaveBeenCalled();

  await cleanup();
});

it("refuses out-of-range coordinates", async () => {
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={vi.fn()} />);
  await typeAddressFields();
  await act(async () => typeInto(field("address-latitude"), "123.4"));
  await act(async () => typeInto(field("address-longitude"), "72.877"));

  await submitForm();

  await vi.waitFor(
    () =>
      expect(document.querySelector("[role=alert]")?.textContent).toContain(
        "confirm your delivery pin location",
      ),
    { timeout: 5000 },
  );
  expect(addressRepository.create).not.toHaveBeenCalled();

  await cleanup();
});

it("refuses (0, 0) — Null Island is not a delivery address", async () => {
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={vi.fn()} />);
  await typeAddressFields();
  await act(async () => typeInto(field("address-latitude"), "0"));
  await act(async () => typeInto(field("address-longitude"), "0"));

  await submitForm();

  await vi.waitFor(
    () => expect(document.querySelector("[role=alert]")?.textContent).toContain("ocean"),
    { timeout: 5000 },
  );
  expect(addressRepository.create).not.toHaveBeenCalled();

  await cleanup();
});

it("moves the pin with the nudge buttons and saves the nudged coordinates", async () => {
  vi.mocked(addressRepository.create).mockResolvedValue({
    success: true,
    data: { id: "addr_nudged_1" },
  } as never);
  const onSaved = vi.fn();
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={onSaved} />);
  await typeAddressFields();
  await act(async () => typeInto(field("address-latitude"), "19.076"));
  await act(async () => typeInto(field("address-longitude"), "72.877"));

  const east = document.querySelector<HTMLButtonElement>('button[aria-label="Move pin east"]');
  expect(east).not.toBeNull();
  expect(east!.disabled).toBe(false);
  await act(async () => east!.click());

  expect(field("address-longitude").value).toBe("72.878");
  await submitForm();
  await vi.waitFor(
    () =>
      expect(addressRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ lat: 19.076, lng: 72.878 }),
      ),
    { timeout: 5000 },
  );

  await cleanup();
});

it("reveals a focused field without animated scrolling under prefers-reduced-motion", async () => {
  const scrollIntoView = vi.fn();
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView as unknown as typeof original;

  Object.defineProperty(window, "matchMedia", {
    value: vi.fn(() => ({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
    configurable: true,
    writable: true,
  });

  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={vi.fn()} />);
  await act(async () => field("address-line1").focus());

  expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "auto", block: "center" });

  await cleanup();
  Element.prototype.scrollIntoView = original;
});

it("falls back to authenticated user.phone when profile.phone is empty and pins searched office location", async () => {
  identityMocks.profile = { fullName: "Shyamal Tester", phone: "" };
  identityMocks.authUser = { id: "uid_shyamal", phone: "+919825011111" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/search")) {
        return {
          ok: true,
          json: async () => [
            {
              place_id: 991,
              display_name:
                "Unicus Shyamal, Shyamal Cross Road, Satellite, Ahmedabad, Gujarat, 380015",
              lat: "23.0265",
              lon: "72.5230",
              address: {
                road: "Shyamal Cross Road",
                city: "Ahmedabad",
                state: "Gujarat",
                postcode: "380015",
              },
            },
          ],
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({}) } as unknown as Response;
    }),
  );
  vi.mocked(addressRepository.create).mockResolvedValue({
    success: true,
    data: { id: "addr_office_802" },
  } as never);

  const onSaved = vi.fn();
  const { cleanup } = await mount(<AddressForm onCancel={vi.fn()} onSaved={onSaved} />);

  const searchInput = document.querySelector<HTMLInputElement>("#address-form-place-search")!;
  await act(async () => {
    typeInto(searchInput, "Shyamal Cross Road");
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Search delivery area"]')!.click();
  });
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("Unicus Shyamal, Shyamal Cross Road"),
  );

  const pickBtn = Array.from(document.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("Unicus Shyamal"),
  )!;
  await act(async () => pickBtn.click());

  expect(field("address-latitude").value).toBe("23.0265");
  expect(field("address-longitude").value).toBe("72.523");
  expect(field("address-city").value).toBe("Ahmedabad");
  expect(field("address-state").value).toBe("Gujarat");
  expect(field("address-pincode").value).toBe("380015");

  await act(async () => {
    typeInto(field("address-line1"), "A-802, Unicus Shyamal");
  });
  await submitForm();

  expect(addressRepository.create).toHaveBeenCalledWith(
    expect.objectContaining({
      line1: "A-802, Unicus Shyamal",
      city: "Ahmedabad",
      state: "Gujarat",
      pincode: "380015",
      lat: 23.0265,
      lng: 72.523,
      contactPhone: "9825011111",
    }),
  );
  expect(onSaved).toHaveBeenCalledWith({ id: "addr_office_802" });

  await cleanup();
});
