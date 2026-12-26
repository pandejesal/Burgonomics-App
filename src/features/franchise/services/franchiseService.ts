/**
 * FranchiseService — live backend intake for `POST /franchise/leads`.
 *
 * Mirrors `franchiseLeadSchema` server-side (`customerId`, `name`, `phone`,
 * `city`, optional `message`, optional `idempotencyKey`). Never fabricates a
 * receipt or reference ID: success requires a 2xx response containing a
 * server-assigned `requestId` and `id`.
 */
import { fail, ok, type ApiResult } from "@/core/network/http";
import { fetchWithTimeout } from "@/core/network/fetchWithTimeout";
import { FunctionsBaseNotConfiguredError, defaultFunctionsBase } from "@/core/config/functionsBase";
import { logger } from "@/core/logging/logger";
import { IDENTITY_CHANGED_MESSAGE, identityMismatch } from "@/features/auth/utils/identityFence";

export interface FranchiseLeadInput {
  name: string;
  phone: string;
  city: string;
  message?: string;
  idempotencyKey?: string;
}

export interface FranchiseLeadReceipt {
  id: string;
  requestId: string;
  status: string;
  idempotentReplay: boolean;
}

export const FRANCHISE_LIMITS = {
  nameMin: 1,
  nameMax: 120,
  phoneMin: 6,
  phoneMax: 20,
  cityMin: 1,
  cityMax: 120,
  messageMax: 2000,
} as const;

export function validateFranchiseLeadInput(input: FranchiseLeadInput): string | null {
  const name = input.name.trim();
  const phone = input.phone.trim();
  const city = input.city.trim();
  const message = input.message?.trim() ?? "";
  if (name.length < FRANCHISE_LIMITS.nameMin) return "Enter your full name.";
  if (name.length > FRANCHISE_LIMITS.nameMax) {
    return `Name must be ${FRANCHISE_LIMITS.nameMax} characters or fewer.`;
  }
  if (phone.length < FRANCHISE_LIMITS.phoneMin || phone.length > FRANCHISE_LIMITS.phoneMax) {
    return "Enter a valid phone number (6–20 characters).";
  }
  if (city.length < FRANCHISE_LIMITS.cityMin) return "Enter your preferred city.";
  if (city.length > FRANCHISE_LIMITS.cityMax) {
    return `City must be ${FRANCHISE_LIMITS.cityMax} characters or fewer.`;
  }
  if (message.length > FRANCHISE_LIMITS.messageMax) {
    return `Message must be ${FRANCHISE_LIMITS.messageMax} characters or fewer.`;
  }
  return null;
}

const IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000;
const IDEMPOTENCY_MAX_KEYS = 20;
const pendingKeys = new Map<string, { key: string; createdAt: number }>();
const inFlight = new Map<string, Promise<ApiResult<FranchiseLeadReceipt>>>();

function createIdempotencyKey(): string {
  const webCrypto = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (webCrypto && typeof webCrypto.randomUUID === "function") {
    try {
      return webCrypto.randomUUID();
    } catch {
      // Fall through to getRandomValues.
    }
  }
  if (webCrypto && typeof webCrypto.getRandomValues === "function") {
    try {
      const bytes = new Uint8Array(16);
      webCrypto.getRandomValues(bytes);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      return `fl_${hex}`;
    } catch {
      // Fall through to Math.random fallback.
    }
  }
  return `fl_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`.slice(
    0,
    40,
  );
}

