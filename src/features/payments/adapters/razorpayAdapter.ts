/**
 * Razorpay adapter — interface + implementation.
 *
 * Runs in two honest modes — LIVE and TEST — plus one gateway-free path:
 *
 *   - Live mode — when the key is a `rzp_live_*` publishable key, the
 *      Razorpay Checkout script is injected and a real payment modal is
 *      opened.
 *   - Test mode — `rzp_test_*` keys are accepted outside production builds
 *      (dev server/debug shell, an explicit `--mode staging` bundle (CUS-08),
 *      or anywhere `!isProductionBuild()`). The key gate is unchanged; what
 *      is DEV-only is the *simulated* success callback below. A plain
 *      `vite build` (no `--mode` flag resolves to MODE "production") and
 *      `--mode production` builds reject test keys and fail closed —
 *      a live key is mandatory there.
 *   - Zero-charge orders (`amount === 0`, e.g. fully discounted / reward
 *     credits) never touch the gateway: checkout fails closed and the caller
 *     confirms them through the server's zero-due cash path instead.
 *
 * Only a DEV bundle (`import.meta.env.DEV`) ever simulates the success
 * callback instead of opening a real modal — Vite drops that branch from
 * release bundles at compile time, so a shipped build can never mark an
 * order paid without money moving.
 *
 * ⚠️  SECURITY
 *   - Never hold or reference the Razorpay SECRET key on the client.
 *   - Signature verification is always performed on the backend; the
 *     adapter only forwards the signed result envelope.
 *   - Only the publishable `keyId` reaches the client.
 *   - Production builds REQUIRE a live key (`rzp_live_*`); test keys are
 *     rejected at every entry point.
 */
import type {
  PaymentMethod,
  PaymentOrder,
  PaymentResult,
} from "@/core/integrations/razorpay/types";
import { appConfig, isStagingBuild } from "@/core/config/env";
import { logger } from "@/core/logging/logger";
import { isAndroid } from "@/shared/platform/platform";

export interface RazorpayInitInput {
  order: PaymentOrder;
  prefill?: { name?: string; email?: string; contact?: string };
  theme?: { color?: string };
  /** Internal order id and owner uid saved in the pre-open crash breadcrumb. */
  internalOrderId?: string;
  uid?: string;
}

export interface RazorpayHandlers {
  onSuccess: (result: PaymentResult) => void;
  onFailure: (err: { code: string; description: string; source?: string }) => void;
  onCancel: () => void;
  onExternalWallet?: (walletName: string) => void;
  /**
   * Soft bridge-stall signal: fired ONCE when an app-switch return shows no
   * gateway callback within the grace window, or the absolute modal timeout
   * elapses with no callback. Never fired after onSuccess/onFailure/onCancel,
   * never closes the modal, and NEVER suppresses a later genuine callback.
   */
  onBridgeStalled?: () => void;
}

export interface RazorpayAdapter {
  readonly name: "razorpay";
  initialize(input: RazorpayInitInput): Promise<void>;
  openCheckout(handlers: RazorpayHandlers, method?: PaymentMethod): Promise<void>;
}

const SDK_SRC = "https://checkout.razorpay.com/v1/checkout.js";
/** Internal sentinel the core wrapper passes when no key is configured. */
const PLACEHOLDER_KEY_ID = "rzp_test_placeholder";

type Ctor = new (options: Record<string, unknown>) => { open: () => void };
declare global {
  interface Window {
    Razorpay?: Ctor;
  }
}

let sdkPromise: Promise<Ctor | null> | null = null;
function loadSdk(): Promise<Ctor | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  if (window.Razorpay) {
    return Promise.resolve(window.Razorpay);
  }
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise<Ctor | null>((resolve) => {
    const s = document.createElement("script");
    s.src = SDK_SRC;
    s.async = true;
    s.onload = () => {
      const ok = Boolean(window.Razorpay);
      if (!ok) logger.warn("razorpay.sdk_missing_after_load");
      resolve(window.Razorpay ?? null);
    };
    s.onerror = () => {
      sdkPromise = null;
      logger.error("razorpay.sdk_load_failed", new Error("Checkout script failed to load"));
      resolve(null);
    };
    document.head.appendChild(s);
  });
  return sdkPromise;
}

