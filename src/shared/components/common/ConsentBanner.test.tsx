/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const consent = vi.hoisted(() => ({ recordConsent: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={String(to)}>{children}</a>
  ),
}));
vi.mock("@/features/settings/services/consentService", () => ({
  CONSENT_NOTICE_VERSION: "2026-12-14",
  recordConsent: consent.recordConsent,
}));

import {
  ConsentBanner,
  CONSENT_KEY,
  CONSENT_PENDING_SYNC_KEY,
  flushPendingConsentSync,
  grantConsent,
  hasGrantedConsent,
  isConsentSyncPending,
} from "./ConsentBanner";

/**
 * W7-R1-F6 — the banner used to fire-and-forget `recordConsent` and discard
 * the result: a 503 (retryable) silently hid the notice while the account
 * record never landed. These pin the consumed result: the banner stays up
 * with the reason and a retry, the device choice is kept, and a pending-sync
 * flag lets the next authenticated session flush it.
 */
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  consent.recordConsent.mockReset();
  consent.recordConsent.mockResolvedValue({ success: true, data: { synced: true } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  sessionStorage.clear();
});

async function mount() {
  await act(async () => root.render(<ConsentBanner placement="inline" />));
  return container;
}

function acceptButton(host: HTMLElement): HTMLButtonElement {
  const button = [...host.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.includes("Accept & Continue"),
  );
  expect(button, "Accept & Continue button").toBeTruthy();
  return button as HTMLButtonElement;
}

describe("ConsentBanner consumes the consent-sync result", () => {
  it("hides after a successful record and clears the pending flag", async () => {
    const host = await mount();
    await act(async () => acceptButton(host).click());
    await act(async () => {});

    expect(consent.recordConsent).toHaveBeenCalledWith(
      "essential",
      true,
      "banner",
      "2026-12-14",
      null,
    );
    expect(host.textContent).not.toContain("Your Privacy Matters");
    expect(hasGrantedConsent()).toBe(true);
    expect(isConsentSyncPending()).toBe(false);
  });

  it("keeps the notice, states the failure, and never claims it was recorded", async () => {
    consent.recordConsent.mockResolvedValue({
      success: false,
      error: {
        code: "CONSENT_SYNC_FAILED",
        message: "Couldn't save that privacy choice. Please try again.",
        retryable: true,
      },
    });
    const host = await mount();
    await act(async () => acceptButton(host).click());
    await act(async () => {});

    // The banner is still on screen with an alert carrying the real reason.
    expect(host.textContent).toContain("Your Privacy Matters");
    const alert = host.querySelector('[data-testid="consent-sync-error"][role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toBe("Couldn't save that privacy choice. Please try again.");
    // The device choice stands; the server copy is pending, not recorded.
    expect(hasGrantedConsent()).toBe(true);
    expect(isConsentSyncPending()).toBe(true);
    // The button is usable again for the retry.
    expect(acceptButton(host).disabled).toBe(false);
  });

  it("hides on a successful retry and clears the pending flag", async () => {
    consent.recordConsent.mockResolvedValueOnce({
      success: false,
      error: { code: "CONSENT_SYNC_FAILED", message: "Try again.", retryable: true },
    });
    const host = await mount();
    await act(async () => acceptButton(host).click());
    await act(async () => {});
    expect(isConsentSyncPending()).toBe(true);

    await act(async () => acceptButton(host).click());
    await act(async () => {});

    expect(host.textContent).not.toContain("Your Privacy Matters");
    expect(isConsentSyncPending()).toBe(false);
    expect(consent.recordConsent).toHaveBeenCalledTimes(2);
  });

  it("flushes a pending consent on the next authenticated session", async () => {
    await grantConsent();
    consent.recordConsent.mockClear();
    localStorage.setItem(CONSENT_PENDING_SYNC_KEY, "true");

    await act(async () => {
      await flushPendingConsentSync();
    });

    expect(consent.recordConsent).toHaveBeenCalledTimes(1);
    // A legacy pending flag ("true") carries no notice version: the server
    // stamps the notice current at write time rather than the client inventing
    // one it never recorded.
    expect(consent.recordConsent).toHaveBeenCalledWith("essential", true, "banner", null, null);
    expect(isConsentSyncPending()).toBe(false);
  });

  it("does nothing when no sync is pending", async () => {
    await flushPendingConsentSync();
    expect(consent.recordConsent).not.toHaveBeenCalled();
  });

  // W8-R1-F1: a signed-out accept is a real device choice but NOT an account
  // record. The banner hides (the customer answered), shows no error, and the
  // pending flag survives so the next authenticated session flushes it.
  it("hides without an error but keeps the pending flag when only the device was written", async () => {
    consent.recordConsent.mockResolvedValue({ success: true, data: { synced: false } });

    const host = await mount();
    await act(async () => acceptButton(host).click());
    await act(async () => {});

    expect(host.textContent).not.toContain("Your Privacy Matters");
    expect(host.querySelector('[data-testid="consent-sync-error"]')).toBeNull();
    expect(hasGrantedConsent()).toBe(true);
    expect(isConsentSyncPending()).toBe(true);
  });

  it("keeps the pending flag when the flush still has no signed-in account", async () => {
    localStorage.setItem(CONSENT_PENDING_SYNC_KEY, "true");
    consent.recordConsent.mockResolvedValue({ success: true, data: { synced: false } });

    await act(async () => {
      await flushPendingConsentSync();
    });

    expect(consent.recordConsent).toHaveBeenCalledTimes(1);
    expect(isConsentSyncPending()).toBe(true);
  });

  it("sends exactly one POST when two authenticated flushes overlap", async () => {
    localStorage.setItem(CONSENT_PENDING_SYNC_KEY, "true");
    let release: (value: unknown) => void = () => {};
    consent.recordConsent.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    await act(async () => {
      first = flushPendingConsentSync();
      second = flushPendingConsentSync();
      release({ success: true, data: { synced: true } });
      await Promise.all([first, second]);
    });

    expect(consent.recordConsent).toHaveBeenCalledTimes(1);
    expect(isConsentSyncPending()).toBe(false);
  });
});
