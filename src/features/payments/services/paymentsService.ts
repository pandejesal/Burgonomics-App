/**
 * PaymentsService — transport layer.
 *
 * Each method connects to the secure backend payment endpoints:
 *   POST /payments/orders → createOrder
 *   POST /payments/verify → verify
 *
 * SEC-3 / PAY-1 / PAY-4 Lockdown:
 * Client-side self-approving simulations are completely disabled.
 * Orders MUST be created and verified via the backend.
 */
import { delay, fail, ok, type ApiResult } from "@/core/network/http";
import type {
  PaymentOrder,
  PaymentOrderPricing,
  PaymentResult,
  PaymentVerification,
  PaymentStatus,
} from "@/features/payments/models";
import { appConfig } from "@/core/config/env";
import { auth } from "@/core/config/firebase";
import {
  FunctionsBaseNotConfiguredError,
  defaultPaymentsBase,
  normalizeConfiguredBase,
} from "@/core/config/functionsBase";
import { logger } from "@/core/logging/logger";
import { secureStorage, SECURE_KEYS } from "@/core/storage/secureStorage";
import { usePaymentStore } from "@/features/payments/state/paymentStore";
import { IDENTITY_CHANGED_MESSAGE, identityMismatch } from "@/features/auth/utils/identityFence";

/**
 * Refuse before posting if the live Firebase Auth user disagrees with either
 * the caller-pinned account or the store-scoped account (cross-tab switch).
 * A null live user still proceeds so no-token fallback / server 401 rules apply.
 */
