/**
 * OutletConfigService — the server-owned outlet links for the customer app.
 *
 * The public `stores` / `admin_stores` documents are losing their POS and
 * partner-branch id fields, so the customer app must stop reading them from
 * Firestore. Two private-first endpoints now own those facts:
 *
 *   GET /stores/:storeId/menu-scope      -> 200 { restId }
 *   GET /stores/:storeId/checkout-config -> 200 { branchId, acceptsOnline, … }
 *
 * Both answer `404 STORE_NOT_LINKED` for an outlet ops has not linked yet and
 * `503` while the backend is briefly unavailable. A `503` (or any transport
 * failure) is a RETRYABLE failure here, never a guessed link: callers either
 * show an honest retry state or omit the optional branch link and let the
 * server resolve it from `storeId` when the order is created.
 *
 * Successful answers are cached per store for the session (the outlet links
 * change in the console, not mid-session). Failures are never cached, so a
 * retry after a `503`/`404` can succeed without a reload.
 */
import { fail, ok, type ApiFailure, type ApiResult } from "@/core/network/http";
import { httpClient } from "@/core/network/httpClient";
import { FunctionsBaseNotConfiguredError, defaultFunctionsBase } from "@/core/config/functionsBase";
import { logger } from "@/core/logging/logger";
import type { StoreHours, StoreSupport } from "@/features/stores/models/Store";

export const STORE_NOT_LINKED_CODE = "STORE_NOT_LINKED";
export const OUTLET_CONFIG_UNAVAILABLE_CODE = "OUTLET_CONFIG_UNAVAILABLE";
export const OUTLET_CONFIG_NOT_CONFIGURED_CODE = "OUTLET_CONFIG_NOT_CONFIGURED";

export interface MenuScope {
  restId: string;
}

export interface CheckoutConfigPricing {
  gstRate?: number;
  packingChargePerItem?: number;
  deliveryFeeFlat?: number;
  freeDeliveryThreshold?: number;
  minOrderAmount?: number;
}

/**
 * The checkout-relevant facts the server owns for one outlet. Every field is
 * tri-state-safe: `null` (or `undefined` for open-state) means "the server did
 * not state it", never a guessed default.
 */
export interface CheckoutConfig {
  branchId: string | null;
  acceptsOnline: boolean | null;
  pricing: CheckoutConfigPricing | null;
  deliveryFee: number | null;
  deliveryRadiusKm: number | null;
  etaMinutes: number | null;
  minPrepMinutes: number | null;
  pickupEtaMinutes: number | null;
  hours: StoreHours | null;
  supports: StoreSupport | null;
  isOpen: boolean | undefined;
  status: string | null;
  storeStatusOverride: boolean;
}

export function menuScopeUrl(storeId: string): string {
  return `${defaultFunctionsBase()}/stores/${encodeURIComponent(storeId)}/menu-scope`;
}

export function checkoutConfigUrl(storeId: string): string {
  return `${defaultFunctionsBase()}/stores/${encodeURIComponent(storeId)}/checkout-config`;
}

/** Injectable transport so the wire shapes are testable without a network. */
export interface OutletConfigTransport {
  get(url: string): Promise<{ data: unknown }>;
}

const defaultTransport: OutletConfigTransport = {
  // Absolute URL: httpClient resolves absolute URLs verbatim. One attempt
  // only — callers own the retry UX, and a `503` must surface promptly as an
  // honest unavailable state instead of hiding behind transport backoff.
  get: (url) => httpClient.get(url, { retry: { attempts: 1, backoffMs: 0 } }),
};

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "string" ? Number(value.trim()) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/** Parse a menu-scope body. Anything without a usable restId is not a scope. */
export function parseMenuScope(raw: unknown): MenuScope | null {
  if (!raw || typeof raw !== "object") return null;
  const restId = nonEmptyString((raw as Record<string, unknown>).restId);
  return restId ? { restId } : null;
}

function parsePricing(raw: unknown): CheckoutConfigPricing | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as Record<string, unknown>;
  const pricing: CheckoutConfigPricing = {};
  for (const key of [
    "gstRate",
    "packingChargePerItem",
    "deliveryFeeFlat",
    "freeDeliveryThreshold",
    "minOrderAmount",
  ] as const) {
    const value = finiteNumber(body[key]);
    if (value !== null) pricing[key] = value;
  }
  return pricing;
}

