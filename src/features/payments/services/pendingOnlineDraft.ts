/**
 * Durable, account-scoped online draft intent. Free text is never persisted:
 * notes/fulfillment instructions survive only as a one-way digest, so an
 * edited note is recognised as a changed checkout without storing the note.
 */
import { currentScopedUid, scopedStorageKey } from "@/features/auth/utils/scopedPersistence";
import type { OnlineDraftRequest } from "./onlineDraftService";

export const PENDING_ONLINE_DRAFT_BASE_KEY = "burg.pendingOnlineDraft.v1";

/**
 * Thrown when the cross-tab Web Lock cannot be obtained. Fail closed (like
 * pendingCashOrder's `withCashLock`): minting two gateway orders from two
 * tabs that both read "no prior draft" is worse than asking for a retry.
 */
export class OnlineDraftLockUnavailableError extends Error {
  readonly code = "ONLINE_DRAFT_LOCK_UNAVAILABLE" as const;
  constructor(
    message = "Online checkout requires your browser's tab lock to prevent a duplicate order. Please retry in a supported browser, or close other checkout tabs and retry.",
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "OnlineDraftLockUnavailableError";
  }
}
/** Alias matching the module name. */
export const PendingOnlineDraftLockUnavailableError = OnlineDraftLockUnavailableError;

export interface ReplayableOnlineDraftRequest {
  orderId: string;
  attemptId: string;
  storeId: string;
  branchId?: string;
  orderType: OnlineDraftRequest["orderType"];
  items: OnlineDraftRequest["items"];
  deliveryQuoteId?: string;
  addressId?: string;
  couponCode?: string;
  tipAmount?: number;
  tableNumber?: string;
  whatsappOptIn?: boolean;
  /**
   * One-way digest of `notes`, `fulfillmentInstructions` and per-item notes.
   * Absent only on legacy records persisted before this field existed; such a
   * record can never prove its notes still match a live request.
   */
  notesDigest?: string;
}
export interface PendingOnlineDraft {
  uid: string | null;
  attemptId: string;
  orderId: string;
  request: ReplayableOnlineDraftRequest;
  createdAtMs: number;
  updatedAtMs: number;
}

function storageKey(uid = currentScopedUid()) {
  return scopedStorageKey(PENDING_ONLINE_DRAFT_BASE_KEY, uid);
}
/** Storage is never allowed to throw out of the draft completion path. */
function safeGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch (err) {
    console.warn("[Pending Online Draft] storage write failed:", err);
  }
}

function safeRemove(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Best-effort removal.
  }
}

function readRaw(key = storageKey()) {
  return safeGet(key);
}
function writeRaw(value: string | null, key = storageKey()) {
  if (value === null) safeRemove(key);
  else safeSet(key, value);
}
function selectionId(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Selection ids must be strings");
  return value;
}
/** cyrb53 with two seeds: a change detector, not a credential. */
function digestOf(value: string): string {
  const hash53 = (str: string, seed = 0): string => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
  };
  return `${hash53(value, 0)}-${hash53(value, 1)}`;
}

/**
 * Digest of every free-text field that must bound a replay: order notes,
 * fulfilment instructions, and per-item (kitchen) notes in line order.
 * Persisting only this lets a retry after editing kitchen notes be told
 * apart from a true replay, without ever storing the notes themselves.
 */
export function onlineDraftNotesDigest(source: {
  notes?: string;
  fulfillmentInstructions?: string;
  items: ReadonlyArray<{ notes?: string }>;
}): string {
  return digestOf(
    JSON.stringify([
      source.notes ?? "",
      source.fulfillmentInstructions ?? "",
      source.items.map((item) => item.notes ?? ""),
    ]),
  );
}