function checkPaymentIdentityPin(expectedUid?: string): ApiResult<never> | null {
  const liveUid = auth?.currentUser?.uid ?? null;
  if (expectedUid && liveUid !== null && liveUid !== expectedUid) {
    return fail("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE, false);
  }
  if (identityMismatch(liveUid)) {
    return fail("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE, false);
  }
  return null;
}

/** PAYMENTS_CONTRACT_SPEC §1 enum. The app's `Fulfillment` maps 1:1. */
export type PaymentOrderType = "delivery" | "takeaway" | "dinein";

export type PaymentRecheckOutcome = "paid" | "pending" | "uncaptured";

export interface PaymentRecheckStatus {
  outcome: PaymentRecheckOutcome;
  orderId: string;
}

export interface CreateOrderInput {
  amount: number;
  currency: "INR";
  receipt: string;
  storeId: string;
  /** Legacy alias of `orderType` — kept so pre-contract servers still work. */
  fulfillment: string;
  /** Canonical order type (PAYMENTS_CONTRACT_SPEC §1). */
  orderType?: PaymentOrderType;
  /**
   * Internal Firestore order id created BEFORE the gateway opens
   * (PAYMENTS_CONTRACT_SPEC §1/§3) — the server binds the Razorpay order to
   * it and refuses an already-paid or foreign order.
   */
  orderId?: string;
  /** Pricing inputs the server reprices authoritatively (client amount is display-only). */
  items?: Array<{
    id?: string;
    productId?: string;
    price?: number;
    unitPrice?: number;
    name?: string;
    quantity?: number;
    customizations?: Array<{ price?: number; priceDelta?: number }>;
    modifiers?: Array<{ price?: number; priceDelta?: number }>;
  }>;
  branchId?: string;
  couponCode?: string;
  loyaltyPointsToRedeem?: number;
  /** Delivery-partner tip (₹) — a server-repriced input, like loyalty. */
  tipAmount?: number;
  /**
   * R8/R6: the server-side courier quote (`delivery_fee_quotes/{id}`) this
   * delivery order was priced from. The server refuses a delivery payment
   * without a usable quote, so this is never fabricated and never sent
   * off-delivery.
   */
  deliveryQuoteId?: string;
  /** Stable per checkout: retries reuse the open gateway order, no double charge. */
  idempotencyKey?: string;
  checkoutToken?: string;
  checkoutSnapshot?: Record<string, any>;
}

/**
 * Payment route base. The legacy `VITE_PAYMENTS_API_BASE_URL` wins when a build
 * sets it; otherwise the canonical Cloud Functions base plus `/payments`.
 * `defaultPaymentsBase()` fails closed, so an unconfigured build can no longer
 * fall through to the owner's production project.
 *
 * W12-R1-F4: the configured value is held to the same transport rule as the
 * Functions base (https, or dev-loopback http for the emulator). This URL
 * carries the bearer token, so a remote http base is refused here rather than
 * sent by `fetch` in clear text.
 */
const getPaymentBaseUrl = (): string => {
  const configured = normalizeConfiguredBase(
    appConfig.integrations.paymentsApiBaseUrl,
    "VITE_PAYMENTS_API_BASE_URL",
  );
  if (configured) return configured;
  return defaultPaymentsBase();
};

/**
 * A build with no backend configured cannot be fixed by retrying, so this is
 * reported non-retryable and never as a generic gateway error.
 */
const notConfigured = () =>
  fail(
    "PAYMENTS_NOT_CONFIGURED",
    "Online payments aren't available on this build. Please contact support.",
    false,
  );

/**
 * A Firebase ID token from the live signed-in session, or null when there is
 * no live user (or the SDK could not mint one).
 *
 * W4-R1-F1: this transport used to send the ID token COPIED into secureStorage
 * at sign-in. That copy has a ~1h lifetime and was never refreshed during a
 * long session, so a checkout started later hit the backend with an expired
 * token and answered 401. The live user's token is the only source that
 * rotates. `forceRefresh` asks Firebase for a new token (used for the single
 * 401 replay). Never logged.
 */
async function readLiveIdToken(forceRefresh: boolean): Promise<string | null> {
  try {
    const user = auth.currentUser;
    if (!user) return null;
    const token = await user.getIdToken(forceRefresh);
    return token || null;
  } catch {
    // Offline / refresh rejected — the caller decides how to proceed.
    return null;
  }
}

/**
 * Authorization token for a backend call: the live session first, and the
 * sign-in copy ONLY as a fallback when no live user can answer (a build whose
 * auth binding is not warm yet). The stored copy is never preferred because it
 * goes stale after its TTL and cannot be rotated.
 */
async function resolveIdToken(expectedUid?: string): Promise<string | null> {
  const live = await readLiveIdToken(false);
  if (live) return live;
  // A caller that pinned an account must never borrow the stored copy when the
  // live session is gone: the copy can belong to the PREVIOUS account in this
  // browser (cross-tab switch), and the server would then see that account's
  // token on this order.
  if (expectedUid) return null;
  return secureStorage.get(SECURE_KEYS.ACCESS_TOKEN);
}

async function backendPost<T>(
  path: string,
  body: unknown,
  opts?: { expectedUid?: string },
): Promise<T> {
  // The pin is re-checked at the moment of the fetch, not only when the caller
  // entered: a switch during the quote/refresh window must not post this order
  // under the new account's token.
  const assertPin = (): void => {
    const pin = checkPaymentIdentityPin(opts?.expectedUid);
    if (!pin) return;
    const err: any = new Error((pin as any)?.error?.message || IDENTITY_CHANGED_MESSAGE);
    err.code = "AUTH_CHANGED";
    err.statusCode = 401;
    throw err;
  };
  assertPin();

  const base = getPaymentBaseUrl();

  const token = await resolveIdToken(opts?.expectedUid);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  try {
    const { getAppCheckToken } = await import("@/core/config/firebase");
    const appCheckToken = await getAppCheckToken();
    if (appCheckToken) headers["X-Firebase-AppCheck"] = appCheckToken;
  } catch (err) {
    // Attestation unavailable — server runs monitor mode until enforced.
    // Logged (not silent): a broken attestation path must be visible before
    // enforcement day, or launch-day payments start failing attestation.
    const { logger } = await import("@/core/logging/logger");
    logger.warn("payments.appcheck_unavailable", {
      message: err instanceof Error ? err.message : String(err),
    });
  }

  // Adjust path if base already contains /payments
  const targetUrl = base.endsWith("/payments")
    ? `${base}${path.replace(/^\/payments/, "")}`
    : `${base}${path}`;

  const requestBody = JSON.stringify(body);
  const send = async (
    requestHeaders: Record<string, string>,
  ): Promise<{ res: Response; text: string | undefined }> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), appConfig.api.timeoutMs);
    try {
      const res = await fetch(targetUrl, {
        method: "POST",
        headers: requestHeaders,
        body: requestBody,
        signal: controller.signal,
      });
      // Keep the timer armed until the BODY resolves (matching httpClient):
      // clearing it on headers alone let a server that stalls mid-body hang
      // the payment indefinitely. An abort-driven body failure is a timeout,
      // never an empty-body success.
      let text: string | undefined;
      try {
        text = await res.text();
      } catch (err) {
        if (!controller.signal.aborted) throw err;
        throw new Error(
          "Payment request timed out. Check your connection before retrying — a payment may already be in progress.",
          { cause: err },
        );
      }
      return { res, text };
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(
          "Payment request timed out. Check your connection before retrying — a payment may already be in progress.",
          { cause: err },
        );
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  };

  let { res, text } = await send(headers);

  // W4-R1-F1: a 401 means the backend rejected the bearer token — an expired
  // session is the usual cause. Refresh the LIVE token once (getIdToken(true))
  // and replay the exact same request. Exactly one retry, never a loop; with no
  // live user there is nothing that can rotate, so the original 401 stands.
  if (res.status === 401) {
    const refreshed = await readLiveIdToken(true);
    // The refresh itself can cross an account switch: re-check the pin AFTER it
    // and before the replay, or the original payload would ride the new token.
    assertPin();
    if (refreshed) {
      ({ res, text } = await send({ ...headers, Authorization: `Bearer ${refreshed}` }));
    }
  }

  // The body was read once above (under the timeout) so both success and
  // error paths can use it. Some servers answer with an empty body; treat
  // that as an empty object.
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  // HTTP 202 can be syntactically "ok" (Response.ok is true for 200-299) but
  // here it means TRANSFER_IN_PROGRESS — a *pending*, retryable state, NOT a
  // successful verification and NOT a signature mismatch. Surface it as a typed
  // failure so callers can retry instead of showing a paid-success or false
  // failure message.
  if (res.status === 202) {
    const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
    const err: any = new Error(
      typeof p.error === "string" && p.error.trim()
        ? p.error
        : "Transfer in progress — retry payment verification shortly.",
    );
    err.code = typeof p.code === "string" && p.code.trim() ? p.code : "TRANSFER_IN_PROGRESS";
    err.statusCode = 202;
    const retryHeader = res.headers?.get?.("Retry-After");
    if (retryHeader && Number.isFinite(Number(retryHeader))) {
      err.retryAfterMs = Number(retryHeader) * 1000;
    }
    if (typeof p.retryAfterMs === "number" && Number.isFinite(p.retryAfterMs)) {
      err.retryAfterMs = p.retryAfterMs;
    }
    throw err;
  }

  if (!res.ok) {
    const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
    // Structured refusals arrive either flat (`{ code, error: "…" }`) or as a
    // nested failure envelope (`{ success:false, error:{ code, message } }`).
    // Reading only the flat shape silently dropped the code, and every refusal
    // (e.g. 409 STORE_NOT_LINKED) collapsed into a retryable GATEWAY_ERROR.
    const nested =
      p.error && typeof p.error === "object" ? (p.error as Record<string, unknown>) : null;
    const serverMsg =
      typeof p.error === "string" && p.error.trim()
        ? p.error
        : typeof nested?.message === "string" && nested.message.trim()
          ? nested.message
          : typeof nested?.error === "string" && nested.error.trim()
            ? nested.error
            : `HTTP ${res.status} ${res.statusText} ${text}`.trim();
    const serverCode =
      typeof p.code === "string" && p.code.trim()
        ? p.code
        : typeof nested?.code === "string" && nested.code.trim()
          ? nested.code
          : "";
    const err: any = new Error(serverMsg);
    if (serverCode) err.code = serverCode;
    err.statusCode = res.status;
    throw err;
  }

  return (payload && typeof payload === "object" ? payload : {}) as unknown as T;
}

