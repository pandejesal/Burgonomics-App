/** @vitest-environment jsdom */
/**
 * PII lane — GlobalErrorFallback must not leak raw errors in production.
 *
 * Pre-fix behaviour: the fallback rendered `technicalDetails` (message +
 * stack) in a `<pre>` and the copy button wrote `originalMessage`,
 * `navigator.userAgent` and the stack into the clipboard string — in every
 * build, because `showDiagnostics` defaulted to true and no caller passed it.
 * Firestore paths (`users/<uid>/…`), fetch URLs and ids ended up pasted into
 * support tickets.
 *
 * Post-fix contract: in production only the curated `errorCode` (and a
 * templated route, no ids) is rendered or copied; the technical panel and
 * the raw clipboard exist in DEV only.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOSTILE_MESSAGE = "permission-denied at users/abc123/orders";
const HOSTILE_UA = "Mozilla/5.0 PII-Agent/1.0";
const HOSTILE_STACK =
  "Error: permission-denied\n    at https://app.example/orders/u1\n    at foo (users/abc123)";

// The fallback's Home action is a router Link (the app is hash-routed on
// native, so a raw pathname anchor would boot the default route). Stand in a
// span: these cases never assert navigation.
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

interface Loaded {
  GlobalErrorFallback: (props: { error: unknown; showDiagnostics?: boolean }) => React.JSX.Element;
  buildDiagnosticsCopyText: (
    details: {
      category: string;
      errorCode?: string;
      originalMessage: string;
      technicalDetails?: string;
    },
    opts: { includeTechnical: boolean; online: boolean; userAgent: string; route: string },
  ) => string;
}

async function importBoundary(production: boolean): Promise<Loaded> {
  vi.resetModules();
  vi.doMock("@/core/config", () => ({
    appConfig: { env: "production", appVersion: "1.0.0", appName: "Burgonomics" },
    isDev: () => !production,
  }));
  const module = (await import("./GlobalErrorBoundary")) as unknown as Loaded;
  return module;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function renderFallback(
  GlobalErrorFallback: Loaded["GlobalErrorFallback"],
  error: unknown,
): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<GlobalErrorFallback error={error} />);
  });
  return host;
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = null;
  host?.remove();
  host = null;
  vi.doUnmock("@/core/config");
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("GlobalErrorFallback in production", () => {
  it("renders no <pre> and no technical panel for a Firestore-path error", async () => {
    const { GlobalErrorFallback } = await importBoundary(true);
    const el = await renderFallback(GlobalErrorFallback, new Error(HOSTILE_MESSAGE));

    expect(el.querySelector("pre")).toBeNull();
    expect(el.textContent ?? "").not.toContain("Technical Diagnostic Details");
    // The curated code still renders so support can triage.
    expect(el.textContent ?? "").toContain("FIREBASE_PERM_ERR");
  });

  it("production clipboard text carries no stack, path, URL or UA", async () => {
    const { buildDiagnosticsCopyText } = await importBoundary(true);
    const text = buildDiagnosticsCopyText(
      {
        category: "Firebase Auth",
        errorCode: "FIREBASE_PERM_ERR",
        originalMessage: HOSTILE_MESSAGE,
        technicalDetails: HOSTILE_STACK,
      },
      { includeTechnical: false, online: true, userAgent: HOSTILE_UA, route: "/orders/ord_abc123" },
    );

    expect(text).toContain("FIREBASE_PERM_ERR");
    expect(text).not.toContain("users/abc123");
    expect(text).not.toContain("ord_abc123");
    expect(text).not.toContain("http");
    expect(text).not.toContain("stack");
    expect(text).not.toContain(HOSTILE_UA);
    expect(text).not.toContain(HOSTILE_MESSAGE);
    // Ids are templated, not copied.
    expect(text).toContain("/orders/:id");
  });
});