function pruneKeys(now: number): void {
  for (const [k, entry] of pendingKeys) {
    if (now - entry.createdAt > IDEMPOTENCY_WINDOW_MS) pendingKeys.delete(k);
  }
  while (pendingKeys.size > IDEMPOTENCY_MAX_KEYS) {
    const oldest = [...pendingKeys.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
    if (!oldest) break;
    pendingKeys.delete(oldest[0]);
  }
}

function getOrCreateIntentKey(scopeKey: string): string {
  const now = Date.now();
  pruneKeys(now);
  const existing = pendingKeys.get(scopeKey);
  if (existing) return existing.key;
  const key = createIdempotencyKey();
  pendingKeys.set(scopeKey, { key, createdAt: now });
  return key;
}

/** Test seam: clears remembered idempotency keys and in-flight entries. */
export function resetFranchiseLeadState(): void {
  pendingKeys.clear();
  inFlight.clear();
}

async function submitOnce(input: FranchiseLeadInput): Promise<ApiResult<FranchiseLeadReceipt>> {
  const validationError = validateFranchiseLeadInput(input);
  if (validationError) return fail("INVALID_FRANCHISE_LEAD", validationError, false);

  const name = input.name.trim();
  const phone = input.phone.trim();
  const city = input.city.trim();
  const message = input.message?.trim() ?? "";

  try {
    const { auth, getAppCheckToken } = await import("@/core/config/firebase");
    const user = auth.currentUser;
    if (!user) {
      return fail("UNAUTHORIZED", "Please sign in to submit a franchise enquiry.", false);
    }
    if (identityMismatch(user.uid)) {
      return fail("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE, false);
    }

    const base = defaultFunctionsBase();
    const token = await user.getIdToken();
    if (!token) {
      return fail("UNAUTHORIZED", "Please sign in to submit a franchise enquiry.", false);
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    };
    try {
      const appCheckToken = await getAppCheckToken();
      if (appCheckToken) headers["X-Firebase-AppCheck"] = appCheckToken;
    } catch {
      // Attestation unavailable — server runs monitor mode until enforced.
    }

    const scopeKey = `${user.uid}:${JSON.stringify([name, phone, city, message])}`;
    const idempotencyKey = input.idempotencyKey?.trim()
      ? input.idempotencyKey.trim()
      : getOrCreateIntentKey(scopeKey);

    const res = await fetchWithTimeout(`${base}/franchise/leads`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        customerId: user.uid,
        name,
        phone,
        city,
        ...(message.length > 0 ? { message } : {}),
        idempotencyKey,
      }),
    });

    if (!res.ok) {
      if (res.status === 401) {
        return fail("UNAUTHORIZED", "Please sign in to submit a franchise enquiry.", false);
      }
      if (res.status === 403) {
        return fail(
          "FRANCHISE_CUSTOMER_MISMATCH",
          "Could not verify your account for this enquiry. Please sign in again.",
          false,
        );
      }
      if (res.status === 409) {
        return fail(
          "FRANCHISE_IDEMPOTENCY_CONFLICT",
          "An earlier enquiry with this key already exists with different details.",
          false,
        );
      }
      if (res.status === 429) {
        return fail("RATE_LIMITED", "Too many requests. Please wait a moment and try again.", true);
      }
      if (res.status >= 400 && res.status < 500) {
        return fail(
          "INVALID_FRANCHISE_LEAD",
          "Please check your name, phone number, city and message and try again.",
          false,
        );
      }
      return fail(
        "FRANCHISE_SUBMIT_FAILED",
        `Enquiry was not saved (HTTP ${res.status}). Please try again.`,
        true,
      );
    }

    const data = (await res.json().catch(() => ({}))) as {
      id?: unknown;
      requestId?: unknown;
      status?: unknown;
      idempotentReplay?: unknown;
    };
    const id = typeof data.id === "string" ? data.id.trim() : "";
    const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
    if (!id || !requestId) {
      // Keep the retry key so a retry after an unconfirmed 2xx converges.
      return fail(
        "FRANCHISE_UNCONFIRMED",
        "Enquiry service returned no confirmation. Please try again.",
        true,
      );
    }

    pendingKeys.delete(scopeKey);
    return ok({
      id,
      requestId,
      status: typeof data.status === "string" && data.status.trim() ? data.status.trim() : "new",
      idempotentReplay: data.idempotentReplay === true,
    });
  } catch (err) {
    if (err instanceof FunctionsBaseNotConfiguredError) {
      logger.warn("franchise.leads_base_unconfigured");
      return fail(
        "FRANCHISE_NOT_CONFIGURED",
        "Franchise enquiries aren't available on this build. Please contact support.",
        false,
      );
    }
    return fail(
      "FRANCHISE_SUBMIT_FAILED",
      "Could not submit your franchise enquiry. Please try again.",
      true,
    );
  }
}

export async function submitFranchiseLead(
  input: FranchiseLeadInput,
): Promise<ApiResult<FranchiseLeadReceipt>> {
  let scope = "anon";
  try {
    const { auth } = await import("@/core/config/firebase");
    if (auth.currentUser?.uid) scope = auth.currentUser.uid;
  } catch {
    // Keep anonymous key; submitOnce reports config/auth errors honestly.
  }
  const dedupeKey = `${scope}:${JSON.stringify([
    input.name.trim(),
    input.phone.trim(),
    input.city.trim(),
    input.message?.trim() ?? "",
    input.idempotencyKey?.trim() ?? "",
  ])}`;
  const existing = inFlight.get(dedupeKey);
  if (existing) return existing;

  const promise = submitOnce(input);
  inFlight.set(dedupeKey, promise);
  const release = () => {
    if (inFlight.get(dedupeKey) === promise) inFlight.delete(dedupeKey);
  };
  void promise.then(release, release);
  return promise;
}