const PRICING_NUMBER_KEYS = [
  "foodSubtotal",
  "packagingFee",
  "deliveryFee",
  "gst",
  "cgst",
  "sgst",
  "discount",
  "loyaltyDiscount",
  "grandTotal",
  "freeDeliveryThresholdPaise",
] as const;

const PRICING_BOOLEAN_KEYS = ["pricingDegraded", "freeDeliveryApplied"] as const;

/**
 * Carry the server pricing breakdown onto the normalized order. The server
 * echoes `pricing` on both fresh and reused intents; dropping it here left
 * the repository's "never hand back a discounted gateway order" guard reading
 * `undefined` forever. Only finite numbers/booleans survive, so a malformed
 * field can never masquerade as a discount (or hide one behind NaN).
 */
function normalizePricing(raw: Record<string, unknown>): PaymentOrderPricing | undefined {
  const source =
    raw.pricing && typeof raw.pricing === "object" && !Array.isArray(raw.pricing)
      ? (raw.pricing as Record<string, unknown>)
      : typeof raw.discount === "number" && Number.isFinite(raw.discount)
        ? { discount: raw.discount }
        : null;
  if (!source) return undefined;
  const pricing: PaymentOrderPricing = {};
  for (const key of PRICING_NUMBER_KEYS) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) pricing[key] = value;
  }
  for (const key of PRICING_BOOLEAN_KEYS) {
    if (typeof source[key] === "boolean") pricing[key] = source[key];
  }
  const split = source.split;
  if (split && typeof split === "object" && !Array.isArray(split)) {
    const cleanSplit: Record<string, number> = {};
    for (const [key, value] of Object.entries(split)) {
      if (typeof value === "number" && Number.isFinite(value)) cleanSplit[key] = value;
    }
    if (Object.keys(cleanSplit).length > 0) pricing.split = cleanSplit;
  }
  return Object.keys(pricing).length > 0 ? pricing : undefined;
}