export function minimalOnlineDraftRequest(
  request: OnlineDraftRequest,
): ReplayableOnlineDraftRequest {
  return {
    orderId: request.orderId,
    attemptId: request.attemptId,
    storeId: request.storeId,
    ...(request.branchId ? { branchId: request.branchId } : {}),
    orderType: request.orderType,
    items: request.items.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      ...(item.customizations?.length
        ? {
            customizations: item.customizations.map((c: any) => ({
              id: selectionId(c.id ?? c.optionId),
            })),
          }
        : {}),
      ...(item.modifiers?.length
        ? { modifiers: item.modifiers.map((m: any) => ({ id: selectionId(m.id ?? m.optionId) })) }
        : {}),
    })),
    ...(request.deliveryQuoteId ? { deliveryQuoteId: request.deliveryQuoteId } : {}),
    ...(request.addressId ? { addressId: request.addressId } : {}),
    ...(request.couponCode ? { couponCode: request.couponCode } : {}),
    ...(typeof request.tipAmount === "number" ? { tipAmount: request.tipAmount } : {}),
    ...(request.tableNumber ? { tableNumber: request.tableNumber } : {}),
    ...(typeof request.whatsappOptIn === "boolean" ? { whatsappOptIn: request.whatsappOptIn } : {}),
    notesDigest: onlineDraftNotesDigest(request),
  };
}
/**
 * Notes dimension of a request: its persisted `notesDigest`, or — for a
 * hand-built/legacy object still carrying raw note fields — a digest of
 * those fields. A legacy stored record has neither, so it compares unequal
 * to any freshly built request: its notes are unknown, never assumed equal.
 */
function effectiveNotesDigest(request: ReplayableOnlineDraftRequest): string | undefined {
  if (typeof request.notesDigest === "string" && request.notesDigest) return request.notesDigest;
  if (request.notesDigest !== undefined)
    return `invalid-notes-digest:${String(request.notesDigest)}`;
  const loose = request as ReplayableOnlineDraftRequest & {
    notes?: unknown;
    fulfillmentInstructions?: unknown;
  };
  const hasRawNotes =
    typeof loose.notes === "string" ||
    typeof loose.fulfillmentInstructions === "string" ||
    request.items.some((item) => typeof item.notes === "string");
  if (!hasRawNotes) return undefined;
  return onlineDraftNotesDigest({
    notes: typeof loose.notes === "string" ? loose.notes : undefined,
    fulfillmentInstructions:
      typeof loose.fulfillmentInstructions === "string" ? loose.fulfillmentInstructions : undefined,
    items: request.items.map((item) => ({
      notes: typeof item.notes === "string" ? item.notes : undefined,
    })),
  });
}

function comparableOnlineDraftContext(request: ReplayableOnlineDraftRequest): unknown {
  const {
    orderId: _orderId,
    attemptId: _attemptId,
    notesDigest: _notesDigest,
    ...rest
  } = request as ReplayableOnlineDraftRequest & {
    notes?: string;
    fulfillmentInstructions?: string;
  };
  const { notes: _notes, fulfillmentInstructions: _instructions, ...context } = rest;
  return {
    ...context,
    items: context.items.map(({ notes: _itemNotes, ...item }) => item),
  };
}

export function sameOnlineDraftContext(
  a: ReplayableOnlineDraftRequest,
  b: ReplayableOnlineDraftRequest,
): boolean {
  return (
    effectiveNotesDigest(a) === effectiveNotesDigest(b) &&
    JSON.stringify(comparableOnlineDraftContext(a)) ===
      JSON.stringify(comparableOnlineDraftContext(b))
  );
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function hasValidSelectionIds(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((entry) => isRecordObject(entry) && isNonEmptyString(entry.id))
  );
}
function hasValidDraftItems(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (item) =>
        isRecordObject(item) &&
        isNonEmptyString(item.productId) &&
        typeof item.quantity === "number" &&
        Number.isFinite(item.quantity) &&
        item.quantity > 0 &&
        (item.customizations === undefined || hasValidSelectionIds(item.customizations)) &&
        (item.modifiers === undefined || hasValidSelectionIds(item.modifiers)),
    )
  );
}