function parseHours(raw: unknown): StoreHours | null {
  if (!raw || typeof raw !== "object") return null;
  const { open, close } = raw as { open?: unknown; close?: unknown };
  return typeof open === "string" && typeof close === "string" ? { open, close } : null;
}

function parseSupports(raw: unknown): StoreSupport | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as Record<string, unknown>;
  // Deny by default, mirroring the storefront mapping: a mode is offered only
  // when the server explicitly grants it.
  return {
    delivery: body.delivery === true,
    takeaway: body.takeaway === true,
    dineIn: body.dineIn === true,
  };
}

/**
 * Parse a checkout-config body. Returns `null` only when the body is not an
 * object at all; individual missing/garbage fields stay explicitly unknown
 * (`null`/`undefined`) instead of invalidating the facts that ARE present.
 */
export function parseCheckoutConfig(raw: unknown): CheckoutConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as Record<string, unknown>;
  return {
    branchId: nonEmptyString(body.branchId),
    acceptsOnline: body.acceptsOnline === true ? true : body.acceptsOnline === false ? false : null,
    pricing: parsePricing(body.pricing),
    deliveryFee: finiteNumber(body.deliveryFee),
    deliveryRadiusKm: finiteNumber(body.deliveryRadiusKm),
    etaMinutes: finiteNumber(body.etaMinutes),
    minPrepMinutes: finiteNumber(body.minPrepMinutes),
    pickupEtaMinutes: finiteNumber(body.pickupEtaMinutes),
    hours: parseHours(body.hours),
    supports: parseSupports(body.supports),
    isOpen:
      typeof body.isOpen === "boolean" ? body.isOpen : body.status === "CLOSED" ? false : undefined,
    status: nonEmptyString(body.status),
    // Source-aware at the parse boundary (this shape carries no source
    // field): a legacy POS-sourced marker is not a staff close.
    storeStatusOverride:
      body.storeStatusOverride === true && body.storeStatusSource !== "petpooja",
  };
}

function httpStatusOf(err: unknown): number | null {
  if (!err || typeof err !== "object" || !("status" in err)) return null;
  const status = Number((err as { status: unknown }).status);
  return Number.isFinite(status) ? status : null;
}

function bodyCodeOf(err: unknown): string | null {
  const data = (err as { response?: { data?: { code?: unknown } } })?.response?.data;
  if (typeof data?.code === "string" && data.code.trim()) return data.code.trim();
  const own = (err as { code?: unknown })?.code;
  return typeof own === "string" && own.trim() ? own.trim() : null;
}

/**
 * Map a transport failure to an honest, caller-actionable refusal. A
 * `STORE_NOT_LINKED` 404 is a permanent-for-now fact (retrying immediately
 * will not link the outlet); everything else transient stays retryable.
 */
function outletFailure(err: unknown, kind: "menu-scope" | "checkout-config"): ApiFailure {
  if (err instanceof FunctionsBaseNotConfiguredError) {
    logger.warn("outlet.config_base_unconfigured", { kind, variable: err.variable });
    return fail(
      OUTLET_CONFIG_NOT_CONFIGURED_CODE,
      "Outlet details aren't available on this build. Please contact support.",
      false,
    );
  }
  const status = httpStatusOf(err);
  const code = bodyCodeOf(err);
  if (code === STORE_NOT_LINKED_CODE || status === 404) {
    logger.warn("outlet.config_store_not_linked", { kind, status });
    return fail(
      STORE_NOT_LINKED_CODE,
      kind === "menu-scope"
        ? "This store's menu isn't linked yet."
        : "This outlet isn't taking online orders yet.",
      false,
      { status: status ?? 404 },
    );
  }
  logger.warn("outlet.config_request_failed", {
    kind,
    status,
    message: err instanceof Error ? err.message : String(err),
  });
  return fail(
    OUTLET_CONFIG_UNAVAILABLE_CODE,
    "Outlet details couldn't be loaded right now. Please try again.",
    true,
    { status: status ?? undefined, causeCode: code ?? undefined },
  );
}