export const paymentsService = {
  async createOrder(
    input: CreateOrderInput,
    opts?: { expectedUid?: string },
  ): Promise<ApiResult<PaymentOrder>> {
    const identityErr = checkPaymentIdentityPin(opts?.expectedUid);
    if (identityErr) return identityErr;
    // Fail closed: a gateway order is always bound to exactly one storefront —
    // there is no default outlet. `storeId` is required by the type, but an
    // untyped caller reaches here too, so this runtime check is the real
    // boundary (moved here from the deleted core Razorpay wrapper).
    const storeId = typeof input.storeId === "string" ? input.storeId.trim() : "";
    if (!storeId) {
      return fail(
        "MISSING_STORE",
        "A storefront is required before a payment order can be created.",
        false,
      );
    }

    // NaN <= 0 is false: without the finite check, NaN/Infinity amounts
    // sailed through, serialized as null, and opened ₹0/NaN gateway orders.
    if (!Number.isFinite(input.amount) || input.amount <= 0) {
      return fail("INVALID_AMOUNT", "Order amount must be greater than zero.");
    }

    try {
      // R8: a delivery quote id is only meaningful for a delivery order. It is
      // stripped off-delivery so a stale value can never leak onto a takeaway
      // or dine-in payment (the server would refuse or mis-bill).
      const { deliveryQuoteId, ...rest } = input;
      const isDeliveryOrder = (input.orderType ?? input.fulfillment) === "delivery";
      // `storeId` is written from the validated/trimmed value, never from `rest`.
      const payload = {
        ...(isDeliveryOrder && deliveryQuoteId ? { ...rest, deliveryQuoteId } : rest),
        storeId,
      };
      // PAYMENTS_CONTRACT_SPEC §1: the server answers with canonical names
      // (`razorpayOrderId`, `amountPaise`) plus legacy aliases (`orderId`,
      // `amount` in rupees). Read canonical first, fall back to legacy.
      const raw = await backendPost<Record<string, unknown>>("/createPaymentOrder", payload, {
        expectedUid: opts?.expectedUid,
      });
      const razorpayOrderId = String(raw.razorpayOrderId ?? raw.orderId ?? "");
      const amountPaise =
        typeof raw.amountPaise === "number" && Number.isFinite(raw.amountPaise)
          ? raw.amountPaise
          : typeof raw.amount === "number" && Number.isFinite(raw.amount)
            ? Math.round(raw.amount * 100)
            : undefined;
      const order: PaymentOrder = {
        orderId: razorpayOrderId,
        razorpayOrderId,
        keyId: typeof raw.keyId === "string" ? raw.keyId : "",
        amount:
          typeof raw.amount === "number" && Number.isFinite(raw.amount)
            ? raw.amount
            : (amountPaise ?? 0) / 100,
        amountPaise,
        currency: "INR",
        receipt: typeof raw.receipt === "string" ? raw.receipt : input.receipt,
        meta: (raw.meta as Record<string, unknown> | undefined) ?? undefined,
        pricing: normalizePricing(raw),
      };
      if (!order.orderId) {
        return fail("GATEWAY_ERROR", "The payment gateway returned no order id.", true);
      }
      // A malformed response must never collapse to a ₹0 payable: the adapter
      // would treat that as a zero-due order. The server always sends an
      // integer paise amount for a real gateway order; require it.
      if (
        typeof amountPaise !== "number" ||
        !Number.isSafeInteger(amountPaise) ||
        amountPaise <= 0
      ) {
        return fail("GATEWAY_ERROR", "The payment gateway returned no payable amount.", true);
      }
      return ok(order);
    } catch (err) {
      if (err instanceof FunctionsBaseNotConfiguredError) {
        logger.warn("payments.base_unconfigured");
        return notConfigured();
      }
      const message = err instanceof Error ? err.message : "Payment gateway communication error";
      logger.error("payments.create_order_failed", err as Error);
      // Preserve structured server refusals exactly as the verify path does
      // (same policy: non-retryable codes stay put, only transport/provider
      // failures retry). The transport copies the HTTP body's `code` into
      // err.code, so a 409 ITEM_UNAVAILABLE / ITEM_PRICE_UNVERIFIED must reach
      // the caller instead of being collapsed into a local GATEWAY_ERROR -
      // otherwise the customer-facing curated lists in checkout/payment can
      // never match a server refusal and show a false "try again" for an
      // intentional refusal.
      const serverCode =
        typeof (err as any)?.code === "string" && (err as any).code.trim()
          ? (err as any).code
          : "GATEWAY_ERROR";
      const statusCode = (err as any)?.statusCode;
      const retryable =
        statusCode === 502 || statusCode === 503 || statusCode === 429 || statusCode === undefined;
      return fail(serverCode, message, retryable);
    }
  },

  async verify(
    result: PaymentResult,
    opts?: { expectedUid?: string },
  ): Promise<ApiResult<PaymentVerification>> {
    const identityErr = checkPaymentIdentityPin(opts?.expectedUid);
    if (identityErr) return identityErr;
    if (!result.signature || result.signature === "force_fail") {
      return fail("VERIFICATION_FAILED", "Invalid payment signature.", true);
    }

    // Central attachment for the checkout path (A3-safe): only attach the
    // pending internal id when the gateway order being verified is the one
    // the store bound the internal id to. A mismatch means a stale store and
    // must not be silently rebound — the server then fails closed on the
    // gateway id itself.
    const pendingStore = usePaymentStore.getState();
    const explicitInternal =
      typeof result.internalOrderId === "string" && result.internalOrderId.trim()
        ? result.internalOrderId
        : undefined;
    // Fail closed on a stale store binding (A3): when the in-flight gateway
    // order differs from the one the store bound the internal id to, do NOT
    // reuse either the store's or the (store-derived) caller's internal id.
    const gatewayMatches =
      !pendingStore.gatewayOrderId || pendingStore.gatewayOrderId === result.orderId;
    const internalOrderId = gatewayMatches
      ? (explicitInternal ?? pendingStore.internalOrderId ?? undefined)
      : undefined;
    const enrichedResult: PaymentResult = internalOrderId ? { ...result, internalOrderId } : result;

    const request = () =>
      backendPost<Record<string, unknown>>(
        "/verifyPayment",
        {
          orderId: internalOrderId ?? result.orderId,
          razorpayOrderId: result.orderId,
          razorpayPaymentId: result.paymentId,
          razorpaySignature: result.signature,
          paymentId: result.paymentId,
          signature: result.signature,
          method: result.method,
        },
        { expectedUid: opts?.expectedUid },
      );

    const MAX_TRANSFER_ATTEMPTS = 3;
    // Bounded fallback when the server sends no Retry-After: retrying a 202
    // immediately hammered the split transfer with zero delay.
    const TRANSFER_RETRY_BACKOFF_MS = [500, 1000, 2000] as const;
    let transferAttempt = 0;
    while (true) {
      try {
        // PAYMENTS_CONTRACT_SPEC §2: canonical names bind the gateway payment
        // to the INTERNAL order id (`internalOrderId`), with the pre-contract
        // aliases still present so an older server build keeps working. The
        // server MUST NOT require the order doc to pre-exist — it validates
        // against the payment-intent record keyed by `razorpayOrderId`.
        const raw = await request();
        // Preserve a structured server false result delivered as HTTP 200
        // (legacy envelope), e.g. ORDER_TERMINAL from R06. Do not collapse it
        // into a malformed/verified-false success.
        const serverCode = typeof raw.code === "string" && raw.code.trim() ? raw.code : "";
        if (raw.success !== true && serverCode) {
          const message =
            typeof raw.error === "string" && raw.error.trim()
              ? raw.error
              : "Payment verification failed";
          const retryable = serverCode === "TRANSFER_IN_PROGRESS";
          logger.warn("payments.verify_server_false", { code: serverCode, message });
          return fail(serverCode, message, retryable);
        }
        // Normalize the REAL backend success shape. The backend never returns a
        // `verified` flag: it answers with `success` + `confirmedOrderId` +
        // `paymentId` (+ deliveryOtp/transfer). Never trust an arbitrary
        // success flag on its own — require the confirmed order id (and
        // payment id, when supplied) to match the payment we actually
        // attempted, so a mismatched/stale response fails closed.
        const confirmedOrderId =
          typeof raw.confirmedOrderId === "string" ? raw.confirmedOrderId : "";
        const backendPaymentId =
          typeof raw.paymentId === "string"
            ? raw.paymentId
            : typeof raw.razorpayPaymentId === "string"
              ? raw.razorpayPaymentId
              : undefined;
        const razorpayOrderId =
          typeof raw.razorpayOrderId === "string" ? raw.razorpayOrderId : undefined;
        const deliveryOtp = typeof raw.deliveryOtp === "string" ? raw.deliveryOtp : undefined;

        const requestedInternal = internalOrderId ?? enrichedResult.orderId;
        const backendSuccess = raw.success === true;
        const confirmedMatches =
          confirmedOrderId.length > 0 && confirmedOrderId === requestedInternal;
        const paymentMatches = !backendPaymentId || backendPaymentId === enrichedResult.paymentId;
        const verified = backendSuccess && confirmedMatches && paymentMatches;

        const normalized: PaymentVerification = {
          verified,
          // W9-R1-F8: both ternary branches returned the same string, so the
          // expression only implied a withholding that never happened. The
          // confirmed id is reported as-is; every payment CLAIM is gated on
          // `verified` by the callers (and `deliveryOtp`/`transfer` are
          // withheld below), so the id alone is not treated as proof.
          confirmedOrderId,
          razorpayOrderId,
          paymentId: backendPaymentId,
          deliveryOtp: verified ? deliveryOtp : undefined,
          transfer: verified ? raw.transfer : undefined,
        };
        return ok(normalized);
      } catch (err) {
        if (err instanceof FunctionsBaseNotConfiguredError) {
          logger.warn("payments.verify_base_unconfigured");
          return notConfigured();
        }
        const code = (err as any)?.code;
        const statusCode = (err as any)?.statusCode;
        const message = err instanceof Error ? err.message : "Payment verification failed";

        const isTransferInProgress = code === "TRANSFER_IN_PROGRESS" || statusCode === 202;

        if (isTransferInProgress) {
          transferAttempt += 1;
          // Bounded retry of the SAME request (no new payment) honouring the
          // server's Retry-After / retryAfterMs. Retryable pending on
          // exhaustion rather than a false failure.
          if (transferAttempt < MAX_TRANSFER_ATTEMPTS) {
            const serverRetryMs =
              typeof (err as any)?.retryAfterMs === "number" &&
              Number.isFinite((err as any).retryAfterMs)
                ? (err as any).retryAfterMs
                : 0;
            if (!serverRetryMs) {
              logger.warn("payments.verify_transfer_pending_no_retry_after", {});
            }
            const fallbackMs =
              TRANSFER_RETRY_BACKOFF_MS[
                Math.min(transferAttempt - 1, TRANSFER_RETRY_BACKOFF_MS.length - 1)
              ];
            const retryMs = Math.max(0, Math.min(serverRetryMs || fallbackMs, 5000));
            await delay(retryMs);
            continue;
          }
          logger.warn("payments.verify_transfer_in_progress_exhausted", {
            message,
          });
          return fail("TRANSFER_IN_PROGRESS", message, true);
        }

        // Preserve structured server codes (A2): 401/409/etc. stay
        // non-retryable and keep their code; only transient statuses retry.
        const serverCode = typeof code === "string" && code.trim() ? code : "VERIFY_GATEWAY_ERROR";
        const retryable =
          statusCode === 502 ||
          statusCode === 503 ||
          statusCode === 429 ||
          statusCode === undefined;
        logger.error("payments.verify_failed", err as Error);
        return fail(serverCode, message, retryable);
      }
    }
  },

  /**
   * F1: the payments API exposes ONLY /createPaymentOrder, /verifyPayment,
   * /refund and /webhook. There is no cancellation route, so there is nothing
   * to wait for and nothing to report as "cancelled": any success this method
   * returned was fabricated locally after a bare `delay()`, which let the
   * screen claim a gateway cancellation the backend never performed. Fail
   * closed and say so — no placeholder delay, no guessed endpoint, no I/O.
   */
  async cancel(orderId: string): Promise<ApiResult<null>> {
    void orderId;
    return fail(
      "PAYMENT_CANCEL_UNSUPPORTED",
      "Order cancellation isn't available in the app yet.",
      false,
    );
  },

  /**
   * F1: likewise there is no status read. The previous `ok("waiting")` after a
   * `delay()` was a fabricated live status — it looked like a server answer and
   * could keep a customer "waiting" on a payment whose state nobody had asked
   * about.
   */
  async getStatus(orderId: string): Promise<ApiResult<PaymentStatus>> {
    void orderId;
    return fail(
      "PAYMENT_STATUS_UNAVAILABLE",
      "Live payment status isn't available in the app yet.",
      false,
    );
  },

  /**
   * Server-side payment recheck (`POST /payments/recheckPayment`). Unlike
   * `getStatus` (which never had a backend route), this asks the server to
   * reconcile the payment attempt against live gateway truth.
   *
   * The response is exactly `{ outcome: "paid" | "pending" | "uncaptured", orderId }`.
   * Any malformed body or non-2xx surfaces as an `ApiResult` failure so callers
   * stay fail-closed (keep the do-not-pay guard) unless non-capture is proven.
   */
  async recheckPaymentStatus(
    input: { orderId: string },
    opts?: { expectedUid?: string },
  ): Promise<ApiResult<PaymentRecheckStatus>> {
    const identityErr = checkPaymentIdentityPin(opts?.expectedUid);
    if (identityErr) return identityErr;
    const orderId = typeof input?.orderId === "string" ? input.orderId.trim() : "";
    if (!orderId) {
      return fail(
        "MISSING_CONTEXT",
        "An order reference is required to check payment status.",
        false,
      );
    }

    try {
      const raw = await backendPost<Record<string, unknown>>(
        "/recheckPayment",
        { orderId },
        { expectedUid: opts?.expectedUid },
      );
      const outcome = raw.outcome;
      const responseOrderId = typeof raw.orderId === "string" ? raw.orderId : "";
      if (
        (outcome !== "paid" && outcome !== "pending" && outcome !== "uncaptured") ||
        !responseOrderId
      ) {
        logger.warn("payments.recheck_invalid_response");
        return fail(
          "PAYMENT_RECHECK_INVALID_RESPONSE",
          "We could not confirm the payment status response.",
          true,
        );
      }
      return ok({ outcome, orderId: responseOrderId });
    } catch (err) {
      if (err instanceof FunctionsBaseNotConfiguredError) {
        logger.warn("payments.recheck_base_unconfigured");
        return notConfigured();
      }
      const code = (err as { code?: unknown })?.code;
      const serverCode = typeof code === "string" && code.trim() ? code : "PAYMENT_RECHECK_FAILED";
      const statusCode = (err as { statusCode?: unknown })?.statusCode;
      const message =
        err instanceof Error ? err.message : "We could not check the payment status right now.";
      const retryable =
        statusCode === 502 || statusCode === 503 || statusCode === 429 || statusCode === undefined;
      logger.warn("payments.recheck_failed", { code: serverCode });
      return fail(serverCode, message, retryable);
    }
  },
};

