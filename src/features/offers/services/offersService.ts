import { fail, ok, type ApiFailure, type ApiResult } from "@/core/network/http";
import { fetchWithTimeout } from "@/core/network/fetchWithTimeout";
import { appConfig } from "@/core/config/env";
import { auth } from "@/core/config/firebase";
import { FunctionsBaseNotConfiguredError, functionsApiRoot } from "@/core/config/functionsBase";
import { secureStorage, SECURE_KEYS } from "@/core/storage/secureStorage";
import type { AppliedOffer, Offer, OfferBundle } from "@/features/offers/models";
import type { Fulfillment } from "@/features/stores/models/Store";

/**
 * The coupon authority's client. NOTHING here computes a discount.
 *
 * Audit 2026-11-20 §1.6: this file used to read the `petpooja_offers`
 * collection (which no backend code ever wrote), fall back to hardcoded sample
 * offers, and preview a discount with local arithmetic — while the server that
 * charged the order read a DIFFERENT collection (`coupons`). A customer could be
 * shown "You saved ₹150" and then be charged full price. Both client-side
 * sources are gone: the app asks the server for the code's value and shows what
 * the server says.
 *
 *   GET  /coupons/available  → the offers screen's list
 *   POST /coupons/quote      → validate a code against the real cart
 */

const REFRESH_INTERVAL_SECONDS = 300;

export interface ListOffersInput {
  storeId?: string;
  fulfillment?: Fulfillment;
}

export interface CouponLine {
  productId: string;
  quantity: number;
  price?: number;
  /** Priced selections (option ids), so the server prices the same basket (M9). */
  customizations?: unknown[];
  modifiers?: unknown[];
}

export interface ApplyOfferInput {
  offerId?: string;
  code?: string;
  storeId?: string;
  /**
   * W11-R1-F6: no `fulfillment` here. `POST /coupons/quote` (couponQuoteSchema)
   * accepts only code/branchId/storeId/items, so a fulfillment passed through
   * this input was silently dropped. The cart still requires a fulfillment to
   * know the order context locally, but it is not part of this transport.
   */
  /** Legacy field, kept for callers. The server prices the cart itself. */
  subtotal?: number;
  /** The cart lines, so the SERVER can price the basket. */
  lines?: CouponLine[];
}

/** The server's answer for one code. Never a client-computed number. */
export interface CouponQuoteResult {
  valid: boolean;
  code: string;
  title: string;
  discount: number;
  subtotal: number;
  totalAfterDiscount: number;
  message: string;
  reason: string;
}

interface AvailableCouponDto {
  code: string;
  title: string;
  discountType: "percent" | "flat";
  value: number;
  maxDiscount: number | null;
  minOrder: number;
  validToMs: number | null;
}

/**
 * The coupon routes live on the same API host as the server-owned routes, not
 * under `/payments`. `functionsApiRoot()` strips the legacy payments segment and
 * fails closed when the build configured no backend — the baked-in production
 * project is gone.
 */
function apiBase(): string {
  return functionsApiRoot(appConfig.integrations.paymentsApiBaseUrl);
}

/**
 * A Firebase ID token from the live signed-in session, or null when there is no
 * live user (or the SDK could not mint one).
 *
 * W4-R1-F1: coupon calls used to send the ID token COPIED into secureStorage at
 * sign-in. That copy expires after ~1h and is never rotated, so a long session
 * answered 401 on the coupon list/quote. The live user's token is the source
 * that refreshes. `forceRefresh` asks Firebase for a new token (the single 401
 * replay). Never logged.
 */
async function readLiveIdToken(forceRefresh: boolean): Promise<string | null> {
  try {
    const user = auth.currentUser;
    if (!user) return null;
    const token = await user.getIdToken(forceRefresh);
    return token || null;
  } catch {
    return null;
  }
}

/** Live token first; the stored sign-in copy only when no live user can answer. */
async function resolveIdToken(): Promise<string | null> {
  const live = await readLiveIdToken(false);
  if (live) return live;
  return secureStorage.get(SECURE_KEYS.ACCESS_TOKEN);
}

async function authHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const token = await resolveIdToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const { getAppCheckToken } = await import("@/core/config/firebase");
    const appCheckToken = await getAppCheckToken();
    if (appCheckToken) headers["X-Firebase-AppCheck"] = appCheckToken;
  } catch {
    // Attestation is advisory until enforcement is on; the call still proceeds.
  }
  return headers;
}

