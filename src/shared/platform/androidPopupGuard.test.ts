import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * CI-checkable pins for the Razorpay popup's navigation + JS-bridge policy
 * (`android/.../MainActivity.java`). The Android build cannot run on CI
 * agents without the SDK, so these guard the source the same way
 * native-config.pins.test.ts guards the manifest: if the Java regresses, the
 * unit suite goes red.
 *
 *  1. `http:` is never loaded in-popup. Bank/OTP pages are HTTPS and an http:
 *     document is network-modifiable, so the `http` branch must hand the URL
 *     to the OS (`openExternally`) and consume it (`return true`) — never
 *     fall through to the in-popup `return false` that `https` uses to keep
 *     `window.opener` alive.
 *  2. The `BurgonomicsPrint` bridge belongs to the locally-written receipt
 *     document only: it is stripped on the first network navigation
 *     (`onPageStarted` + `removeJavascriptInterface`), and `ReceiptPrinter`
 *     exposes exactly one `@JavascriptInterface` method (`print()` — no data
 *     access: no cookies, DOM, or storage reads).
 */
const root = process.cwd();
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8");

const MAIN_ACTIVITY = "android/app/src/main/java/com/burgonomics/MainActivity.java";

describe("popup WebView navigation + bridge pins", () => {
  it("hands http: to the OS browser instead of loading it in-popup", () => {
    const src = read(MAIN_ACTIVITY);
    // The http branch must consume the navigation externally...
    expect(src).toMatch(
      /if\s*\(\s*"http"\.equals\(scheme\)\)\s*\{[^}]*openExternally\(url\)[^}]*return true;/s,
    );
    // ...and http must never share the https in-popup fallthrough.
    expect(src).not.toMatch(/if\s*\([^{}]*"http"\.equals\(scheme\)[^{}]*\|\|/s);
  });

  it("strips the print bridge on the first network navigation", () => {
    const src = read(MAIN_ACTIVITY);
    expect(src).toContain("removeJavascriptInterface");
    expect(src).toContain("shouldDetachPrintBridge");
    expect(src).toContain("onPageStarted");
    // The bridge is still attached for the locally-written receipt document
    // (popup boots on about:blank), but the detach path must exist alongside.
    expect(src).toContain("addJavascriptInterface");
  });

  it("exposes exactly one bridge method: print() with no data access", () => {
    const src = read(MAIN_ACTIVITY);
    expect(src.match(/@JavascriptInterface/g)?.length ?? 0).toBe(1);
    expect(src).toMatch(/public void print\(\)/);
  });

  it("never falls back to location.href on the deep-link path", () => {
    // Deep links resolve through resolveAppUrl + pushState only; an
    // attacker-controlled URL must never reach an assignment that navigates.
    for (const rel of [
      "src/shared/platform/mobileBootstrap.ts",
      "src/shared/platform/pushNotifications.ts",
    ]) {
      expect(read(rel), `${rel} must not navigate via location.href`).not.toContain(
        "location.href",
      );
    }
  });
});