/**
 * Codes that describe a payment outcome where no money was captured /
 * authorization is missing or invalid. Only these may drive `markPaymentFailed`
 * from the verify fail-closed arm: default/uncertain/captured-possible
 * outcomes must never downgrade an order's payment state. Treat any other code
 * (including the absence of a code) as a pending/sync state, not a failure.
 *
 * A08 B1 (C01): the signature codes were removed. `INVALID_SIGNATURE`,
 * `VERIFICATION_FAILED` and `SIGNATURE_MISMATCH` only prove an HMAC mismatch
 * (the server answers 401 without ever reading capture state), so a genuinely
 * captured payment whose callback was truncated/replayed answers identically —
 * treating it as "proven uncaptured" invited a re-pay on taken money. They now
 * fall through to the reconciliation path in `resolveVerifyOutcome`.
 *
 * `PAYMENT_NOT_CAPTURED` stays here (it IS a live-fetch proof of non-capture)
 * but `resolveVerifyOutcome` still routes it to reconciliation: `awaiting_
 * capture` means an authorization may be held and capture later, so no new
 * payment is offered automatically (A08 P4).
 */
export const UNCAPTURED_PAYMENT_ERROR_CODES = new Set<string>([
  "PAYMENT_NOT_CAPTURED",
  "PAYMENT_FAILED",
  "PAYMENT_DECLINED",
  "PAYMENT_NOT_AUTHORIZED",
]);

export function isUncapturedPaymentError(code: unknown): boolean {
  return typeof code === "string" && UNCAPTURED_PAYMENT_ERROR_CODES.has(code);
}
