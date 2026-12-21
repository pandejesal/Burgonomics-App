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
 *     to the OS (`openExternally`), close the fullscreen dialog (success or
 *     not — never strand the customer on a blank black popup), toast when no
 *     app can handle it, and consume the navigation (`return true`).
 *  2. The `BurgonomicsPrint` bridge belongs to the locally-written receipt
 *     document only: it is attached lazily in `onPageStarted` for local
 *     documents (`shouldAttachPrintBridge`) — never at creation, so payment
 *     popups that open straight onto a network URL never carry it — and
 *     stripped on the first network navigation
 *     (`shouldDetachPrintBridge` + `removeJavascriptInterface`). `ReceiptPrinter`
 *     exposes exactly one `@JavascriptInterface` method (`print()` — no data
 *     access: no cookies, DOM, or storage reads).
 *
 * The wiring assertions below are order-sensitive on purpose: a decoy comment
 * containing the same tokens must NOT satisfy them (proven by the negative
 * controls in each test).
 */
const root = process.cwd();
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8");

const MAIN_ACTIVITY = "android/app/src/main/java/com/burgonomics/MainActivity.java";

/** Body of `onPageStarted` in MainActivity.java (the anonymous WebViewClient's). */
function onPageStartedBody(src: string): string {
  const match = src.match(
    /void onPageStarted\(WebView view, String url, Bitmap favicon\) \{([\s\S]*?)\n {16}\}/,
  );
  if (!match) throw new Error("onPageStarted override not found in MainActivity.java");
  return match[1];
}

/** Body of the `"http".equals(scheme)` branch of shouldOverrideUrlLoading. */
function httpBranchBody(src: string): string {
  const start = src.indexOf('if ("http".equals(scheme)) {');
  if (start === -1) throw new Error("http branch not found in MainActivity.java");
  const end = src.indexOf("if (isInternalScheme", start);
  if (end === -1 || end < start) throw new Error("http branch end not found");
  return src.slice(start, end);
}

/**
 * True only when `body` wires the bridge correctly: the detach check guards
 * the removal, and the attach check guards the single lazy attachment, in
 * that order. Token presence alone is not enough.
 */
function bridgeWiringHolds(body: string): boolean {
  const detachCheck = body.indexOf("shouldDetachPrintBridge(");
  const removal = body.indexOf("removeJavascriptInterface(PRINT_BRIDGE_NAME)");
  const attachCheck = body.indexOf("mayAttachPrintBridge(");
  const attach = body.indexOf("addJavascriptInterface(new ReceiptPrinter(");
  return (
    detachCheck !== -1 &&
    removal !== -1 &&
    attachCheck !== -1 &&
    attach !== -1 &&
    detachCheck < removal &&
    removal < attachCheck &&
    attachCheck < attach
  );
}

/**
 * True only when the `http` branch hands the URL to the OS, closes the
 * dialog either way, toasts when nothing can open it, consumes the
 * navigation, and never falls through to the in-popup load.
 */
function httpBranchHolds(branch: string): boolean {
  return (
    branch.includes("openExternally(url)") &&
    branch.includes("dialog.dismiss()") &&
    branch.includes("Toast.") &&
    branch.includes("return true;") &&
    !branch.includes("return false")
  );
}

describe("popup WebView navigation + bridge pins", () => {
  it("hands http: to the OS browser, closes the dialog, and never loads it in-popup", () => {
    const src = read(MAIN_ACTIVITY);
    const branch = httpBranchBody(src);
    expect(httpBranchHolds(branch)).toBe(true);
    // ...and http must never share the https in-popup fallthrough.
    expect(src).not.toMatch(/if\s*\([^{}]*"http"\.equals\(scheme\)[^{}]*\|\|/s);
  });

  it("proves the http-branch check is not presence-only (decoy fails it)", () => {
    // Same tokens, wrong wiring: external open without dismissing, and a
    // fallthrough to the in-popup load. Must NOT satisfy the branch rules.
    const decoy = `if ("http".equals(scheme)) {
      openExternally(url);
      return false;
    }`;
    expect(decoy).toContain("openExternally(url)");
    expect(httpBranchHolds(decoy)).toBe(false);
  });

  it("gates the print bridge on the app-opened popup as well as the scheme", () => {
    const src = read(MAIN_ACTIVITY);
    const body = onPageStartedBody(src);
    expect(body).toContain("!mayExposePrintBridge");
    expect(body).toContain("mayAttachPrintBridge(mayExposePrintBridge, scheme)");
  });

  it("wires the print bridge inside onPageStarted: detach-then-lazy-attach, in order", () => {
    const src = read(MAIN_ACTIVITY);
    const body = onPageStartedBody(src);
    expect(bridgeWiringHolds(body)).toBe(true);
  });

  it("proves the wiring check is not presence-only (decoy fails it)", () => {
    // All four tokens present, but as a comment plus a wrong-name removal —
    // no guarded wiring at all.
    const decoy = `// shouldDetachPrintBridge considered here
      view.removeJavascriptInterface("OtherBridge"); // mayAttachPrintBridge
      // addJavascriptInterface(new ReceiptPrinter(`;
    expect(decoy).toContain("shouldDetachPrintBridge");
    expect(decoy).toContain("removeJavascriptInterface");
    expect(decoy).toContain("mayAttachPrintBridge");
    expect(decoy).toContain("addJavascriptInterface(new ReceiptPrinter(");
    expect(bridgeWiringHolds(decoy)).toBe(false);
  });

  it("attaches the bridge exactly once, lazily — never at popup creation", () => {
    const src = read(MAIN_ACTIVITY);
    // Exactly one attachment site in the whole file...
    expect(src.match(/addJavascriptInterface\(/g)?.length ?? 0).toBe(1);
    // ...and it lives INSIDE the onPageStarted body (position-after-signature
    // alone would also match the old creation-time call, which sits later in
    // the file — containment is the real pin).
    const body = onPageStartedBody(src);
    expect(body).toContain("addJavascriptInterface(new ReceiptPrinter(");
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