// -- Session caches (successes only; failures stay retryable) ----------------

const menuScopeCache = new Map<string, MenuScope>();
const menuScopeInFlight = new Map<string, Promise<ApiResult<MenuScope>>>();
const checkoutConfigCache = new Map<string, CheckoutConfig>();
const checkoutConfigInFlight = new Map<string, Promise<ApiResult<CheckoutConfig>>>();

/** Drop every cached outlet link (tests, account switches). */
export function clearOutletConfigCache(): void {
  menuScopeCache.clear();
  menuScopeInFlight.clear();
  checkoutConfigCache.clear();
  checkoutConfigInFlight.clear();
}

async function fetchMenuScope(
  storeId: string,
  transport: OutletConfigTransport,
): Promise<ApiResult<MenuScope>> {
  try {
    const res = await transport.get(menuScopeUrl(storeId));
    const parsed = parseMenuScope(res.data);
    if (!parsed) {
      logger.warn("outlet.menu_scope_invalid_response", { storeId });
      return fail(
        OUTLET_CONFIG_UNAVAILABLE_CODE,
        "This store's menu couldn't be confirmed right now. Please try again.",
        true,
      );
    }
    menuScopeCache.set(storeId, parsed);
    return ok(parsed);
  } catch (err) {
    return outletFailure(err, "menu-scope");
  }
}

async function fetchCheckoutConfig(
  storeId: string,
  transport: OutletConfigTransport,
): Promise<ApiResult<CheckoutConfig>> {
  try {
    const res = await transport.get(checkoutConfigUrl(storeId));
    const parsed = parseCheckoutConfig(res.data);
    if (!parsed) {
      logger.warn("outlet.checkout_config_invalid_response", { storeId });
      return fail(
        OUTLET_CONFIG_UNAVAILABLE_CODE,
        "Outlet details couldn't be loaded right now. Please try again.",
        true,
      );
    }
    checkoutConfigCache.set(storeId, parsed);
    return ok(parsed);
  } catch (err) {
    return outletFailure(err, "checkout-config");
  }
}

export interface OutletConfigDeps {
  transport?: OutletConfigTransport;
}

/** The outlet's verified menu scope (`restId`), cached per store. */
export function getMenuScope(
  storeId: string,
  deps: OutletConfigDeps = {},
): Promise<ApiResult<MenuScope>> {
  const cached = menuScopeCache.get(storeId);
  if (cached) return Promise.resolve(ok(cached));
  const inFlight = menuScopeInFlight.get(storeId);
  if (inFlight) return inFlight;
  const request = fetchMenuScope(storeId, deps.transport ?? defaultTransport).finally(() => {
    menuScopeInFlight.delete(storeId);
  });
  menuScopeInFlight.set(storeId, request);
  return request;
}

/** The outlet's server-owned checkout facts, cached per store. */
export function getCheckoutConfig(
  storeId: string,
  deps: OutletConfigDeps = {},
): Promise<ApiResult<CheckoutConfig>> {
  const cached = checkoutConfigCache.get(storeId);
  if (cached) return Promise.resolve(ok(cached));
  const inFlight = checkoutConfigInFlight.get(storeId);
  if (inFlight) return inFlight;
  const request = fetchCheckoutConfig(storeId, deps.transport ?? defaultTransport).finally(() => {
    checkoutConfigInFlight.delete(storeId);
  });
  checkoutConfigInFlight.set(storeId, request);
  return request;
}

/**
 * The outlet's partner branch link from checkout-config, or `null` when the
 * server has not stated one (unlinked, endpoint unavailable, bad payload).
 * `null` is never a guess: callers omit the optional `branchId` and let the
 * server resolve it from `storeId` at order creation.
 */
export async function resolveBranchId(
  storeId: string | null | undefined,
  deps: OutletConfigDeps = {},
): Promise<string | null> {
  if (!storeId) return null;
  const res = await getCheckoutConfig(storeId, deps);
  return res.success ? res.data.branchId : null;
}

export const outletConfigService = {
  getMenuScope,
  getCheckoutConfig,
  resolveBranchId,
  clearCache: clearOutletConfigCache,
};
