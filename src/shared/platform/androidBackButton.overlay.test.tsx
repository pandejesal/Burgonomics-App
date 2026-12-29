/** @vitest-environment jsdom */
/**
 * Regression: hardware BACK while a nested alertdialog (e.g. AddressFormModal's
 * "Discard changes?" confirm) sits on top of its parent modal.
 *
 * The inner `role="alertdialog"` has neither `data-state="open"` nor
 * `aria-modal`, so the old selector matched only the outer `[aria-modal]` dialog
 * and clicked its outer `[aria-label="Close modal"]` button — re-running
 * `requestClose` and re-opening the confirm forever.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AddressFormModal } from "@/features/profile/components/AddressFormModal";

import {
  createBackHandler,
  dismissOpenOverlay,
  findOpenOverlay,
  type AppPluginLike,
} from "./androidBackButton";

vi.mock("@/features/addresses/repositories/AddressRepository", () => ({
  addressRepository: { update: vi.fn(async () => ({ success: true })), create: vi.fn() },
}));
vi.mock("@/features/stores/hooks/useLocationPermission", () => ({
  useLocationPermission: () => ({
    request: vi.fn(),
    coords: null,
    status: "unavailable",
    isLoading: false,
  }),
}));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TileLayer: () => null,
  Marker: React.forwardRef(() => null),
  useMap: () => ({ flyTo: vi.fn(), getZoom: () => 16 }),
  useMapEvents: vi.fn(),
}));

function makeBackHandler() {
  const history = { back: vi.fn(), goHome: vi.fn(), canGoBack: () => true };
  const app: AppPluginLike = {
    addListener: () => ({ remove: vi.fn() }),
    exitApp: vi.fn(),
  };
  return { handler: createBackHandler({ app, history }), history };
}

describe("nested alertdialog overlay — pure DOM", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("selects an inner bare role=alertdialog over its outer aria-modal dialog and dismisses via Escape, never the outer close button", () => {
    document.body.innerHTML = `
      <div role="dialog" aria-modal="true">
        <button type="button" aria-label="Close modal">x</button>
        <div role="alertdialog" aria-labelledby="t">
          <button type="button">Keep editing</button>
        </div>
      </div>`;

    const outerClose = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Close modal"]',
    )!;
    const outerClick = vi.spyOn(outerClose, "click");

    let confirming = true;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        confirming = false;
      }
    };
    document.addEventListener("keydown", onKeyDown);

    try {
      const overlay = findOpenOverlay(document);
      expect(overlay).not.toBeNull();
      expect(overlay!.getAttribute("role")).toBe("alertdialog");

      expect(dismissOpenOverlay(window, overlay!)).toBe(true);
      expect(confirming).toBe(false);
      expect(outerClick).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", onKeyDown);
    }
  });

  it("prefers a descendant overlay even when the outer element appears later in a query", () => {
    document.body.innerHTML = `
      <div id="outer" role="dialog" aria-modal="true">
        <div id="inner" role="alertdialog"></div>
      </div>`;
    expect(findOpenOverlay(document)?.id).toBe("inner");

    // Once the inner confirm closes, the outer dialog becomes topmost again.
    document.getElementById("inner")!.remove();
    expect(findOpenOverlay(document)?.id).toBe("outer");
  });

  it("ignores data-state=closed dialogs", () => {
    document.body.innerHTML = '<div role="dialog" data-state="closed" aria-modal="true"></div>';
    expect(findOpenOverlay(document)).toBeNull();
  });
});

describe("hardware BACK on AddressFormModal discard confirmation", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    document.body.innerHTML = "";
    window.history.replaceState({}, "", "#/profile/addresses");
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    host?.remove();
    root = null;
    host = null;
    document.body.innerHTML = "";
  });

  it("cancels the discard confirm on Back, keeps the form open with its edits, and never calls onClose", async () => {
    const onClose = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(<AddressFormModal isOpen onClose={onClose} />);
    });

    const line1 = document.querySelector<HTMLInputElement>('input[placeholder^="e.g. Flat 402"]')!;
    const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(line1), "value")?.set;
    await act(async () => {
      setValue?.call(line1, "42 Sunset Lane");
      line1.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // First Escape/close with dirty state opens the discard confirmation.
    const firstBack = makeBackHandler();
    act(() => {
      expect(firstBack.handler({ canGoBack: true })).toBe("close-overlay");
    });

    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain(
      "Discard changes?",
    );
    expect(onClose).not.toHaveBeenCalled();

    // Hardware BACK while the confirm is open must cancel the confirm ONLY.
    const secondBack = makeBackHandler();
    act(() => {
      expect(secondBack.handler({ canGoBack: true })).toBe("close-overlay");
    });

    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(
      document.querySelector<HTMLInputElement>('input[placeholder^="e.g. Flat 402"]')!.value,
    ).toBe("42 Sunset Lane");
    expect(onClose).not.toHaveBeenCalled();
    expect(firstBack.history.back).not.toHaveBeenCalled();
    expect(secondBack.history.back).not.toHaveBeenCalled();

    // A further BACK once the confirm is gone may close the sheet (via
    // requestClose -> dirty confirm, never discarding silently).
    act(() => {
      secondBack.handler({ canGoBack: true });
    });
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
