/** @vitest-environment jsdom */
/**
 * Mobile UX/a11y audit bundle:
 *  - SearchBar input at text-base (16px stops iOS focus-zoom).
 *  - VegIndicator: shape distinction (veg circle vs non-veg triangle),
 *    never colour-only.
 *  - Touch targets >= 44px: search clear, coupon clear, ticket photo-remove.
 *  - ProductCustomizerModal uses 92dvh; LiveOrderMap drop chip wraps with
 *    a max-width instead of nowrap overflow; imageless menu cards get a
 *    static placeholder instead of an infinite skeleton.
 *  - EditProfileForm re-syncs when the async profile lands.
 *  - Cached GPS fixes carry a timestamp and expire after the TTL.
 *  - appConfigStore reconnect epoch bumps only on a genuine
 *    observed-offline -> online transition.
 *  - The authored session-expired copy survives userMessageForText so the
 *    login screen can display it verbatim.
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/features/profile/repositories/ProfileRepository", () => ({
  profileRepository: { update: vi.fn(async () => ({ success: true })) },
}));

import { SearchBar } from "./SearchBar";
import { VegIndicator } from "./VegIndicator";
import { CouponInput } from "@/features/offers/components/CouponInput";
import { CreateTicketForm } from "@/features/support/components/CreateTicketForm";
import { EditProfileForm } from "@/features/profile/components/EditProfileForm";
import {
  COORDS_CACHE_TTL_MS,
  readCachedCoords,
} from "@/features/stores/hooks/useLocationPermission";
import { selectObservedOffline, useAppConfig } from "@/core/state/appConfigStore";
import { userMessageForText } from "@/core/errors/userMessages";
import type { UserProfile } from "@/features/profile/models";

let host: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

beforeEach(() => {
  window.localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function renderEl(el: React.ReactElement) {
  await act(async () => {
    root?.render(el);
  });
  return host!;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("SearchBar iOS zoom guard", () => {
  it("renders its input at text-base (16px)", async () => {
    const el = await renderEl(<SearchBar aria-label="Search" placeholder="Search" />);
    const input = el.querySelector("input");
    expect(input?.className).toContain("text-base");
  });
});

describe("SearchBar clear affordance (W11-R1-F7)", () => {
  it("renders an accessible clear button only while a controlled value is present", async () => {
    const onClear = vi.fn();
    const el = await renderEl(
      <SearchBar aria-label="Search" value="" onChange={() => {}} onClear={onClear} />,
    );
    expect(el.querySelector('button[aria-label="Clear search"]')).toBeNull();

    await act(async () => {
      root?.render(
        <SearchBar aria-label="Search" value="burger" onChange={() => {}} onClear={onClear} />,
      );
    });
    const clear = el.querySelector('button[aria-label="Clear search"]') as HTMLButtonElement;
    expect(clear).not.toBeNull();

    await act(async () => clear.click());
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("never spreads onClear onto the DOM input", async () => {
    const el = await renderEl(<SearchBar aria-label="Search" onClear={() => {}} />);
    expect(el.querySelector("input")?.hasAttribute("onclear")).toBe(false);
  });
});

describe("VegIndicator shape distinction", () => {
  it("veg is a circle with no triangle", async () => {
    const el = await renderEl(<VegIndicator veg={true} />);
    expect(el.querySelector('[data-veg="veg"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="nonveg-triangle"]')).toBeNull();
    expect(el.querySelector('[aria-label="Vegetarian"]')).not.toBeNull();
  });

  it("non-veg is a triangle (clip-path), not a coloured circle", async () => {
    const el = await renderEl(<VegIndicator veg={false} />);
    const triangle = el.querySelector('[data-testid="nonveg-triangle"]');
    expect(triangle).not.toBeNull();
    expect((triangle as HTMLElement).style.clipPath).toContain("polygon");
    expect(el.querySelector('[data-veg="non-veg"]')).not.toBeNull();
  });
});

describe("44px touch targets", () => {
  it("search clear button is at least 44px", async () => {
    const el = await renderEl(
      <SearchBar aria-label="Search" value="burger" onChange={() => {}} onClear={() => {}} />,
    );
    const clear = el.querySelector('button[aria-label="Clear search"]');
    expect(clear, "clear button renders once a value is present").toBeTruthy();
    // W12-R1-F2: h-9 w-9 (36px) was under the app's 44px touch floor.
    expect(clear?.className).toMatch(/\bh-11\b/);
    expect(clear?.className).toMatch(/\bw-11\b/);
  });

  it("coupon clear button is at least 44px", async () => {
    const el = await renderEl(<CouponInput onSubmit={vi.fn(async () => {})} />);
    const input = el.querySelector("input")!;
    await act(async () => {
      setInputValue(input, "SAVE10");
    });
    const clear = [...el.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === "Clear coupon code",
    );
    expect(clear, "clear button renders once a code is typed").toBeTruthy();
    expect(clear?.className).toContain("min-h-11");
    expect(clear?.className).toContain("min-w-11");
  });

  it("ticket photo-remove button is at least 44px", async () => {
    const urlTarget = URL as unknown as Record<string, unknown>;
    urlTarget.createObjectURL = vi.fn(() => "blob:mock-1");
    urlTarget.revokeObjectURL = vi.fn();

    const el = await renderEl(<CreateTicketForm onSubmit={vi.fn(async () => {})} />);
    const input = el.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["x"], "photo.jpg", { type: "image/jpeg" });
    const files = Object.assign([file], { item: (i: number) => [file][i] ?? null });
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const remove = el.querySelector('button[aria-label="Remove attachment 1"]');
    expect(remove, "remove-photo button renders").not.toBeNull();
    expect(remove?.className).toContain("min-h-11");
    expect(remove?.className).toContain("min-w-11");
  });
});

describe("source-level layout guards", () => {
  const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");

  it("ProductCustomizerModal caps at 92dvh, not 92vh", () => {
    const src = read("src/features/menu/components/ProductCustomizerModal.tsx");
    expect(src).toContain("max-h-[92dvh]");
    expect(src).not.toContain("92vh");
  });

  it("LiveOrderMap drop chip has no nowrap and is width-capped", () => {
    const src = read("src/features/tracking/components/LiveOrderMap.tsx");
    expect(src).not.toContain("whitespace-nowrap");
    expect(src).toContain("max-w-[calc(100%-1.5rem)]");
  });

  it("imageless menu card uses a static placeholder, not a skeleton", () => {
    const src = read("src/features/menu/components/MenuProductCard.tsx");
    expect(src).toContain("No image");
    expect(src).not.toContain('<div className="skeleton h-full w-full" aria-hidden />');
  });
});

describe("EditProfileForm async re-sync", () => {
  const profile = (overrides: Partial<UserProfile> = {}): UserProfile =>
    ({
      id: "uid_1",
      phone: "9876543210",
      fullName: "Old Name",
      email: "old@example.com",
      ...overrides,
    }) as unknown as UserProfile;

  it("re-syncs fields when a refreshed profile arrives after mount", async () => {
    const el = await renderEl(
      <EditProfileForm profile={profile()} onCancel={() => {}} onSaved={() => {}} />,
    );
    const nameInput = () =>
      [...el.querySelectorAll("input")].find((i) => i.getAttribute("autocomplete") === "name")!;
    expect(nameInput().value).toBe("Old Name");

    await act(async () => {
      root?.render(
        <EditProfileForm
          profile={profile({ fullName: "New Name", email: "new@example.com" })}
          onCancel={() => {}}
          onSaved={() => {}}
        />,
      );
    });

    expect(nameInput().value).toBe("New Name");
  });
});

describe("cached coords TTL", () => {
  it("drops a timestamped fix older than the TTL and keeps a fresh one", () => {
    window.localStorage.setItem(
      "burg.cached_coords",
      JSON.stringify({ lat: 21.15, lng: 72.77, savedAt: Date.now() - COORDS_CACHE_TTL_MS - 1000 }),
    );
    expect(readCachedCoords()).toBeNull();
    expect(window.localStorage.getItem("burg.cached_coords")).toBeNull();

    const freshSavedAt = Date.now();
    window.localStorage.setItem(
      "burg.cached_coords",
      JSON.stringify({ lat: 21.15, lng: 72.77, savedAt: freshSavedAt }),
    );
    expect(readCachedCoords()).toEqual({ lat: 21.15, lng: 72.77, savedAt: freshSavedAt });
  });

  it("keeps legacy untimestamped rows readable (they expire on next write)", () => {
    window.localStorage.setItem("burg.cached_coords", JSON.stringify({ lat: 1, lng: 2 }));
    expect(readCachedCoords()).toEqual({ lat: 1, lng: 2 });
  });
});

describe("appConfig reconnect epoch", () => {
  beforeEach(() => {
    useAppConfig.setState({
      isOnline: true,
      connectionStatusKnown: true,
      browserOnlineEvidence: true,
      lastConfirmedOnline: true,
      reconnectEpoch: 0,
    });
  });

  it("bumps only on observed-offline -> online, not on unconfirmed cold starts", () => {
    const store = useAppConfig.getState();
    // Unconfirmed (native cold start): isOnline false but not observed.
    store.setOnlineFromBrowserEvidence(false);
    expect(useAppConfig.getState().reconnectEpoch).toBe(0);

    // Genuine observed offline, then reconnect: exactly one bump.
    useAppConfig.getState().setOnline(false);
    expect(selectObservedOffline(useAppConfig.getState())).toBe(true);
    useAppConfig.getState().setOnline(true);
    expect(useAppConfig.getState().reconnectEpoch).toBe(1);

    // Redundant online answers do not bump again.
    useAppConfig.getState().setOnline(true);
    expect(useAppConfig.getState().reconnectEpoch).toBe(1);
  });
});

describe("session-expired authored copy", () => {
  it("passes the authored copy through userMessageForText for the login banner", () => {
    expect(userMessageForText("Your session expired. Please sign in again.")).toBe(
      "Your session expired. Please sign in again.",
    );
  });
});
