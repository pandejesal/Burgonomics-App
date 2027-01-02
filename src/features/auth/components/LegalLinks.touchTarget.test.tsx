/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    className,
    children,
  }: {
    to: string;
    className?: string;
    children?: React.ReactNode;
  }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));
vi.mock("@/features/auth/components/RecaptchaHost", () => ({
  RecaptchaHost: () => null,
}));
vi.mock("@/features/auth/services/consentService", () => ({
  consentService: { saveConsent: vi.fn(async () => ({ success: true })) },
}));

import { PhoneLoginForm } from "@/features/auth/components/PhoneLoginForm";
import { GuestProfilePrompt } from "@/features/profile/components/GuestProfilePrompt";
import { ConsentBanner } from "@/shared/components/common/ConsentBanner";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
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

function assertLegalLinksHave44pxTapTarget(host: HTMLElement) {
  const links = Array.from(
    host.querySelectorAll<HTMLAnchorElement>('a[href="/terms"], a[href="/privacy"]'),
  );
  expect(links).toHaveLength(2);
  for (const link of links) {
    const classes = link.className.split(/\s+/);
    expect(classes).toContain("min-h-11");
    expect(classes).toContain("inline-flex");
    expect(classes).toContain("items-center");
  }
}

describe("Legal link 44px touch targets on /auth/login and /profile", () => {
  it("gives /auth/login legal links >= 44px tap target classes", async () => {
    await act(async () => {
      root.render(<PhoneLoginForm onSubmit={async () => {}} />);
    });
    assertLegalLinksHave44pxTapTarget(container);
  });

  it("gives /profile guest prompt legal links >= 44px tap target classes", async () => {
    await act(async () => {
      root.render(<GuestProfilePrompt />);
    });
    assertLegalLinksHave44pxTapTarget(container);
  });

  it("gives ConsentBanner legal links >= 44px tap target classes", async () => {
    await act(async () => {
      root.render(<ConsentBanner placement="inline" />);
    });
    assertLegalLinksHave44pxTapTarget(container);
  });
});