// ── Environment helpers ────────────────────────────────────────────────
// `process` is NOT guaranteed in the browser bundle: Vite statically
// replaces only `process.env.NODE_ENV`, so every other `process.env.*`
// reference must be guarded — otherwise it throws ReferenceError at
// runtime in a real browser / device build.

const readProcessEnv = (): Record<string, string | undefined> | null => {
  if (typeof process === "undefined") return null;
  try {
    return process.env;
  } catch {
    return null;
  }
};

/** True inside Vitest (or any runner advertising NODE_ENV=test). */
const isTestRunnerEnv = (): boolean => {
  const env = readProcessEnv();
  return env?.VITEST === "true" || env?.NODE_ENV === "test";
};

/** True for production bundles (`import.meta.env` first, Node/test fallback). */
const isProductionBuild = (): boolean => {
  if (import.meta.env?.PROD === true || import.meta.env?.MODE === "production") {
    return true;
  }
  return readProcessEnv()?.NODE_ENV === "production";
};

/**
 * CUS-08: the build/runtime facts the test-key gate depends on. Pure form
 * exported for the regression test; `allowsTestKeys()` below feeds it the real
 * values.
 *
 * `staging` is the ONE new input: an explicit `--mode staging` bundle
 * (`npm run build:mobile:staging`) is a release build yet legitimately runs on
 * a Razorpay TEST key because staging cannot move real money. It does not
 * loosen `productionBuild` (which stays the gate for mocks/demo paths) — a
 * plain `vite build` (no flag → MODE "production") keeps refusing test keys.
 */
export interface TestKeyGateContext {
  testRunner: boolean;
  staging: boolean;
  dev: boolean;
  productionBuild: boolean;
}

export const testKeysAllowedForBuild = (ctx: TestKeyGateContext): boolean =>
  ctx.testRunner || ctx.staging || ctx.dev || !ctx.productionBuild;

/**
 * C2 (session 20261129): the mirror rule. A staging bundle must never open a
 * real-money checkout. The boot verdict (`razorpayKeyVerdict`) already refuses a
 * live VITE_RAZORPAY_KEY_ID on staging, but the modal actually opens with the
 * SERVER-supplied `order.keyId`, which that verdict never sees. A staging
 * backend provisioned with live credentials would otherwise charge a real card
 * for an order the staging kitchen never fulfils.
 */
export const liveKeysAllowedForBuild = (ctx: { staging: boolean }): boolean => !ctx.staging;

const allowsLiveKeys = (): boolean => liveKeysAllowedForBuild({ staging: isStagingBuild() });

/**
 * Test (`rzp_test_*`) publishable keys are allowed in a test runner, a dev
 * server/debug shell, an explicit staging build (CUS-08), or anywhere the
 * bundle is NOT a production build. The gate is the BUILD (import.meta.env),
 * not the configured `VITE_APP_ENV`: a release bundle that forgot to set it
 * used to sail through the old `appConfig.env !== "production"` escape
 * hatch and open real checkout with a test key. Production builds still
 * refuse test keys — a live key is mandatory there.
 */
const allowsTestKeys = (): boolean =>
  testKeysAllowedForBuild({
    testRunner: isTestRunnerEnv(),
    staging: isStagingBuild(),
    dev: import.meta.env?.DEV === true,
    productionBuild: isProductionBuild(),
  });

const hasBrowser = (): boolean => typeof window !== "undefined" && typeof document !== "undefined";

const isLiveKey = (keyId?: string): boolean => !!keyId && keyId.startsWith("rzp_live_");

/** A genuine test key — the internal `rzp_test_placeholder` sentinel excluded. */
const isTestKeyId = (keyId?: string): boolean =>
  !!keyId && keyId.startsWith("rzp_test_") && keyId !== PLACEHOLDER_KEY_ID;

/** Key is good enough to initialise the SDK for. Exported for the key-gate tests. */
export const isUsableKeyId = (keyId?: string): boolean => {
  if (isLiveKey(keyId)) return allowsLiveKeys();
  if (isTestKeyId(keyId)) return allowsTestKeys();
  // Placeholder sentinel: only tolerable where no real modal can open.
  return keyId === PLACEHOLDER_KEY_ID && isTestRunnerEnv();
};

/** A real Razorpay checkout modal may be opened with this key. */
const canOpenRealCheckout = (keyId?: string): boolean => {
  if (!hasBrowser()) return false;
  if (isLiveKey(keyId)) return allowsLiveKeys();
  return isTestKeyId(keyId) && allowsTestKeys();
};