async function request<T>(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; payload: any }> {
  const base = apiBase();
  const headers = await authHeaders();
  const init: RequestInit = {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  let res = await fetchWithTimeout(`${base}${path}`, init);
  // W4-R1-F1: a 401 means the bearer token was rejected — usually an expired
  // session. Refresh the LIVE token once and replay the same request. Exactly
  // one retry; no live user means nothing can rotate, so the 401 stands.
  if (res.status === 401) {
    const refreshed = await readLiveIdToken(true);
    if (refreshed) {
      res = await fetchWithTimeout(`${base}${path}`, {
        ...init,
        headers: { ...headers, Authorization: `Bearer ${refreshed}` },
      });
    }
  }
  const text = await res.text().catch(() => "");
  let payload: any = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  return { status: res.status, payload };
}

/**
 * W5-R1-F7: a 401/403 that survives the single forced-refresh replay means the
 * session is gone (or the account may not read the coupon authority). Retrying
 * the identical call can never fix that, and collapsing it into the generic
 * OFFERS_UNAVAILABLE ("please try again") hid the real remedy — sign in again.
 */
function authRefusal(): ApiFailure {
  return fail("AUTH_REQUIRED", "Your session expired. Please sign in again to use offers.", false);
}

/** True for the HTTP statuses that mean "authenticate", not "outage". */
const isAuthStatus = (status: number): boolean => status === 401 || status === 403;

/** Plausible epoch-ms timestamp, or undefined when invalid/seconds-shaped/out of range. */
function expiryIso(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1e11 || value > 8.64e15) {
    return undefined;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function mapCoupon(dto: AvailableCouponDto): Offer {
  const expiresAt = expiryIso(dto.validToMs);
  const label =
    dto.discountType === "percent"
      ? `${dto.value}% off${dto.maxDiscount ? ` up to ₹${dto.maxDiscount}` : ""}`
      : `₹${dto.value} off`;
  return {
    id: dto.code,
    type: "coupon",
    title: dto.title || dto.code,
    description:
      dto.minOrder > 0
        ? `Use code ${dto.code}. Minimum order ₹${dto.minOrder}.`
        : `Use code ${dto.code}.`,
    code: dto.code,
    automatic: false,
    discount: {
      mode: dto.discountType,
      label,
      value: dto.value,
      ...(dto.maxDiscount ? { maxDiscount: dto.maxDiscount } : {}),
    },
    eligibility: {
      ...(dto.minOrder > 0 ? { minOrderValue: dto.minOrder } : {}),
    },
    ...(expiresAt ? { expiresAt } : {}),
    status: "active",
    priority: 50,
  };
}

export const offersService = {
  async list(input: ListOffersInput = {}): Promise<ApiResult<OfferBundle>> {
    try {
      const query = input.storeId ? `?storeId=${encodeURIComponent(input.storeId)}` : "";
      // W12-R6-F3: the server caps the list (COUPON_LIST_LIMIT) and reports it
      // as `truncated`. Dropping the flag made a capped list look complete.
      const { status, payload } = await request<{
        coupons: AvailableCouponDto[];
        truncated?: boolean;
      }>("GET", `/coupons/available${query}`);
      if (isAuthStatus(status)) return authRefusal();
      if (status !== 200) {
        // W5-R1-F7: keep the server's own code/wording for every other
        // refusal; only 5xx (and 429, a transient throttle) are retryable.
        const code =
          typeof payload?.code === "string" && payload.code
            ? payload.code
            : typeof payload?.reason === "string" && payload.reason
              ? payload.reason
              : "OFFERS_UNAVAILABLE";
        const message =
          typeof payload?.error === "string" && payload.error
            ? payload.error
            : typeof payload?.message === "string" && payload.message
              ? payload.message
              : "Could not load offers. Please try again.";
        return fail(code, message, status >= 500 || status === 429);
      }
      if (!payload || typeof payload !== "object" || !Array.isArray(payload.coupons)) {
        return fail("OFFERS_UNAVAILABLE", "Could not load offers. Please try again.", true);
      }
      const coupons: AvailableCouponDto[] = payload.coupons;
      return ok({
        offers: coupons.map(mapCoupon),
        fetchedAt: new Date().toISOString(),
        refreshIntervalSeconds: REFRESH_INTERVAL_SECONDS,
        truncated: payload?.truncated === true,
      });
    } catch (error) {
      if (error instanceof FunctionsBaseNotConfiguredError) {
        return fail(
          "OFFERS_NOT_CONFIGURED",
          "Offers aren't available on this build. Please contact support.",
          false,
        );
      }
      console.error("[offers] list failed:", error);
      return fail("OFFERS_UNAVAILABLE", "Could not load offers. Please try again.", true);
    }
  },

  async get(offerId: string): Promise<ApiResult<Offer>> {
    const listed = await this.list();
    if (!listed.success) return listed;
    const found = listed.data.offers.find((o) => o.id === offerId || o.code === offerId);
    if (!found) return fail("OFFER_NOT_FOUND", "Offer no longer available.");
    return ok(found);
  },

  /**
   * The ONE validation path. `lines` are the cart's product ids and quantities;
   * the server prices them from the catalogue and answers with the discount.
   */
  async quote(input: {
    code: string;
    lines?: CouponLine[];
    storeId?: string;
    branchId?: string;
  }): Promise<ApiResult<CouponQuoteResult>> {
    const code = input.code.trim().toUpperCase();
    if (!code) return fail("INVALID_CODE", "Enter a coupon code.", false);
    if (!input.lines || input.lines.length === 0) {
      return fail("CART_EMPTY", "Add something to your cart first.", false);
    }
    try {
      const { status, payload } = await request<any>("POST", "/coupons/quote", {
        code,
        items: input.lines.map((line) => ({
          productId: line.productId,
          quantity: line.quantity,
          ...(typeof line.price === "number" ? { price: line.price } : {}),
          // M9: send the priced selections, not just the base product, so the
          // quote uses the same server validator as cash and online checkout.
          ...(line.customizations?.length ? { customizations: line.customizations } : {}),
          ...(line.modifiers?.length ? { modifiers: line.modifiers } : {}),
        })),
        ...(input.storeId ? { storeId: input.storeId } : {}),
        ...(input.branchId ? { branchId: input.branchId } : {}),
      });
      if (isAuthStatus(status)) return authRefusal();
      if (status === 200 && payload?.valid) {
        return ok({
          valid: true,
          code: payload.code ?? code,
          title: payload.title ?? code,
          discount: Number(payload.discount) || 0,
          subtotal: Number(payload.subtotal) || 0,
          totalAfterDiscount: Number(payload.totalAfterDiscount) || 0,
          message: payload.message ?? "Coupon applied.",
          reason: payload.reason ?? "OK",
        });
      }
      // A refused coupon is a normal answer, not an outage: carry the server's
      // own wording so the customer sees the real reason (expired, minimum,
      // already used, wrong store).
      //
      // `code` here is the COUPON code the customer typed, so `reason` must win:
      // reading `code` first made every refusal look like an unknown error to
      // callers that match on curated reason codes.
      return fail(
        payload?.reason || payload?.code || "COUPON_REJECTED",
        payload?.error || payload?.message || "This coupon can't be used right now.",
        status >= 500 || status === 429,
      );
    } catch (error) {
      if (error instanceof FunctionsBaseNotConfiguredError) {
        return fail(
          "COUPON_CHECK_NOT_CONFIGURED",
          "Coupon checks aren't available on this build. Please contact support.",
          false,
        );
      }
      console.error("[offers] quote failed:", error);
      return fail(
        "COUPON_CHECK_UNAVAILABLE",
        "We couldn't check that coupon just now — please try again.",
        true,
      );
    }
  },

  async validateCoupon(
    code: string,
    input: Omit<ApplyOfferInput, "code" | "offerId">,
  ): Promise<ApiResult<Offer>> {
    const quoted = await this.quote({
      code,
      lines: input.lines,
      storeId: input.storeId,
    });
    if (!quoted.success) return quoted;
    const listed = await this.list({ storeId: input.storeId });
    const offer = listed.success
      ? listed.data.offers.find((o) => o.code === quoted.data.code)
      : undefined;
    if (offer) return ok(offer);
    // A code that quotes but is not in the browsable list (e.g. issued to this
    // customer only) is still valid — synthesise the display shape from the
    // server's answer rather than pretending it does not exist.
    return ok({
      id: quoted.data.code,
      type: "coupon",
      title: quoted.data.title,
      description: quoted.data.message,
      code: quoted.data.code,
      automatic: false,
      discount: { mode: "other", label: quoted.data.message },
      eligibility: {},
      status: "active",
    });
  },

  async apply(input: ApplyOfferInput): Promise<ApiResult<AppliedOffer>> {
    const code = (input.code ?? input.offerId ?? "").trim().toUpperCase();
    if (!code) return fail("INVALID_CODE", "Enter a coupon code.", false);
    const quoted = await this.quote({
      code,
      lines: input.lines,
      storeId: input.storeId,
    });
    if (!quoted.success) return quoted;
    // F1 (staging 2026-11-21, Test 8): never attach a coupon that saves nothing.
    // The server now refuses such a code outright, but a stored quote from an
    // older build could still say "valid" with ₹0 off — showing "You saved ₹0"
    // and charging full price is exactly the lie this finding is about.
    if (!(quoted.data.discount > 0)) {
      return fail(
        "COUPON_NO_DISCOUNT",
        "This coupon doesn't take anything off this order, so it can't be applied.",
        false,
      );
    }
    return ok({
      offerId: quoted.data.code,
      code: quoted.data.code,
      title: quoted.data.title,
      discount: quoted.data.discount,
      savingsLabel: `You saved ₹${quoted.data.discount}`,
      type: "coupon",
    });
  },

  /** Removing a coupon is local: nothing was held on the server until payment. */
  async remove(_offerId: string): Promise<ApiResult<null>> {
    return ok(null);
  },
};

export { REFRESH_INTERVAL_SECONDS };
