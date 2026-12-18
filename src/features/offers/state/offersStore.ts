/**
 * offersStore — client-side cache for the repository-fetched offer
 * bundle. The store NEVER mutates offers; it only mirrors what the
 * repository last returned and enforces the backend-declared TTL
 * (PETPOOJA syncs every ~5 minutes).
 */
import { create } from "zustand";
import { offerRepository } from "@/features/offers/repositories/OfferRepository";
import type { Offer, OfferBundle } from "@/features/offers/models";
import type { Fulfillment } from "@/features/stores/models/Store";

export type OffersStatus = "idle" | "loading" | "refreshing" | "ready" | "empty" | "error";

/**
 * The failure that put the screen in `error`, kept in full (W6-R1-F3).
 *
 * The store used to flatten the failure to `error.message`, so the route could
 * not tell an expired session (`AUTH_REQUIRED`) from a transient outage and
 * always offered "Try again". Retry is only meaningful when the server says so;
 * an auth refusal needs a sign-in action instead.
 */
export interface OffersFailure {
  code: string;
  message: string;
  retryable: boolean;
  requiresAuth: boolean;
}

const AUTH_FAILURE_CODES = new Set([
  "AUTH_REQUIRED",
  "UNAUTHORIZED",
  "SESSION_EXPIRED",
  "AUTH_REFRESH_FAILED",
]);

/** A build/config failure or a proven-offline refusal can never be fixed by retrying. */
function isRetryableFailure(code: string, retryable: boolean | undefined): boolean {
  if (code === "OFFLINE" || code === "OFFERS_NOT_CONFIGURED" || code.endsWith("_NOT_CONFIGURED")) {
    return false;
  }
  return retryable === true;
}

interface OffersState {
  status: OffersStatus;
  offers: Offer[];
  /**
   * W12-R6-F3: the server capped the coupon list (COUPON_LIST_LIMIT). Kept in
   * state so the offers screen can say the list is partial instead of
   * presenting it as everything that exists.
   */
  truncated: boolean;
  fetchedAt: number | null;
  refreshIntervalMs: number;
  error: string | null;
  /** Structured form of `error`; null unless `status === "error"`. */
  failure: OffersFailure | null;
  contextKey: string | null;

  load: (
    input: { storeId?: string; fulfillment?: Fulfillment },
    opts?: { force?: boolean },
  ) => Promise<void>;
  reset: () => void;
}

function keyOf(input: { storeId?: string; fulfillment?: Fulfillment }) {
  return `${input.storeId ?? "_"}::${input.fulfillment ?? "_"}`;
}

export const useOffersStore = create<OffersState>((set, get) => {
  let loadSequence = 0;
  return {
    status: "idle",
    offers: [],
    truncated: false,
    fetchedAt: null,
    refreshIntervalMs: 5 * 60_000,
    error: null,
    failure: null,
    contextKey: null,

    async load(input, opts) {
      const force = opts?.force === true;
      const key = keyOf(input);
      const s = get();
      const fresh =
        s.status === "ready" &&
        s.contextKey === key &&
        s.fetchedAt != null &&
        Date.now() - s.fetchedAt < s.refreshIntervalMs;
      if (!force && fresh) return;

      set({
        status: s.status === "ready" ? "refreshing" : "loading",
        error: null,
        failure: null,
      });
      const sequence = ++loadSequence;
      const res = await offerRepository.list(input);
      if (sequence !== loadSequence) return;
      if (!res.success) {
        const code = res.error.code;
        set({
          status: "error",
          error: res.error.message,
          failure: {
            code,
            message: res.error.message,
            retryable: isRetryableFailure(code, res.error.retryable),
            requiresAuth: AUTH_FAILURE_CODES.has(code),
          },
        });
        return;
      }
      const bundle: OfferBundle = res.data;
      set({
        status: bundle.offers.length === 0 ? "empty" : "ready",
        offers: bundle.offers,
        truncated: bundle.truncated === true,
        fetchedAt: Date.parse(bundle.fetchedAt) || Date.now(),
        refreshIntervalMs: Math.max(30_000, bundle.refreshIntervalSeconds * 1000),
        error: null,
        failure: null,
        contextKey: key,
      });
    },

    reset() {
      loadSequence += 1;
      set({
        status: "idle",
        offers: [],
        truncated: false,
        fetchedAt: null,
        error: null,
        failure: null,
        contextKey: null,
      });
    },
  };
});