/** Canonical payable amount in paise; the server's paise field wins. */
const payablePaiseOf = (order: PaymentOrder): number =>
  typeof order.amountPaise === "number" && Number.isFinite(order.amountPaise)
    ? order.amountPaise
    : Math.round(order.amount * 100);

/** Fully discounted / reward-credit orders never reach the gateway. */
const isZeroCharge = (order: PaymentOrder): boolean => payablePaiseOf(order) === 0;

/**
 * Pure checkout-option builder for the real Razorpay modal. Exported so the
 * Android-netbanking regression test can drive the genuine option shape
 * without opening a modal (or stubbing the environment): `openCheckout`
 * simulates in DEV bundles and the simulation never reaches this builder.
 */
export function buildCheckoutOptions(init: RazorpayInitInput): Record<string, unknown> {
  const options: Record<string, unknown> = {
    key: init.order.keyId,
    // Canonical gateway amount is paise (contract §1) — only fall back
    // to the rupees field (and its rounding) when the server sent none.
    amount: init.order.amountPaise ?? Math.round(init.order.amount * 100),
    currency: init.order.currency,
    name: "Burgonomics",
    description: "Burgonomics — 100% Pure Veg Burgers",
    // Served from public/ root: `public/burgonomics-logo.png`. A path outside
    // public/ (/brand/…) 404s inside the checkout modal, so the brand mark
    // would silently fall back to Razorpay's placeholder.
    image: "/burgonomics-logo.png",
    prefill: init.prefill,
    theme: { color: init.theme?.color ?? "#0E4825" },
    // OWNER-REPORT 2026-11-20 / payments.md Defect 4: on Android native,
    // Razorpay's netbanking opens the bank page in a popup / intent
    // redirect that the Capacitor WebView blocks (there is no Browser
    // bridge in this shell), so the sheet hangs or closes before the bank.
    // Hiding ONLY netbanking keeps cards, UPI and wallets working, and is
    // the documented mitigation until the bridge exists and has been
    // verified on a device. Web and iOS are untouched.
    ...(isAndroid() ? { config: { display: { hide: [{ method: "netbanking" }] } } } : {}),
  };
  if (/^order_[A-Za-z0-9]{14}$/.test(init.order.orderId)) {
    options.order_id = init.order.orderId;
  }
  return options;
}

// Preload the SDK as soon as a usable key is present so first-payment latency is low.
if (typeof window !== "undefined" && appConfig.integrations.razorpayKeyId) {
  const keyId = appConfig.integrations.razorpayKeyId;
  if (isTestKeyId(keyId) && !allowsTestKeys()) {
    // Production bundle carrying a test key: never preload it, and never
    // throw at module scope (a throw here aborts the entire app boot —
    // blank screen, React never mounts). initialize()/openCheckout() fail
    // closed at use-time; log loudly so the misconfiguration is fixed.
    console.error(
      "[Razorpay] FATAL: Production build cannot use test keys (rzp_test_*). " +
        "Set VITE_RAZORPAY_KEY_ID to a live key (rzp_live_*) before shipping.",
    );
  } else {
    void loadSdk();
  }
} else if (typeof window !== "undefined") {
  // No BUILD-time publishable key: warn instead of throwing at module scope — a
  // throw here aborts the entire app boot (blank screen, React never mounts).
  // The modal does NOT depend on this value: it opens with the SERVER-supplied
  // `order.keyId` (initialize/openCheckout gate on that), so a missing build key
  // costs only the SDK preload and the pre-payment TEST/LIVE banner signal.
  // initialize() still rejects at use-time when the server sends no usable key.
  console.warn(
    "[Razorpay] No build-time publishable key configured (VITE_RAZORPAY_KEY_ID). " +
      "Checkout still opens with the server-supplied order key; only the SDK preload is skipped.",
  );
}

let currentInit: RazorpayInitInput | null = null;