export function readPendingOnlineDraft(): PendingOnlineDraft | null {
  const raw = readRaw();
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecordObject(parsed)) throw new Error("Unreadable online draft record");
    const request = parsed.request;
    // A record that passes a shallow envelope check but cannot be replayed
    // (missing/mismatched store, order type, items, or identity — or stamped
    // with another account's uid under this account's scoped key) is corrupt:
    // fail closed here so the explicit clear path can discard it instead of
    // treating an unreplayable draft as healthy forever.
    if (
      !isNonEmptyString(parsed.orderId) ||
      !isNonEmptyString(parsed.attemptId) ||
      parsed.uid !== currentScopedUid() ||
      !isRecordObject(request) ||
      request.orderId !== parsed.orderId ||
      request.attemptId !== parsed.attemptId ||
      !isNonEmptyString(request.storeId) ||
      (request.notesDigest !== undefined && !isNonEmptyString(request.notesDigest)) ||
      (request.orderType !== "delivery" &&
        request.orderType !== "takeaway" &&
        request.orderType !== "dinein") ||
      !hasValidDraftItems(request.items)
    ) {
      throw new Error("Unreadable online draft record");
    }
    return parsed as unknown as PendingOnlineDraft;
  } catch {
    throw new Error("Cannot recover the previous online checkout");
  }
}
export function hasOnlineDraftLockSupport(): boolean {
  try {
    return typeof navigator !== "undefined" && typeof navigator.locks?.request === "function";
  } catch {
    return false;
  }
}

/**
 * Explicit recovery path for an unreadable durable record. Reads never
 * discard it silently (that could abandon a draft the server accepted);
 * only this deliberate call — e.g. a user's "start fresh" action — clears it.
 * Returns true only when an unreadable record was actually removed.
 */
export function clearUnreadablePendingOnlineDraft(): boolean {
  try {
    readPendingOnlineDraft();
    return false;
  } catch {
    clearPendingOnlineDraft();
    return true;
  }
}

export async function claimPendingOnlineDraft(
  uid: string,
  attemptId: string,
  request: OnlineDraftRequest,
): Promise<PendingOnlineDraft> {
  const claim = (): PendingOnlineDraft => {
    if (uid !== currentScopedUid()) throw new Error("Online checkout account changed");
    const prior = readPendingOnlineDraft();
    if (prior) return prior;
    const now = Date.now();
    const record: PendingOnlineDraft = {
      uid,
      attemptId,
      orderId: request.orderId,
      request: { ...minimalOnlineDraftRequest(request), attemptId },
      createdAtMs: now,
      updatedAtMs: now,
    };
    writeRaw(JSON.stringify(record));
    return record;
  };
  // Web Locks serialize the claim across tabs. Fail closed when they are
  // unavailable or the request rejects before the callback runs (matching
  // pendingCashOrder's withCashLock): a synchronous read+write is only atomic
  // within one tab, so two tabs could both read "no prior", write separate
  // attempts, and mint two gateway orders.
  if (!hasOnlineDraftLockSupport()) throw new OnlineDraftLockUnavailableError();
  let claimRan = false;
  try {
    const claimed = await navigator.locks.request(storageKey(uid), () => {
      claimRan = true;
      return claim();
    });
    if (!claimRan) throw new OnlineDraftLockUnavailableError();
    return claimed;
  } catch (error) {
    if (error instanceof OnlineDraftLockUnavailableError) throw error;
    // A failure raised BY the claim itself (e.g. account changed) already ran
    // under the lock and propagates unchanged. A lock that was never granted
    // must not fall back to an unlocked claim.
    if (claimRan) throw error;
    throw new OnlineDraftLockUnavailableError(undefined, error);
  }
}
export function ownsOnlineDraftAttempt(record: PendingOnlineDraft): boolean {
  return (
    !!record.uid &&
    currentScopedUid() === record.uid &&
    readPendingOnlineDraft()?.attemptId === record.attemptId
  );
}
// No sign-out/switch purge: the draft is uid-scoped and is the durable
// idempotency anchor for an online order POST whose reply was lost. Account
// deletion still erases it through purgeScopedLocalCaches.
export function clearPendingOnlineDraft(): void {
  writeRaw(null);
}
export function pendingOnlineDraftId(): string | null {
  return readPendingOnlineDraft()?.orderId ?? null;
}