export const razorpayAdapter: RazorpayAdapter = {
  name: "razorpay",

  async initialize(input) {
    currentInit = input;
    const order = input.order;

    // Zero-charge orders: nothing to load, nothing to validate — the
    // checkout completes gateway-free in openCheckout().
    if (isZeroCharge(order)) {
      logger.info("razorpay.zero_charge_skip_gateway", { orderId: order.orderId });
      return;
    }

    if (!isUsableKeyId(order.keyId)) {
      throw new Error(
        "[Razorpay] Invalid order configuration: missing or invalid publishable key.",
      );
    }

    // Live AND (non-production) test keys preload the real SDK, so dev
    // servers and debug APKs get the genuine checkout flow. Test runners
    // have no `window` — loadSdk() resolves null there without touching
    // the network.
    await loadSdk();
  },

  async openCheckout(handlers, method = "upi") {
    const init = currentInit;
    if (!init) {
      handlers.onFailure({
        code: "NOT_INITIALIZED",
        description: "Payment session not initialised.",
      });
      return;
    }

    // 1. Zero-due orders are confirmed by the server's zero-due cash path
    //    (`createCashOrder({ zeroDueOnly: true })`), never by a fake gateway
    //    envelope. A client-side "payment" here would carry a signature the
    //    server cannot verify, so fail closed and point at the real path.
    if (isZeroCharge(init.order)) {
      handlers.onFailure({
        code: "ZERO_DUE_SERVER_CONFIRMATION_REQUIRED",
        description: "A zero-due order is confirmed by the server, not the payment gateway.",
        source: "client",
      });
      return;
    }

    // 2. DEV bundles never open a real modal — simulate the success
    //    callback so the surrounding flow stays end-to-end testable (test
    //    runners execute the dev build). The gate is strictly
    //    `import.meta.env.DEV`, which Vite replaces at compile time: release
    //    bundles drop this branch entirely, so a shipped build can never
    //    mark an order paid without money moving — even if a CI
    //    misconfiguration sets NODE_ENV=test there.
    if (import.meta.env?.DEV === true) {
      logger.info("razorpay.test_runner_simulation", { orderId: init.order.orderId });
      handlers.onSuccess({
        orderId: init.order.orderId,
        paymentId: "pay_test_simulated",
        signature: "simulated_test_sig",
        method,
      });
      return;
    }

    // 3. Real browser / device checkout — reachable only in release bundles
    //    (the DEV simulation above returns first everywhere else): staging
    //    with test keys against the Razorpay TEST dashboard, production with
    //    live keys only.
    if (canOpenRealCheckout(init.order.keyId)) {
      const Ctor = await loadSdk();
      if (!Ctor) {
        handlers.onFailure({
          code: "SDK_LOAD_FAILED",
          description: "Could not load Razorpay Checkout.",
        });
        return;
      }
      // Razorpay dismisses the modal after `payment.failed` too, so onCancel
      // must not fire (and downgrade) a real failure — the caller's failure
      // copy/CTA is the honest surface.
      let failureReported = false;
      // `succeededRef` semantics: onSuccess is delivered at most once, and a
      // late genuine `handler` with a signature is STILL delivered after a
      // bridge-stall notification.
      let succeeded = false;
      let settled = false;
      let stalledNotified = false;
      let hiddenAt: number | null = null;
      let lastHiddenDurationMs = 0;
      let returnStallTimer: ReturnType<typeof setTimeout> | null = null;
      let absoluteStallTimer: ReturnType<typeof setTimeout> | null = null;

      const MIN_APP_SWITCH_HIDDEN_MS = 3_000;
      const RETURN_CALLBACK_GRACE_MS = 8_000;
      const ABSOLUTE_MODAL_TIMEOUT_MS = 180_000;
      // Best-effort WebView OS-kill marker (mirrors OPEN_MODAL_MARKER_KEY in
      // paymentRecovery.ts; kept inline so the adapter pulls in no store/service
      // dependency graph). Removed on first settle.
      const OPEN_MODAL_MARKER_KEY = "burg.rzp.openModal";

      const clearOpenModalMarker = () => {
        try {
          sessionStorage.removeItem(OPEN_MODAL_MARKER_KEY);
        } catch {
          // Storage unavailable (WebView policy / private mode) — non-fatal.
        }
      };

      const stopBridgeWatch = () => {
        if (returnStallTimer !== null) {
          clearTimeout(returnStallTimer);
          returnStallTimer = null;
        }
        if (absoluteStallTimer !== null) {
          clearTimeout(absoluteStallTimer);
          absoluteStallTimer = null;
        }
        if (hasBrowser()) {
          document.removeEventListener("visibilitychange", onVisibilityChange);
        }
      };

      const notifyBridgeStalled = () => {
        // Once per modal, and never after a terminal gateway callback.
        if (stalledNotified || settled || succeeded || failureReported) return;
        stalledNotified = true;
        stopBridgeWatch();
        // Deliberately do NOT call rzp.close(): the user may still be mid-flow
        // in the modal, and a late genuine `handler` must still reach us.
        handlers.onBridgeStalled?.();
      };

      const onVisibilityChange = () => {
        if (stalledNotified || settled || succeeded || failureReported) return;
        if (document.visibilityState === "hidden") {
          hiddenAt = Date.now();
          if (returnStallTimer !== null) {
            clearTimeout(returnStallTimer);
            returnStallTimer = null;
          }
          return;
        }
        if (hiddenAt !== null) {
          lastHiddenDurationMs = Date.now() - hiddenAt;
          hiddenAt = null;
          if (lastHiddenDurationMs >= MIN_APP_SWITCH_HIDDEN_MS && returnStallTimer === null) {
            returnStallTimer = setTimeout(() => {
              returnStallTimer = null;
              notifyBridgeStalled();
            }, RETURN_CALLBACK_GRACE_MS);
          }
        }
      };

      if (hasBrowser()) {
        document.addEventListener("visibilitychange", onVisibilityChange);
      }

      const options: Record<string, unknown> = {
        ...buildCheckoutOptions(init),
        modal: {
          ondismiss: () => {
            clearOpenModalMarker();
            settled = true;
            stopBridgeWatch();
            if (!failureReported && !succeeded) handlers.onCancel();
          },
        },
        handler: (resp: {
          razorpay_order_id?: string;
          razorpay_payment_id: string;
          razorpay_signature?: string;
        }) => {
          clearOpenModalMarker();
          settled = true;
          stopBridgeWatch();
          if (succeeded) return;
          // A gateway success with no signature cannot be verified by the
          // server. Fail closed here instead of forwarding a sentinel that
          // turns a gateway anomaly into a backend auth error.
          if (!resp.razorpay_signature) {
            if (failureReported) return;
            failureReported = true;
            handlers.onFailure({
              code: "SIGNATURE_MISSING",
              description:
                "Razorpay did not return a payment signature. The payment was not confirmed.",
              source: "gateway",
            });
            return;
          }
          succeeded = true;
          const orderId = resp.razorpay_order_id ?? init.order.orderId;
          handlers.onSuccess({
            orderId,
            paymentId: resp.razorpay_payment_id,
            signature: resp.razorpay_signature,
            method,
          });
        },
      };
      const rzp = new Ctor(options) as {
        open: () => void;
        on?: (event: string, cb: (payload: unknown) => void) => void;
      };
      rzp.on?.("payment.failed", (payload: unknown) => {
        clearOpenModalMarker();
        if (failureReported || succeeded) return;
        failureReported = true;
        settled = true;
        stopBridgeWatch();
        const err =
          (
            payload as {
              error?: { code?: string; description?: string; reason?: string; source?: string };
            }
          )?.error ?? {};
        const code = err.code ?? "PAYMENT_FAILED";
        const description = err.description ?? err.reason ?? "Payment could not be completed.";
        handlers.onFailure({ code, description, source: err.source });
      });
      try {
        sessionStorage.setItem(
          OPEN_MODAL_MARKER_KEY,
          JSON.stringify({
            gatewayOrderId: init.order.orderId,
            at: Date.now(),
            ...(typeof init.internalOrderId === "string" && init.internalOrderId.trim()
              ? { internalOrderId: init.internalOrderId.trim() }
              : {}),
            ...(typeof init.uid === "string" && init.uid.trim() ? { uid: init.uid.trim() } : {}),
          }),
        );
      } catch {
        // Storage unavailable — marker is best-effort only.
      }
      absoluteStallTimer = setTimeout(() => {
        absoluteStallTimer = null;
        notifyBridgeStalled();
      }, ABSOLUTE_MODAL_TIMEOUT_MS);
      try {
        rzp.open();
      } catch (err) {
        stopBridgeWatch();
        clearOpenModalMarker();
        throw err;
      }
      return;
    }

    // 4. No usable key (production with a test key, missing key, or the
    //    placeholder sentinel in a real browser) — fail closed.
    throw new Error(
      "[Razorpay] No valid publishable key configured. " +
        "Set VITE_RAZORPAY_KEY_ID to a live key (rzp_live_*) before attempting payment.",
    );
  },
};
